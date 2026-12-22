import type {Sql} from 'postgres';
import {z} from 'zod';
import {gunzipSync} from 'node:zlib';
import { removeUnusedDrawingDraft } from './drawing-intake-removal';
import express,{type RequestHandler} from 'express';
import { requireAdmin } from './integration-review-route';
import { PostgresDrawingWorkflowRepository } from './drawing-workflow-repository';
import { PostgresJobEvidence, MAX_EVIDENCE_BYTES } from './job-evidence';
import { createUnresolvedDrawingAnalysis } from '../shared/drawing-workflow';
import { classifyFiles, destination, locationKey, costTakeoff, recoverMeasuredTakeoff, rateBookSchema, sha, type JobCandidate, type RateBook } from './drive-intake-core';
import { PrivateDriveSource, ModelTakeoff, readTitles, type DriveBatch } from './drive-intake-provider';

export interface IntakeConfig {folderId?:string;credentials?:string;apiKey?:string;model?:string;audioModel?:string;rateBook?:string;pilotJson?:string;quantityPlanB64?:string;archiveTestJson?:string;identityJson?:string;enabled:boolean}
export function intakeConfig(env:NodeJS.ProcessEnv):IntakeConfig{
  return {folderId:env.SCULPT_DRIVE_FOLDER_ID,credentials:env.SCULPT_DRIVE_SERVICE_ACCOUNT_JSON,apiKey:env.OPENAI_API_KEY,model:env.SCULPT_ESTIMATE_MODEL,audioModel:env.SCULPT_TRANSCRIPTION_MODEL,rateBook:env.SCULPT_ESTIMATE_RATE_BOOK_JSON,pilotJson:env.SCULPT_ESTIMATE_PILOT_JSON,quantityPlanB64:env.SCULPT_APPROVED_QUANTITY_PLAN_B64,archiveTestJson:env.SCULPT_ARCHIVE_TEST_JSON,identityJson:env.SCULPT_APPROVED_INTAKE_IDENTITY_JSON,enabled:env.SCULPT_AUTOMATED_INTAKE==='true'};
}
const pilotSchema=z.object({
  intakeId:z.string().uuid(),sourceKey:z.string().regex(/^[A-Za-z0-9_-]{5,200}$/),
  manifest:z.string().regex(/^[a-f0-9]{64}$/),inputFingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  retry:z.object({priorStartedAt:z.string().datetime(),priorUpdatedAt:z.string().datetime()}).strict().optional()
}).strict();
type ApprovedPilot=z.infer<typeof pilotSchema>;
const archiveTestSchema=z.object({intakeId:z.string().uuid(),jobId:z.string().uuid(),resultHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export function parseApprovedTestArchive(raw:string|undefined){
  try{const result=archiveTestSchema.safeParse(JSON.parse(raw??'null'));return result.success?result.data:undefined;}catch{return undefined;}
}
const ambiguityDetail='Drawing title blocks do not identify one unambiguous project and site. Keep all files in Drive.';
const identitySchema=z.object({sourceKey:z.string().regex(/^[A-Za-z0-9_-]{5,200}$/),manifest:z.string().regex(/^[a-f0-9]{64}$/),drawingHashes:z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(10),projectTitle:z.string().trim().min(1).max(200),location:z.string().trim().min(5).max(300)}).strict();
export function parseApprovedIdentity(raw:string|undefined){
  try{const result=identitySchema.safeParse(JSON.parse(raw??'null'));return result.success?result.data:undefined;}catch{return undefined;}
}
// One explicitly approved, exact, no-API recalculation of an existing pilot.
// A revision of scope or source files requires a new review, never an auto retry.
const offlinePlanSchema=z.object({intakeId:z.string().uuid(),inputFingerprint:z.string().regex(/^[a-f0-9]{64}$/),priorResultHash:z.string().regex(/^[a-f0-9]{64}$/),sourceCount:z.number().int().min(1).max(100),calibrationEvidence:z.string().min(20).max(1200),measurements:z.unknown()}).strict();
type OfflinePlan=z.infer<typeof offlinePlanSchema>;
export function parseOfflineQuantityPlan(raw:string|undefined):OfflinePlan|undefined{
 if(!raw||raw.length>150000)return undefined;
 try{
  const decoded=gunzipSync(Buffer.from(raw,'base64'),{maxOutputLength:600000});
  const p=offlinePlanSchema.safeParse(JSON.parse(decoded.toString('utf8')));
  return p.success?p.data:undefined;
 }catch{return undefined;}
}
export function parseApprovedPilot(raw:string|undefined):ApprovedPilot|undefined {
  if(!raw)return undefined;
  try{const p=pilotSchema.safeParse(JSON.parse(raw));return p.success?p.data:undefined;}catch{return undefined;}
}
export function driveBatchManifest(batch:DriveBatch):string {
  return sha(JSON.stringify(batch.items.map(f=>[f.id,f.name,f.size||'',f.version||'',f.modifiedTime||'',f.md5Checksum||'']).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))));
}
type Source=Pick<PrivateDriveSource,'batches'|'download'>;
type Estimator=Pick<ModelTakeoff,'extract'>;
export class IntakeWorker{
  private drawing:PostgresDrawingWorkflowRepository;
  private evidence:PostgresJobEvidence;
  private source?:Source;private estimator?:Estimator;private pilot?:ApprovedPilot;private offlinePlan?:OfflinePlan;private rates:RateBook=[];private configuredError=false;
  constructor(private sql:Sql,private config:IntakeConfig,override?:{source?:Source;estimator?:Estimator;rates?:RateBook}){
    this.drawing=new PostgresDrawingWorkflowRepository(sql);this.evidence=new PostgresJobEvidence(sql);
    try{
      this.source=override?.source??(config.folderId&&config.credentials?new PrivateDriveSource(config.folderId,config.credentials):undefined);
      this.pilot=parseApprovedPilot(config.pilotJson);
      this.offlinePlan=parseOfflineQuantityPlan(config.quantityPlanB64);
      this.estimator=this.pilot&&this.source?(override?.estimator??(config.apiKey&&config.model&&config.audioModel?new ModelTakeoff(config.apiKey,config.model,config.audioModel):undefined)):undefined;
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
      case when a.result ? 'takeoff' and a.intake_ref=${this.pilot?.intakeId??''} and exists(select 1 from drive_intake_receipt r where r.source_key=${this.pilot?.sourceKey??''} and r.linked_intake=a.intake_ref and r.stage='Imported' and r.source_manifest=${this.pilot?.manifest??''} and r.processed_manifest=r.source_manifest) and a.rate_fingerprint=${this.rateFingerprint()} and a.input_fingerprint=(select encode(sha256(convert_to(coalesce(string_agg(z.hash,':' order by z.hash COLLATE "C"),''),'UTF8')),'hex') from (
        select 'd:'||d.source_hash::text as hash union all select 'd:'||f.source_hash::text from drawing_intake_file f where f.drawing_intake_id=d.id union all select 'e:'||e.kind||':'||e.source_hash::text||':'||encode(sha256(convert_to(e.context,'UTF8')),'hex') from job_evidence e where e.job_id=d.job_id
      ) z) then a.result-'_priorAttempt'-'_previousQuantityResult'-'_quantityRevision' else null end as result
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
    const manifest=driveBatchManifest(batch);
    const [receipt]=await this.sql`select * from drive_intake_receipt where source_key=${batch.key}`;
    if(!receipt||receipt.source_manifest!==manifest){
      await this.sql`insert into drive_intake_receipt(source_key,folder_label,source_manifest,stage,detail) values(${batch.key},${batch.name},${manifest},'Detected','Waiting for a stable file batch') on conflict(source_key) do update set folder_label=excluded.folder_label,source_manifest=excluded.source_manifest,stage=excluded.stage,detail=excluded.detail,stable_since=now(),updated_at=now()`;return;
    }
    const identity=parseApprovedIdentity(this.config.identityJson);
    const resolving=!!identity&&identity.sourceKey===batch.key&&identity.manifest===manifest&&!receipt.linked_intake&&receipt.stage==='Needs review'&&receipt.detail===ambiguityDetail;
    if((receipt.processed_manifest===manifest&&!resolving)||Date.now()-new Date(receipt.stable_since).getTime()<30000)return;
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
      let titles=await readTitles(group.drawings.map(f=>({filename:f.name,buffer:f.bytes})));
      if(resolving&&identity){
        // Explicit, source-verified site/title resolution, bound to the entire
        // exact previously rejected pack. Never infer a client name or override
        // a different site/changed pack. No permission for an unrelated job.
        if(JSON.stringify([...hashes].sort())!==JSON.stringify([...identity.drawingHashes].sort())||group.evidence.length||unavailable.length||group.blocked.length){
          await this.setReceipt(batch,'Needs review','Approved identity does not match exact drawing-only pack.',manifest,undefined,true);return;
        }
        const evidence=group.drawings.map(f=>({file:f.name,page:1}));
        titles={projectTitle:[{value:identity.projectTitle,evidence}],location:[{value:identity.location,evidence}],clientName:[]};
      }
      if(titles.location.length!==1||titles.projectTitle.length!==1||titles.clientName.length>1){
        await this.setReceipt(batch,'Needs review',ambiguityDetail,manifest,undefined,true);return;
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
  private async approvedReceipt(pilot:ApprovedPilot,batches:DriveBatch[]){
    if(!batches.some(b=>b.key===pilot.sourceKey&&b.items.length>0&&driveBatchManifest(b)===pilot.manifest))return false;
    const [r]=await this.sql`select linked_intake,source_manifest,processed_manifest,stage from drive_intake_receipt where source_key=${pilot.sourceKey}`;
    return r?.linked_intake===pilot.intakeId&&r?.stage==='Imported'&&r?.source_manifest===pilot.manifest&&r?.processed_manifest===pilot.manifest;
  }
  private eligibleSnapshot(snap:Awaited<ReturnType<IntakeWorker['snapshot']>>,pilot:ApprovedPilot){
    return !!snap&&snap.row.intake_id===pilot.intakeId&&snap.fingerprint===pilot.inputFingerprint&&snap.row.status==='REVIEW_REQUIRED'&&!snap.row.existing_estimate&&!snap.row.quote;
  }
  async applyOfflineQuantityPlan(successfulScan:DriveBatch[]=[]){
    const plan=this.offlinePlan,pilot=this.pilot,source=this.source;
    if(!plan||!pilot||!source||plan.intakeId!==pilot.intakeId||plan.inputFingerprint!==pilot.inputFingerprint||!await this.approvedReceipt(pilot,successfulScan))return;
    const id=pilot.intakeId;
    const [previous]=await this.sql`select intake_ref from automated_takeoff where intake_ref=${id}
      and stage='Needs review' and input_fingerprint=${pilot.inputFingerprint} and result ? 'takeoff'
      and not (result ? '_quantityRevision') and encode(sha256(convert_to(result::text,'UTF8')),'hex')=${plan.priorResultHash}`;
    if(!previous)return;
    const snap=await this.snapshot(id);
    if(!snap||!this.eligibleSnapshot(snap,pilot)||snap.draws.length+snap.evidence.length!==plan.sourceCount)return;
    // Source bytes were previously fingerprinted and approved. Recheck all
    // retained bytes and current receipt before applying any reviewed geometry.
    for(const f of snap.draws){const bytes=(await this.drawing.getFile(id,Number(f.position)))?.buffer;if(!bytes||sha(bytes)!==f.source_hash)return;}
    for(const f of snap.evidence){const file=await this.evidence.download(snap.row.job_id,f.id);if(sha(file.buffer)!==f.source_hash)return;}
    const takeoff=recoverMeasuredTakeoff(plan.measurements,plan.sourceCount,{verifiedCalibration:true});
    if(!takeoff.lines.length||!takeoff.quantityPlan?.assemblies.length)return;
    const priced=costTakeoff(takeoff,[],'offline-'+plan.priorResultHash.slice(0,24),new Date());
    if(!await this.approvedReceipt(pilot,await source.batches())||!this.eligibleSnapshot(await this.snapshot(id),pilot))return;
    // Existing pilot and first-attempt history remain preserved, never deleted.
    // Exact previous-result hash ensures replay/stale plan cannot overwrite a newer review.
    await this.sql`update automated_takeoff a set detail=${'Offline quantity recalculation: '+priced.rows.length+' material/labour/plant workload rows prepared; no price or additional API call. Review measured scope and productivity.'},
      result=jsonb_build_object('_previousQuantityResult',a.result,'_quantityRevision',${plan.priorResultHash}::text) || ${JSON.stringify({takeoff,...priced})}::jsonb,
      updated_at=now(),rate_fingerprint=${this.rateFingerprint()}
      where a.intake_ref=${id} and a.input_fingerprint=${pilot.inputFingerprint} and a.stage='Needs review'
        and a.result ? 'takeoff' and not (a.result ? '_quantityRevision')
        and encode(sha256(convert_to(a.result::text,'UTF8')),'hex')=${plan.priorResultHash}
        and exists(select 1 from drive_intake_receipt r where r.source_key=${pilot.sourceKey} and r.linked_intake=a.intake_ref and r.stage='Imported' and r.source_manifest=${pilot.manifest} and r.processed_manifest=r.source_manifest)
        and exists(select 1 from drawing_intake d where d.id::text=a.intake_ref and d.status='REVIEW_REQUIRED'
          and a.input_fingerprint=(select encode(sha256(convert_to(coalesce(string_agg(z.hash,':' order by z.hash COLLATE "C"),''),'UTF8')),'hex') from (
           select 'd:'||d.source_hash::text as hash union all select 'd:'||f.source_hash::text from drawing_intake_file f where f.drawing_intake_id=d.id union all select 'e:'||e.kind||':'||e.source_hash::text||':'||encode(sha256(convert_to(e.context,'UTF8')),'hex') from job_evidence e where e.job_id=d.job_id) z)
          and not exists(select 1 from drawing_working_estimate w where w.drawing_intake_id=d.id)
          and not exists(select 1 from budget_quote_version q where q.drawing_intake_id=d.id))`;
  }
  async estimateOne(successfulScan:DriveBatch[]=[]){
    const pilot=this.pilot,source=this.source,estimator=this.estimator;
    if(!pilot||!source||!estimator||!await this.approvedReceipt(pilot,successfulScan))return;
    const id=pilot.intakeId,rateHash=this.rateFingerprint();
    // Never select another queued draft. Only a separately approved retry of
    // this exact failed attempt may proceed; an archived attempt consumes it.
    const [previous]=await this.sql`select intake_ref,stage,
      (started_at=${pilot.retry?.priorStartedAt??null}::timestamptz and updated_at=${pilot.retry?.priorUpdatedAt??null}::timestamptz
      and input_fingerprint=${pilot.inputFingerprint} and stage='Needs review' and (result is null or result='null'::jsonb)) as retry_eligible
      from automated_takeoff where intake_ref=${id}`;
    if(pilot.retry?!previous?.retry_eligible:!!previous)return;
    const snap=await this.snapshot(id);
    if(!snap||!this.eligibleSnapshot(snap,pilot))return;
    const docs:Parameters<Estimator['extract']>[0]=[];
    try{
      for(const f of snap.draws){const bytes=(await this.drawing.getFile(id,Number(f.position)))?.buffer;if(!bytes||sha(bytes)!==f.source_hash)throw new Error('Drawing fingerprint changed');docs.push({filename:f.original_filename,mime:'application/pdf',kind:'drawing',bytes});}
      for(const f of snap.evidence){const file=await this.evidence.download(snap.row.job_id,f.id);if(sha(file.buffer)!==f.source_hash)throw new Error('Evidence fingerprint changed');docs.push({filename:f.original_filename,mime:f.mime_type,kind:f.kind,bytes:file.buffer,context:f.context});}
      // Fail closed if Drive is unavailable, the batch is absent, or anything
      // changed while preparing the request.
      if(!await this.approvedReceipt(pilot,await source.batches()))return;
      const before=await this.snapshot(id);
      if(!this.eligibleSnapshot(before,pilot))return;
    }catch{return;}
    // Atomic, durable single-attempt claim before any paid provider call.
    const [claim]=pilot.retry
      ? await this.sql`update automated_takeoff a set stage='Working',detail='Preparing approved retry: reading retained drawings and instructions',
          result=jsonb_build_object('_priorAttempt',to_jsonb(a)),rate_fingerprint=${rateHash},started_at=now(),updated_at=now()
          where a.intake_ref=${id} and a.input_fingerprint=${snap.fingerprint} and a.stage='Needs review'
            and a.started_at=${pilot.retry.priorStartedAt}::timestamptz and a.updated_at=${pilot.retry.priorUpdatedAt}::timestamptz
            and (a.result is null or a.result='null'::jsonb)
          returning intake_ref,started_at::text as attempt_start`
      : await this.sql`insert into automated_takeoff(intake_ref,input_fingerprint,rate_fingerprint,stage,detail,started_at) values(${id},${snap.fingerprint},${rateHash},'Working','Reading retained drawings and client instructions',now())
          on conflict(intake_ref) do nothing returning intake_ref,started_at::text as attempt_start`;
    if(!claim)return;
    // Preserve exact first-attempt record across progress, failure and success.
    // Guard writes by the exact claimed timestamp to prevent stale worker writes.
    const update=async(stage:string,detail:string,result:unknown=null)=>this.sql`update automated_takeoff set stage=${stage},detail=${detail},
      result=case when result ? '_priorAttempt' then jsonb_build_object('_priorAttempt',result->'_priorAttempt') || coalesce(nullif(${JSON.stringify(result)}::jsonb,'null'::jsonb),'{}'::jsonb)
        else ${JSON.stringify(result)}::jsonb end,updated_at=now() where intake_ref=${id} and input_fingerprint=${snap.fingerprint} and started_at=${claim.attempt_start}::timestamptz`;
    try{
      if(!await this.approvedReceipt(pilot,await source.batches())||!this.eligibleSnapshot(await this.snapshot(id),pilot)){
        await update('Needs review','Approved job inputs or Drive receipt changed; no provider call was made.');return;
      }
      const takeoff=await estimator.extract(docs,this.rates);
      await update('Working','Calculating quantities against dated rate book');
      const priced=costTakeoff(takeoff,this.rates,'auto-'+sha(snap.fingerprint+rateHash).slice(0,24),new Date());
      if(!await this.approvedReceipt(pilot,await source.batches())||!this.eligibleSnapshot(await this.snapshot(id),pilot)){await update('Needs review','Job input or Drive receipt changed during estimation; result not current.');return;}
      await update('Needs review',`Take-off prepared; ${priced.unpriced} resource lines need review or current matching rates. Whole-job price withheld pending scope and rate review.`,{takeoff,...priced});
    }catch(error){
      // Record only bounded diagnostic categories, never provider payloads, client
      // information, credentials, error bodies, or raw source documents.
      const raw=error instanceof Error?error.message:'';
      const diagnostic=['ESTIMATOR_PDF_PAGE_LIMIT','ESTIMATOR_PREFLIGHT_BUDGET','ESTIMATOR_RESULT_JSON','ESTIMATOR_RESULT_SHAPE','Estimator did not complete.'].includes(raw)?raw:'ESTIMATOR_PROCESSING_ERROR';
      const status=typeof (error as {status?:unknown})?.status==='number'?(error as {status:number}).status:null;
      console.warn('Automatic estimator stopped:',diagnostic,status===null?'':('HTTP '+status));
      await update('Needs review','Automatic reading or pricing did not complete ('+diagnostic+(status===null?'':', HTTP '+status)+'). No price was published; review before authorizing another attempt.');
    }
  }
  async tick(){
    if(!this.config.enabled||this.configuredError||!await this.ready())return;
    // Dedicated connection lock excludes a second instance while processing.
    const reserved=await this.sql.reserve();
    try{
      const [r]=await reserved`select pg_try_advisory_lock(617521894) as locked`;
      if(!r?.locked)return;
      try{
        const archive=parseApprovedTestArchive(this.config.archiveTestJson);
        if(archive){
          // Exact owner-approved test only. Durable claim is never reset.
          const [candidate]=await this.sql`select id::text,job_id from drawing_intake where id::text=${archive.intakeId} and job_id=${archive.jobId}`;
          if(candidate)await removeUnusedDrawingDraft(this.sql,archive.intakeId,archive.jobId,'Owner-approved test archive',archive.resultHash);
        }
        // Do not display an interrupted model call as an indefinitely running agent.
        await this.sql`update automated_takeoff set stage='Needs review',detail='Previous automatic analysis was interrupted; no price published.',updated_at=now() where stage='Working' and started_at<now()-interval '15 minutes'`;
        if(this.source){try{const batches=await this.source.batches();let scanSucceeded=true;for(const batch of batches){try{await this.processBatch(batch);}catch{scanSucceeded=false;console.warn('Drive intake batch needs review.');}}if(scanSucceeded){if(this.config.quantityPlanB64){await this.applyOfflineQuantityPlan(batches);}else await this.estimateOne(batches);}}catch{console.warn('Drive intake scan unavailable.');}}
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
