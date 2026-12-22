import {test} from 'node:test';
import assert from 'node:assert/strict';
import {classifyFiles,costTakeoff,destination,sha,rateBookSchema,takeoffSchema} from '../server/drive-intake-core';
import {intakeConfig} from '../server/drive-intake-worker';
const byte=(name:string,body:string,mimeType='application/pdf')=>({id:name,version:'1',name,mimeType,bytes:Buffer.from(body),size:Buffer.byteLength(body)});
const date=new Date('2026-12-22T00:00:00Z');
const check={status:'partial' as const,evidence:'Source 1, page 1'};
const base={drawingChecks:{planning:check,existing:check,proposed:check,structural:check},phaseScope:{shell:'Foundations',closeUp:'None shown',finishes:'None shown',handover:'None shown'},openItems:[],lines:[{phase:'shell' as const,category:'MATERIAL' as const,description:'Facing brick',unit:'each',quantity:100,calculation:'5 m2 x 20',evidence:'Source 1, p1',rateCode:'brick'}]};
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
test('strict rate match, provisional price arithmetic and four phase reconciliation',()=>{
 const data=costTakeoff(takeoffSchema.parse(base),book,'test',date);
 assert.equal(data.estimate?.buildCost,21000);
 assert.equal(data.estimate?.markup,6300);
 assert.equal(data.estimate?.exVat,27300);
 assert.equal(data.estimate?.totalWithIllustrativeVat,32760);
 assert.equal(Object.values(data.estimate!.phases).reduce((a,b)=>a+b,0),27300);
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
