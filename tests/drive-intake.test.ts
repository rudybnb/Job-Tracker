import {test} from 'node:test';
import assert from 'node:assert/strict';
import {classifyFiles,costTakeoff,destination,sha,rateBookSchema,takeoffSchema} from '../server/drive-intake-core';
import {driveBatchManifest,intakeConfig,parseApprovedPilot,IntakeWorker} from '../server/drive-intake-worker';
const byte=(name:string,body:string,mimeType='application/pdf')=>({id:name,version:'1',name,mimeType,bytes:Buffer.from(body),size:Buffer.byteLength(body)});
const date=new Date('2026-12-22T00:00:00Z');
const check={status:'partial' as const,evidence:'Source 1, page 1'};
const base={drawingChecks:{planning:check,existing:check,proposed:check,structural:check},phaseScope:{shell:'Foundations',closeUp:'None shown',finishes:'None shown',handover:'None shown'},openItems:[],lines:[{phase:'shell' as const,category:'MATERIAL' as const,description:'Facing brick',unit:'each',quantity:100,calculation:'5 m2 x 20',evidence:'Source 1, p1',rateCode:'brick',scope:'base' as const,optionLabel:null,supply:'contractor' as const}]};
const book=rateBookSchema.parse([{code:'brick',category:'MATERIAL',description:'Facing brick',unit:'each',unitPence:200,source:'Synthetic fixture',checkedOn:'2026-12-20'}]);
test('PDF and evidence deduplication and video rejection',()=>{
 const f=byte('plan.pdf','%PDF-123');
 const group=classifyFiles([f,{...f,id:'duplicate'},byte('Client finishes.pdf','%PDF-456'),byte('voice.wav','RIFF0000WAVE000','audio/wav'),byte('walkthrough.mp4','0000ftyp','video/mp4')]);
 assert.equal(group.drawings.length,1);assert.equal(group.evidence.length,2);assert.equal(group.blocked.length,1);
});
test('same drawing pack in any order reuses identity, conflicting/revised pack never auto-creates',()=>{
 const c={intakeId:'in',jobId:'job',location:'10 Test Rd',clientName:null,status:'REVIEW_REQUIRED',hashes:['a','b']};
 assert.equal(destination(['b','a'],null,[c]).kind,'existing');
 assert.equal(destination(['a','b'],'11 Test Rd',[c]).kind,'blocked');
 assert.equal(destination(['a','b'],null,[c,c]).kind,'blocked');
 assert.equal(destination(['a','c'],'10 Test Rd',[c]).kind,'blocked');
 assert.equal(destination(['x'],null,[c]).kind,'blocked');
 assert.equal(destination(['x'],'12 Test Rd',[c]).kind,'new');
});
test('strict rate match and partial base phase reconciliation without full price',()=>{
 const data=costTakeoff(takeoffSchema.parse(base),book,'test',date);
 assert.equal(data.estimate,null);
 assert.equal(data.partialSubtotal,20000);
 assert.equal(Object.values(data.phaseSubtotals).reduce((a,b)=>a+b,0),20000);
 assert.match(data.openItems.join(' '),/Whole-job price withheld/);
 assert.equal(data.rows[0].rateSource,'Synthetic fixture (2026-12-20)');
});
test('never display a full job price for missing rate, wrong item, stale source or open scope',()=>{
 for(const rates of [[],[{...book[0],description:'Engineering brick'}],[{...book[0],checkedOn:'2026-09-01'}],[{...book[0],unit:'pack'}]]){
   const result=costTakeoff(takeoffSchema.parse(base),rates,'test',date);assert.equal(result.estimate,null);assert.equal(result.unpriced,1);
 }
 const result=costTakeoff(takeoffSchema.parse({...base,openItems:['Unknown structural size']}),book,'test',date);
 assert.equal(result.estimate,null);assert.equal(result.partialSubtotal,20000);
});
test('automatic feature off by default; no credentials are required for manual uploads',()=>{
 assert.equal(intakeConfig({}).enabled,false);
 assert.equal(intakeConfig({SCULPT_AUTOMATED_INTAKE:'true'}).enabled,true);
});

