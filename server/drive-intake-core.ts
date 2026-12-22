import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_DRAWING_PDFS, MAX_DRAWING_PACK_BYTES, MAX_PDF_BYTES } from '../shared/drawing-pack-limits';
import { validateEvidence } from './job-evidence';

export const sha = (bytes:Buffer|string) => createHash('sha256').update(bytes).digest('hex');
export type IncomingFile = {id:string;name:string;mimeType:string;size:number;version:string;bytes:Buffer};
export type FileGroup = {drawings:IncomingFile[];evidence:{file:IncomingFile;kind:'voice'|'finish';mime:string}[];blocked:string[]};
export const safeName = (name:string)=> name.replace(/^.*[\\/]/,'').replace(/[\x00-\x1f\x7f]/g,'_').slice(0,255);
export function classifyFiles(files:IncomingFile[]):FileGroup {
  const drawings:IncomingFile[]=[],evidence:FileGroup['evidence']=[],blocked:string[]=[];
  const seen=new Set<string>();
  for(const file of files){
    const name=safeName(file.name),ext=name.toLowerCase().split('.').pop();
    if(file.bytes.length!==file.size||!file.size){blocked.push(`${name}: incomplete file`);continue;}
    const hash=sha(file.bytes);if(seen.has(hash))continue;seen.add(hash);
    const voice=/^(wav|mp3|ogg|oga|opus|m4a)$/.test(ext||'') || ((ext==='webm'||ext==='mp4')&&file.mimeType.startsWith('audio/'));
    if(ext==='pdf'&&!/\b(?:finish(?:es|ing)?|client selection|material list|product specification|supplier quote|quotation)\b/i.test(name)){
      if(file.size>MAX_PDF_BYTES||file.bytes.subarray(0,5).toString()!=='%PDF-'){blocked.push(`${name}: unsupported drawing PDF`);continue;}
      drawings.push({...file,name});continue;
    }
    try {const validated=validateEvidence(voice?'voice':'finish',name,file.bytes);evidence.push({file:{...file,name:validated.filename},kind:validated.kind,mime:validated.mime});}
    catch {blocked.push(`${name}: retained in Drive; unsupported for automatic intake`);}
  }
  if(drawings.length>MAX_DRAWING_PDFS||drawings.reduce((n,f)=>n+f.size,0)>MAX_DRAWING_PACK_BYTES)blocked.push('Drawing pack exceeds supported file limits.');
  if(evidence.length>50||evidence.reduce((n,f)=>n+f.file.size,0)>100*1024*1024)blocked.push('Supporting file limits exceeded.');
  return {drawings,evidence,blocked};
}
export type JobCandidate = {intakeId:string;jobId:string;location:string|null;clientName:string|null;hashes:string[];status:string};
const normalize=(s:string|null)=> (s||'').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g,'');
export const locationKey=(s:string|null)=>normalize((s||'').replace(/\b(?:road|rd)\b/gi,'road').replace(/\b(?:street|st)\b/gi,'street').replace(/\b(?:avenue|ave)\b/gi,'avenue'));
export function destination(hashes:string[],location:string|null,candidates:JobCandidate[]){
  const expected=[...hashes].sort().join(':');
  const exact=candidates.filter(c=>[...c.hashes].sort().join(':')===expected);
  if(exact.length===1 && (!location||locationKey(location)===locationKey(exact[0].location)))return {kind:'existing' as const,job:exact[0]};
  if(exact.length)return {kind:'blocked' as const,reason:'Matching drawings have conflicting or multiple job records. Review one destination.'};
  const overlaps=candidates.filter(c=>c.hashes.some(h=>hashes.includes(h)) || (location&&locationKey(location)===locationKey(c.location)));
  if(overlaps.length)return {kind:'blocked' as const,reason:'A related job or drawing revision already exists. Review the revision before creating a draft.'};
  if(!location)return {kind:'blocked' as const,reason:'No unique drawing-supported site address yet.'};
  return {kind:'new' as const};
}
const label=z.string().trim().min(1).max(300);
const stage=z.enum(['shell','closeUp','finishes','handover']);
const category=z.enum(['MATERIAL','LABOUR','PLANT']);
const evidenceLabel=z.string().trim().min(1).max(1200);
const draftCheck=z.object({status:z.enum(['reference','partial','pending','missing','notRequired']),evidence:evidenceLabel});
const takeoffLine=z.object({phase:stage,category,description:label,unit:label,quantity:z.number().finite().positive().max(1e8),calculation:evidenceLabel,evidence:evidenceLabel,rateCode:label.nullable(),scope:z.enum(["base","option","review"]).default("review"),optionLabel:label.nullable().default(null),supply:z.enum(["contractor","client","unknown","notApplicable"]).default("unknown")});
export const takeoffSchema=z.object({
  drawingChecks:z.object({planning:draftCheck,existing:draftCheck,proposed:draftCheck,structural:draftCheck}),
  lines:z.array(takeoffLine).max(500),
  openItems:z.array(evidenceLabel).max(100),
  phaseScope:z.object({shell:evidenceLabel,closeUp:evidenceLabel,finishes:evidenceLabel,handover:evidenceLabel}),
}).strict();
export type Takeoff=z.infer<typeof takeoffSchema>;
const record=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
/** Keep individually valid draft quantities; invalid evidence never becomes a quantity or price. */
export function recoverTakeoff(value:unknown,docCount:number):Takeoff {
  const object=record(value), issues:string[]=[];
  if(!Array.isArray(object.lines))throw new Error('ESTIMATOR_RESULT_SHAPE');
  const drawingChecks={} as Takeoff['drawingChecks'];
  for(const key of ['planning','existing','proposed','structural'] as const){
    const candidate=draftCheck.safeParse(record(object.drawingChecks)[key]);
    drawingChecks[key]=candidate.success?candidate.data:{status:'pending',evidence:'Model check missing or invalid; review original sheets.'};
    if(!candidate.success)issues.push('Review '+key+': invalid or missing drawing check.');
  }
  const phaseScope={} as Takeoff['phaseScope'];
  for(const key of ['shell','closeUp','finishes','handover'] as const){
    const candidate=evidenceLabel.safeParse(record(object.phaseScope)[key]);
    phaseScope[key]=candidate.success?candidate.data:'Scope not recorded; review required.';
    if(!candidate.success)issues.push('Review '+key+': phase scope missing or invalid.');
  }
  const lines:Takeoff['lines']=[];
  let rejected=0;
  for(const raw of object.lines.slice(0,500)){
    const row=takeoffLine.safeParse(raw);
    if(!row.success){rejected++;continue;}
    const source=[...row.data.evidence.matchAll(/\bsource\s+(\d+)\b/gi)].map(m=>Number(m[1]));
    if(!source.length||source.some(n=>n<1||n>docCount)){rejected++;continue;}
    lines.push(row.data);
  }
  rejected+=Math.max(0,object.lines.length-500);
  if(rejected)issues.push(rejected+' model resource lines omitted: invalid quantity, category, scope or source reference. Inspect originals.');
  const provided=Array.isArray(object.openItems)?object.openItems.map(x=>evidenceLabel.safeParse(x)):[];
  if(!Array.isArray(object.openItems)||provided.some(x=>!x.success))issues.push('One or more model uncertainty notes are missing or invalid; review all scope.');
  const openItems=[...issues,...provided.flatMap(x=>x.success?[x.data]:[])];
  if(openItems.length>100)openItems.splice(99,openItems.length-99,'Additional uncertainty notes exceed the display limit; the entire job needs review.');
  return takeoffSchema.parse({drawingChecks,phaseScope,lines,openItems});
}
export const rateBookSchema=z.array(z.object({code:label,category,description:label,unit:label,unitPence:z.number().int().positive().max(1e9),source:label,checkedOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).strict()).max(1500).superRefine((a,c)=>{if(new Set(a.map(x=>x.code)).size!==a.length)c.addIssue({code:'custom',message:'Duplicate rate codes'});});
export type RateBook=z.infer<typeof rateBookSchema>;
export function costTakeoff(takeoff:Takeoff,rates:RateBook,_revision:string,now:Date){
  const indexed=new Map(rates.map(r=>[r.code,r]));const direct={shell:0,closeUp:0,finishes:0,handover:0};
  const optionSubtotals:Record<string,number>=Object.create(null);
  const rows=takeoff.lines.map(line=>{
    const clientSupply=line.category==='MATERIAL'&&line.supply==='client';
    const review=line.scope==='review'||(line.scope==='option'&&!line.optionLabel)||(line.category==='MATERIAL'&&line.supply!=='contractor'&&!clientSupply);
    const matches=rates.filter(x=>x.category===line.category&&normalize(x.unit)===normalize(line.unit)&&normalize(x.description)===normalize(line.description));
    const r=line.rateCode?indexed.get(line.rateCode):matches.length===1?matches[0]:undefined;
    const date=r?new Date(r.checkedOn+'T00:00:00Z'):null;
    const valid=!clientSupply&&!review&&r&&r.category===line.category&&normalize(r.unit)===normalize(line.unit)&&normalize(r.description)===normalize(line.description)&&date&&Date.parse(r.checkedOn)<=now.getTime()&&now.getTime()-date.getTime()<=30*86400000;
    const total=clientSupply?0:valid?Math.round(line.quantity*r.unitPence):null;
    if(total!==null&&line.scope==='base'&&!review&&!clientSupply)direct[line.phase]+=total;
    if(total!==null&&line.scope==='option'&&line.optionLabel&&!review&&!clientSupply)optionSubtotals[line.optionLabel]=(optionSubtotals[line.optionLabel]??0)+total;
    return {...line,unitPence:valid?r.unitPence:null,totalPence:total,rateSource:valid?`${r.source} (${r.checkedOn})`:null,pricingStatus:clientSupply?'Client supplies — material excluded':review?'Scope or supply responsibility needs review':valid?'Matched dated rate':'Current matching rate not available'};
  });
  const unresolved=takeoff.openItems.slice();const unpriced=rows.filter(r=>r.totalPence===null).length;
  if(unpriced)unresolved.push(`${unpriced} resource lines need scope, supply responsibility or matching current rates.`);
  if(!rows.length)unresolved.push('No quantified work items extracted.');
  // A model cannot certify its own completeness. This first automatic pass
  // always remains an evidenced take-off with partial base and option subtotals.
  // A reviewed estimate is created only through the separate admin workflow.
  unresolved.push('Whole-job price withheld: review required scope, base versus options, supply responsibility and rates before pricing.');
  const partialSubtotal=Object.values(direct).reduce((a,b)=>a+b,0);
  return {rows,partialSubtotal,phaseSubtotals:direct,optionSubtotals,unpriced,openItems:unresolved,estimate:null};
}
