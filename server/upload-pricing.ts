import { z } from "zod";
import { sha, costTakeoff, type Takeoff } from "./drive-intake-core";
import { rateBook } from "./upload-engine";
import { getDrawingApprovalIssues, type DrawingAnalysis } from "../shared/drawing-workflow";

// A release is private office evidence for one exact reviewed revision. No PDF,
// editable review JSON, login role or browser request can issue its own release.
const proof=z.string().trim().min(1);
const receipts=z.array(z.object({
  digest:z.string().regex(/^[0-9a-f]{64}$/),reviewer:proof,quantityAudit:proof,
  benchmark:proof,scopeRegister:proof,stockAndBookings:proof,expectedResources:z.number().int().positive(),
  phaseByWorkItem:z.array(z.enum(["shell","closeUp","finishes","handover"])),
  rateCodes:z.array(proof)
}).strict());
export function uploadPricing(id:string,hashes:string[],support:string[],review:DrawingAnalysis,
  raw=process.env.SCULPT_UPLOAD_AUDITS_JSON,rates=rateBook(),now=new Date()) {
  const digest=sha(JSON.stringify([id,hashes,[...support].sort(),review]));
  const held=(reason:string)=>({digest,reason,totals:null,analysis:null});
  const issues=getDrawingApprovalIssues(review);
  if(issues.length)return held(issues.join(" "));
  if(review.assumptions.length||review.allowances.length||review.unresolvedItems.some(i=>i.status!=="RESOLVED"||!i.resolution?.trim())
    ||review.clientSelectedFinishes.some(f=>f.selectionStatus==="NOT_SELECTED")
    ||review.workItems.some(i=>i.quantity<=0||!i.resources.length||i.resources.some(r=>r.quantity<=0)))
    return held("Resolve scope, selections, quantities and bookings without allowances.");
  let matches;
  try{matches=receipts.parse(JSON.parse(raw||"[]")).filter(r=>r.digest===digest);}
  catch{return held("Check the private office quantity audit configuration.");}
  if(matches.length!==1)return held("Independent quantity audit and benchmark evidence are required for this exact revision.");
  const audit=matches[0];
  const count=review.workItems.reduce((n,w)=>n+w.resources.length,0);
  if(count!==audit.expectedResources||count!==audit.rateCodes.length||review.workItems.length!==audit.phaseByWorkItem.length)
    return held("Audit coverage differs from the reviewed resources.");
  const lines:Takeoff["lines"]=[];
  const seen=new Set<string>();
  for(const [index,work] of Array.from(review.workItems.entries())){
    for(const resource of work.resources){
      const code=audit.rateCodes[lines.length];
      const rate=rates.find(r=>r.code===code);
      const key=JSON.stringify([work.roomName,work.sourceEvidence,work.description,resource.category,resource.description,resource.unit]).toLowerCase();
      if(seen.has(key))return held("Duplicate resource in the same work item.");
      seen.add(key);
      if(!rate||rate.description!==resource.description||rate.unit!==resource.unit||rate.category!==resource.category||
        !Number.isFinite(Date.parse(rate.checkedOn))||new Date(rate.checkedOn).toISOString().slice(0,10)!==rate.checkedOn)
        return held("Check rate evidence for "+resource.description+" ("+resource.unit+").");
      lines.push({category:resource.category,description:resource.description,unit:resource.unit,quantity:resource.quantity,
        calculation:resource.quantity+" "+resource.unit+" × "+code,phase:audit.phaseByWorkItem[index],scope:"base",supply:resource.category==="MATERIAL"?"contractor":"notApplicable",
        evidence:work.sourceEvidence,rateCode:code,optionLabel:null});
    }
  }
  const checked={status:"reference" as const,evidence:audit.scopeRegister};
  const result=costTakeoff({lines,drawingChecks:{existing:checked,proposed:checked,planning:checked,structural:checked},
    phaseScope:{shell:audit.scopeRegister,closeUp:audit.scopeRegister,finishes:audit.scopeRegister,handover:audit.scopeRegister},openItems:[]},rates,digest,now);
  if(result.unpriced||!Number.isSafeInteger(result.partialSubtotal)||result.rows.some(r=>!r.totalPence||!Number.isSafeInteger(r.totalPence)))
    return held("Every material, labour and plant resource needs a current matched rate.");
  const analysis=structuredClone(review);
  const pence={MATERIAL:0,LABOUR:0,PLANT:0};
  let n=0;
  for(const work of analysis.workItems)for(const r of work.resources){
    const priced=result.rows[n++];
    r.unitRate=priced.unitPence!/100;
    r.rateEvidence=priced.rateSource!;
    pence[r.category]+=priced.totalPence!;
  }
  return {digest,reason:"Independent review matched. Office draft only.",analysis,
    totals:{MATERIAL:pence.MATERIAL/100,LABOUR:pence.LABOUR/100,PLANT:pence.PLANT/100,ALLOWANCE:0,grandTotal:result.partialSubtotal/100}};
}