test('paid estimating requires an explicit valid pilot and a successful matching Drive scan',async()=>{
 const batch={key:'pilot-folder',name:'Pilot',items:[{id:'file-1',name:'drawing.pdf',mimeType:'application/pdf',version:'1',size:'100'}]};
 const pilot={intakeId:'f7d3a39a-346e-4d3f-9706-f83de77d1a20',sourceKey:batch.key,manifest:driveBatchManifest(batch),inputFingerprint:'b'.repeat(64)};
 assert.deepEqual(parseApprovedPilot(JSON.stringify(pilot)),pilot);
 for(const invalid of [undefined,'not JSON','{}',JSON.stringify({...pilot,manifest:'anything'}),JSON.stringify({...pilot,extra:'unapproved'})])assert.equal(parseApprovedPilot(invalid),undefined);
 assert.notEqual(driveBatchManifest({...batch,items:[{...batch.items[0],version:'2'}]}),pilot.manifest);
 let sqlCalls=0,providerCalls=0;
 const sql=(async()=>{sqlCalls++;throw new Error('unexpected database access');}) as any;
 const source={batches:async()=>[batch],download:async()=>{throw new Error('unexpected download');}};
 const estimator={extract:async()=>{providerCalls++;return takeoffSchema.parse(base);}};
 const unapproved=new IntakeWorker(sql,{enabled:true},{source,estimator});
 await unapproved.estimateOne([batch]);
 const approved=new IntakeWorker(sql,{enabled:true,pilotJson:JSON.stringify(pilot)},{source,estimator});
 await approved.estimateOne([]);
 await approved.estimateOne([{...batch,items:[{...batch.items[0],version:'2'}]}]);
 assert.equal(sqlCalls,0);assert.equal(providerCalls,0);
});

test('option and client-supplied items never inflate the partial base price',()=>{
 const line=base.lines[0];
 const rows=[
 {...line,description:'Base masonry',quantity:1,rateCode:'base'},
 {...line,description:'Kitchen',phase:'finishes',quantity:1,rateCode:'kit',scope:'option',optionLabel:'Kitchen'},
 {...line,description:'Boiler',phase:'finishes',quantity:1,rateCode:'boiler',scope:'option',optionLabel:'Boiler'},
 {...line,description:'Client tile',phase:'finishes',quantity:1,rateCode:'tile',supply:'client'},
 {...line,description:'Tile fitting',phase:'finishes',category:'LABOUR',quantity:1,rateCode:'fit',supply:'notApplicable'},
 {...line,description:'Adhesive',phase:'finishes',quantity:1,rateCode:'adhesive'},
 {...line,description:'Unclear item',phase:'finishes',quantity:1,rateCode:'unknown',scope:'review'},
 ];
 const amounts=[100000,30000,20000,5000,12000,3000,9000];
 const rates=rateBookSchema.parse(rows.map((r,i)=>({...book[0],code:r.rateCode,category:r.category,description:r.description,unitPence:amounts[i]})));
 const price=costTakeoff(takeoffSchema.parse({...base,lines:rows}),rates,'test',date);
 assert.equal(price.partialSubtotal,115000);
 assert.equal(price.optionSubtotals.Kitchen,30000);
 assert.equal(price.optionSubtotals.Boiler,20000);
 assert.equal(price.rows[3].totalPence,0);
 assert.equal(price.rows[3].unitPence,null);
 assert.equal(price.rows[6].totalPence,null);
 assert.equal(price.estimate,null);
});

test('valid quantities survive malformed sibling lines and missing drawing checks',async()=>{
 const {recoverTakeoff}=await import('../server/drive-intake-core');
 const result=recoverTakeoff({...base,drawingChecks:{...base.drawingChecks,proposed:{status:'checked',evidence:'Source 1'}},lines:[
 {...base.lines[0],calculation:'Detailed calculation '.repeat(25)},
 {...base.lines[0],evidence:'No ordinal here'},
 {...base.lines[0],quantity:-1},
 {...base.lines[0],evidence:'Source 1 and Source 99'},
 ]},5);
 assert.equal(result.lines.length,1);
 assert.equal(result.drawingChecks.proposed.status,'pending');
 assert.match(result.openItems.join(' '),/3 model resource lines omitted/);
 assert.equal(costTakeoff(result,book,'test',date).estimate,null);
});

test('unrecoverable model output is rejected; no quantities invented',async()=>{
 const {recoverTakeoff}=await import('../server/drive-intake-core');
 assert.throws(()=>recoverTakeoff({wrong:'shape'},5),/ESTIMATOR_RESULT_SHAPE/);
 const result=recoverTakeoff({lines:[{...base.lines[0],quantity:0}]},5);
 assert.equal(result.lines.length,0);
 assert.equal(result.drawingChecks.structural.status,'pending');
 assert.equal(costTakeoff(result,[],'test',date).estimate,null);
});

test('retry authorization must name the exact failed-attempt timestamps',()=>{
 const pilot={intakeId:'f7d3a39a-346e-4d3f-9706-f83de77d1a20',sourceKey:'pilot-folder',manifest:'a'.repeat(64),inputFingerprint:'b'.repeat(64)};
 const retry={priorStartedAt:'2026-12-22T18:57:15.989197Z',priorUpdatedAt:'2026-12-22T18:59:27.902466Z'};
 assert.deepEqual(parseApprovedPilot(JSON.stringify({...pilot,retry})),{...pilot,retry});
 for(const invalid of [{},{priorStartedAt:retry.priorStartedAt},{...retry,priorUpdatedAt:'yesterday'},{...retry,extra:true}])assert.equal(parseApprovedPilot(JSON.stringify({...pilot,retry:invalid})),undefined);
});
