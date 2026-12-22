import type {Sql} from 'postgres';
import {z} from 'zod';
import express,{type RequestHandler} from 'express';
import { requireAdmin } from './integration-review-route';
import { PostgresDrawingWorkflowRepository } from './drawing-workflow-repository';
import { PostgresJobEvidence, MAX_EVIDENCE_BYTES } from './job-evidence';
import { createUnresolvedDrawingAnalysis } from '../shared/drawing-workflow';
import { classifyFiles, destination, locationKey, costTakeoff, rateBookSchema, sha, takeoffSchema, type JobCandidate, type RateBook } from './drive-intake-core';
import { PrivateDriveSource, ModelTakeoff, readTitles, type DriveBatch } from './drive-intake-provider';

export interface IntakeConfig {folderId?:string;credentials?:string;apiKey?:string;model?:string;audioModel?:string;rateBook?:string;enabled:boolean}
export function intakeConfig(env:NodeJS.ProcessEnv):IntakeConfig{
  return {folderId:env.SCULPT_DRIVE_FOLDER_ID,credentials:env.SCULPT_DRIVE_SERVICE_ACCOUNT_JSON,apiKey:env.OPENAI_API_KEY,model:env.SCULPT_ESTIMATE_MODEL,audioModel:env.SCULPT_TRANSCRIPTION_MODEL,rateBook:env.SCULPT_ESTIMATE_RATE_BOOK_JSON,enabled:env.SCULPT_AUTOMATED_INTAKE==='true'};
}
type Source=Pick<PrivateDriveSource,'batches'|'download'>;
type Estimator=Pick<ModelTakeoff,'extract'>;
export class IntakeWorker{
  private drawing:PostgresDrawingWorkflowRepository;
  private evidence:PostgresJobEvidence;
  private source?:Source;private estimator?:Estimator;private rates:RateBook=[];private configuredError=false;
  constructor(private sql:Sql,private config:IntakeConfig,override?:{source?:Source;estimator?:Estimator;rates?:RateBook}){
    this.drawing=new PostgresDrawingWorkflowRepository(sql);this.evidence=new PostgresJobEvidence(sql);
    try{
      this.source=override?.source??(config.folderId&&config.credentials?new PrivateDriveSource(config.folderId,config.credentials):undefined);
      this.estimator=override?.estimator??(config.apiKey&&config.model&&config.audioModel?new ModelTakeoff(config.apiKey,config.model,config.audioModel):undefined);
      this.rates=override?.rates??rateBookSchema.parse(config.rateBook?JSON.parse(config.rateBook):[]);
    }catch{this.configuredError=true;}
  }
  private rateFingerprint(){return sha(JSON.stringify(this.rates)+new Date().toISOString().slice(0,10));}
  async ready(){const [r]=await this.sql`select to_regclass('public.drive_intake_receipt') is not null and to_regclass('public.automated_takeoff') is not null as ready`;return r?.ready===true;}
  async status(){
    const configured={enabled:this.config.enabled,drive:!!this.source&&!this.configuredError,estimating:!!this.estimator&&!this.configuredError,rateCount:this.rates.length,configurationError:this.configuredError};
    if(!await this.ready())return {...configured,folders:[],tasks:[]};
    return {...configured,folders:await this.sql`select folder_label,linked_intake,stage,detail,updated_at from drive_intake_receipt order by updated_at desc limit 50`,tasks:await this.sql`
      select a.intake_ref,a.stage,a.detail,a.started_at,a.updated_at,
      case when a.rate_fingerprint=${this.rateFingerprint()} and a.input_fingerprint=(select encode(sha256(convert_to(coalesce(string_agg(z.hash,':' order by z.hash COLLATE "C"),''),'UTF8')),'hex') from (
        select 'd:'||d.source_hash::text as hash union all select 'd:'||f.source_hash::text from drawing_intake_file f where f.drawing_intake_id=d.id union all select 'e:'||e.kind||':'||e.source_hash::text||':'||encode(sha256(convert_to(e.context,'UTF8')),'hex') from job_evidence e where e.job_id=d.job_id
      ) z) then a.result else null end as result
      from automated_takeoff a join drawing_intake d on d.id::text=a.intake_ref order by a.updated_at desc limit 100`};
  }
  private async candidates():Promise<JobCandidate[]>{
    const rows=await this.sql`select d.id::text as intake_id,d.job_id,j.location,j.client_name,d.status,
      (select array_agg(h.sha order by h.sha) from (select d.source_hash::text as sha union all select f.source_hash::text from drawing_intake_file f where f.drawing_intake_id=d.id) h) as hashes
      from drawing_intake d join jobs j on j.id=d.job_id`;
    return rows.map(r=>({intakeId:r.intake_id,jobId:r.job_id,location:r.location,clientName:r.client_name,status:r.status,hashes:r.hashes}));
  }
  private async setReceipt(batch:DriveBatch,stage:string,detail:string,manifest:string,linked?:string,complete=false){
    await this.sql`update drive_intake_receipt set stage=${stage},detail=${detail.slice(0,1000)},linked_intake=coalesce(${linked??null},linked_intake),processed_manifest=case when ${complete} then ${manifest} else processed_manifest end,updated_at=now() where source_key=${batch.key} and source_manifest=${manifest}`;
  }
  async processBatch(batch:DriveBatch){
    if(!this.source||!batch.items.length)return;
    const manifest=sha(JSON.stringify(batch.items.map(f=>[f.id,f.name,f.size||'',f.version||'',f.modifiedTime||'',f.md5Checksum||'']).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))));
    const [receipt]=await this.sql`select * from drive_intake_receipt where source_key=${batch.key}`;
    if(!receipt||receipt.source_manifest!==manifest){
      await this.sql`insert into drive_intake_receipt(source_key,folder_label,source_manifest,stage,detail) values(${batch.key},${batch.name},${manifest},'Detected','Waiting for a stable file batch') on conflict(source_key) do update set folder_label=excluded.folder_label,source_manifest=excluded.source_manifest,stage=excluded.stage,detail=excluded.detail,stable_since=now(),updated_at=now()`;return;
    }
    if(receipt.processed_manifest===manifest||Date.now()-new Date(receipt.stable_since).getTime()<30000)return;
    const candidates=await this.candidates();
    if(receipt.linked_intake&&!candidates.some(c=>c.intakeId===receipt.linked_intake)){
      await this.setReceipt(batch,'Needs review','The linked draft was removed. It will not be recreated automatically.',manifest,undefined,true);return;
    }
    await this.setReceipt(batch,'Working','Checking and fingerprinting incoming files',manifest);
    const files=[];const unavailable:string[]=[];let size=0;
    for(const item of batch.items){
      const n=Number(item.size);
      if(!Number.isSafeInteger(n)||n<1||n>MAX_EVIDENCE_BYTES||size+n>150*1024*1024){unavailable.push(item.name+' (unsupported size or type)');continue;}
      size+=n;
      try{files.push(await this.source.download(batch,item));}
      catch{await this.setReceipt(batch,'Waiting','One or more Drive files changed or could not be retrieved. Retrying the stable batch.',manifest);return;}
    }
    const group=classifyFiles(files);
    if(!group.drawings.length){await this.setReceipt(batch,'Needs review','No identifiable drawing PDF. Supporting information has not been assigned to a guessed job.',manifest,undefined,true);return;}
    if(group.blocked.some(m=>m.includes('limits')||m.includes('incomplete')||m.includes('unsupported drawing'))){await this.setReceipt(batch,'Needs review',group.blocked.join('; '),manifest,undefined,true);return;}
    const hashes=group.drawings.map(f=>sha(f.bytes));
    let job=destination(hashes,null,candidates);
    if(job.kind!=='existing'){
      const titles=await readTitles(group.drawings.map(f=>({filename:f.name,buffer:f.bytes})));
      if(titles.location.length!==1||titles.projectTitle.length!==1||titles.clientName.length>1){
        await this.setReceipt(batch,'Needs review','Drawing title blocks do not identify one unambiguous project and site. Keep all files in Drive.',manifest,undefined,true);return;
      }
      const location=titles.location[0].value;
      job=destination(hashes,location,candidates);
      if(job.kind==='new'){
        if(receipt.linked_intake){await this.setReceipt(batch,'Needs review','The drawing set changed in an existing job folder. Review the new revision.',manifest,undefined,true);return;}
        // Check non-drawing jobs too; never create another record for an existing site.
        const existing=(await this.sql`select id,location,address from jobs`).filter(j=>[j.location,j.address].some(x=>locationKey(x)===locationKey(location)));
        if(existing.length){await this.setReceipt(batch,'Needs review','Location matches an existing JobTracker job. Review which record receives the pack.',manifest,undefined,true);return;}
        const [first,...rest]=group.drawings;
        const converted=await this.drawing.createDraft({projectTitle:titles.projectTitle[0].value,location,clientName:titles.clientName[0]?.value??null,filename:first.name,mimeType:'application/pdf',buffer:first.bytes,automation:true,additionalFiles:rest.map(f=>({filename:f.name,mimeType:'application/pdf',buffer:f.bytes})),analysis:createUnresolvedDrawingAnalysis()}) as {id:string;job_id:string};
        job={kind:'existing',job:{intakeId:converted.id,jobId:converted.job_id,status:'REVIEW_REQUIRED',location,clientName:titles.clientName[0]?.value??null,hashes}};
      }
    }
    if(job.kind!=='existing'){await this.setReceipt(batch,'Needs review',job.kind==='blocked'?job.reason:'Job identity unresolved.',manifest,undefined,true);return;}
    if(receipt.linked_intake&&receipt.linked_intake!==job.job.intakeId){await this.setReceipt(batch,'Needs review','Incoming files belong to a different job than this folder’s linked record.',manifest,undefined,true);return;}
    await this.setReceipt(batch,'Working','Drawing pack linked; saving supporting files',manifest,job.job.intakeId);
    if(job.job.status!=='REVIEW_REQUIRED'){await this.setReceipt(batch,'Needs review','Matched job already has a reviewed or approved scope; no supporting files changed.',manifest,job.job.intakeId,true);return;}
    const existing=await this.sql`select kind,source_hash from job_evidence where job_id=${job.job.jobId}`;
    for(const e of group.evidence){
      if(existing.some(r=>r.kind===e.kind&&r.source_hash===sha(e.file.bytes)))continue;
      await this.evidence.save(job.job.jobId,{kind:e.kind,filename:e.file.name,mime:e.mime,bytes:e.file.bytes,context:'Imported from the private Upload folder.',actor:'Drive intake'});
    }
    const issues=[...unavailable,...group.blocked];
    await this.setReceipt(batch,issues.length?'Imported with gaps':'Imported',issues.length?'Drawing pack linked. Review files kept only in Drive: '+issues.join('; '):`${group.drawings.length} drawings linked; supporting files saved without duplication. Ready for estimator.`,manifest,job.job.intakeId,true);
  }
  private async snapshot(id:string){
    const [r]=await this.sql`select d.id::text as intake_id,d.job_id,d.status,d.analysis,
      exists(select 1 from drawing_working_estimate w where w.drawing_intake_id=d.id) as existing_estimate,
      exists(select 1 from budget_quote_version q where q.drawing_intake_id=d.id) as quote
      from drawing_intake d where d.id::text=${id}`;
    if(!r)return null;
    const draws=await this.sql`select 1 as position,original_filename,source_hash,file_size from drawing_intake where id::text=${id} union all select position,original_filename,source_hash,file_size from drawing_intake_file where drawing_intake_id::text=${id} order by position`;
    const evidence=await this.sql`select id::text,kind,original_filename,mime_type,source_hash,context,file_size from job_evidence where job_id=${r.job_id} order by id`;
    const fingerprint=sha([...draws.map(f=>'d:'+f.source_hash),...evidence.map(f=>'e:'+f.kind+':'+f.source_hash+':'+sha(f.context))].sort().join(':'));
    return {row:r,draws,evidence,fingerprint};
  }
  async estimateOne(){
    if(!this.estimator)return;
    const [candidate]=await this.sql`select d.id::text as id from drawing_intake d left join automated_takeoff a on a.intake_ref=d.id::text
      where d.status='REVIEW_REQUIRED' and not exists(select 1 from drive_intake_receipt r where r.linked_intake=d.id::text and (r.stage='Working' or r.stage='Needs review' or r.stage='Waiting')) and d.updated_at<now()-interval '30 seconds'
      and not exists(select 1 from budget_quote_version q where q.drawing_intake_id=d.id)
      and not exists(select 1 from drawing_working_estimate w where w.drawing_intake_id=d.id)
      and not exists(select 1 from job_evidence e where e.job_id=d.job_id and e.created_at>now()-interval '30 seconds')
      and (a.intake_ref is null or a.input_fingerprint<>(select encode(sha256(convert_to(coalesce(string_agg(z.hash,':' order by z.hash COLLATE "C"),''),'UTF8')),'hex') from (
        select 'd:'||d.source_hash::text as hash union all select 'd:'||f.source_hash::text from drawing_intake_file f where f.drawing_intake_id=d.id union all select 'e:'||e.kind||':'||e.source_hash::text||':'||encode(sha256(convert_to(e.context,'UTF8')),'hex') from job_evidence e where e.job_id=d.job_id
      ) z) or (a.result is not null and a.rate_fingerprint<>${this.rateFingerprint()})) order by d.created_at limit 1`;
    if(!candidate)return;
    const snap=await this.snapshot(candidate.id);if(!snap||snap.row.status!=='REVIEW_REQUIRED'||snap.row.existing_estimate||snap.row.quote)return;
    const id=snap.row.intake_id,rateHash=this.rateFingerprint();
    const [previous]=await this.sql`select input_fingerprint,result from automated_takeoff where intake_ref=${id}`;
    await this.sql`insert into automated_takeoff(intake_ref,input_fingerprint,rate_fingerprint,stage,detail,started_at) values(${id},${snap.fingerprint},${rateHash},'Working','Reading retained drawings and client instructions',now())
      on conflict(intake_ref) do update set input_fingerprint=excluded.input_fingerprint,rate_fingerprint=excluded.rate_fingerprint,stage=excluded.stage,detail=excluded.detail,result=null,started_at=now(),updated_at=now()`;
    const update=async(stage:string,detail:string,result:unknown=null)=>this.sql`update automated_takeoff set stage=${stage},detail=${detail},result=${JSON.stringify(result)}::jsonb,updated_at=now() where intake_ref=${id} and input_fingerprint=${snap.fingerprint}`;
    try{
      let takeoff;
      const cached=previous?.input_fingerprint===snap.fingerprint?takeoffSchema.safeParse(previous.result?.takeoff):null;
      if(cached?.success)takeoff=cached.data;
      else{
        const docs:Parameters<Estimator['extract']>[0]=[];
        for(const f of snap.draws){const bytes=(await this.drawing.getFile(id,Number(f.position)))?.buffer;if(!bytes||sha(bytes)!==f.source_hash)throw new Error('Drawing fingerprint changed');docs.push({filename:f.original_filename,mime:'application/pdf',kind:'drawing',bytes});}
        for(const f of snap.evidence){const file=await this.evidence.download(snap.row.job_id,f.id);if(sha(file.buffer)!==f.source_hash)throw new Error('Evidence fingerprint changed');docs.push({filename:f.original_filename,mime:f.mime_type,kind:f.kind,bytes:file.buffer,context:f.context});}
        takeoff=await this.estimator.extract(docs,this.rates);
      }
      await update('Working','Calculating quantities against dated rate book');
      const gapRows=await this.sql`select detail from drive_intake_receipt where linked_intake=${id} and stage='Imported with gaps'`;
      if(gapRows.length)takeoff={...takeoff,openItems:[...takeoff.openItems,...gapRows.map(r=>String(r.detail).slice(0,300))]};
      const priced=costTakeoff(takeoff,this.rates,'auto-'+sha(snap.fingerprint+rateHash).slice(0,24),new Date());
      const after=await this.snapshot(id);
      if(!after||after.fingerprint!==snap.fingerprint||after.row.status!=='REVIEW_REQUIRED'||after.row.quote||after.row.existing_estimate){await update('Needs review','Job input changed during estimation; result not current.');return;}
      // Store draft only, linked to exact drawings AND supporting-file context. The
      // separate admin status view refuses stale results. Never approve a quote.
      await update('Needs review',priced.estimate?'Working budget calculated; review before quoting.':`Take-off prepared; ${priced.unpriced} resource lines lack current matching rates, or scope remains open.`,{takeoff,...priced});
    }catch{await update('Needs review','Automatic reading or pricing did not complete. No price was published; check input or provider configuration.');}
  }
  async tick(){
    if(!this.config.enabled||this.configuredError||!await this.ready())return;
    // Dedicated connection lock excludes a second instance while processing.
    const reserved=await this.sql.reserve();
    try{
      const [r]=await reserved`select pg_try_advisory_lock(617521894) as locked`;
      if(!r?.locked)return;
      try{
        // Do not display an interrupted model call as an indefinitely running agent.
        await this.sql`update automated_takeoff set stage='Needs review',detail='Previous automatic analysis was interrupted; no price published.',updated_at=now() where stage='Working' and started_at<now()-interval '15 minutes'`;
        if(this.source){try{for(const batch of await this.source.batches()){try{await this.processBatch(batch);}catch{console.warn('Drive intake batch needs review.');}}}catch{console.warn('Drive intake scan unavailable.');}}
        await this.estimateOne();
      }finally{await reserved`select pg_advisory_unlock(617521894)`;}
    }finally{reserved.release();}
  }
}
export function createDriveIntakeRouter(worker:IntakeWorker){
  const router=express.Router();
  router.get('/api/ai-office/intake-status',requireAdmin as RequestHandler,async(_req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    const origin=_req.get('Origin'),site=_req.get('Sec-Fetch-Site');
    if((origin&&origin!==`${_req.protocol}://${_req.get('Host')}`)||site==='cross-site'||site==='same-site'){res.status(403).json({error:'Use your signed-in JobTracker office.'});return;}
    try{res.json(await worker.status());}catch{res.status(503).json({error:'Automatic intake status unavailable.'});}
  });
  return router;
}
export function startIntakeWorker(worker:IntakeWorker){
  let busy=false;const tick=async()=>{if(busy)return;busy=true;try{await worker.tick();}catch{console.warn('Automatic intake worker unavailable.');}finally{busy=false;}};
  const timer=setInterval(()=>void tick(),60000);timer.unref();void tick();return ()=>clearInterval(timer);
}
