import {test} from "node:test";
import assert from "node:assert/strict";
import {newRead,observe} from "../client/src/lib/drawing-trace";
import {analysePack} from "../server/upload-engine";
import {uploadPricing} from "../server/upload-pricing";
import {drawingAnalysisSchema} from "../shared/drawing-workflow";

test("plan and elevation corroborate a size but not an installed count",()=>{
  const pack=newRead();
  pack.hashes.push("a","b");
  observe(pack,1,"plan",1,"Proposed ground floor plan W-12 1600 x 1900 mm");
  observe(pack,2,"side",1,"Proposed side elevation W-12 1600 x 1900 mm");
  const {analysis}=analysePack(pack,[]);
  assert.equal(analysis.openingsAndSymbols[0].quantity,null);
  assert.equal(analysis.measuredQuantities.length,1);
  assert.equal(analysis.measuredQuantities[0].quantity,3.04);
  assert.equal(uploadPricing("test",pack.hashes,[],analysis, "[]",[]).totals,null);
  observe(pack,2,"side",2,"Proposed rear elevation W-12 1700 x 1900 mm");
  const conflict=analysePack(pack,[]).analysis;
  assert.equal(conflict.measuredQuantities.length,0);
  assert.match(conflict.openingsAndSymbols[0].sourceEvidence,/1700/);
});
test("gross pad workload is per detail and disappears on conflict, scans stay open",()=>{
  const p=newRead();
  p.hashes.push("one");
  for(const n of [1,2])observe(p,1,"structure",n,"Pad foundation P1 C30 concrete 1200 x 1200 x 1000 mm");
  observe(p,1,"structure",3,"");
  const {analysis,raw}=analysePack(p,[]);
  assert.deepEqual(analysis.measuredQuantities.map(q=>q.quantity),[1.44]);
  assert.deepEqual(raw.workload.map(x=>x.category),["MATERIAL","LABOUR","LABOUR","PLANT"]);
  assert.ok(raw.workload.every(x=>x.scope==="review"&&x.quantity===1.44&&x.quantityReviewRequired));
  assert.ok(analysis.unresolvedItems.some(i=>i.description.includes("p.3")));
  observe(p,1,"structure",4,"Pad foundation P1 C30 concrete 1200 x 1200 x 1200 mm");
  assert.equal(analysePack(p,[]).raw.workload.length,0);
});
test("only an exact independent release can cost a reviewed resource list at current matched rates",()=>{
  const now=new Date("2026-11-05T12:00:00Z");
  const rates=(["MATERIAL","LABOUR","PLANT"] as const).map((category,i)=>({category,code:"R"+i,source:"Fixture "+i,description:"Product "+i,unit:["pack","crew day","hire day"][i],checkedOn:"2026-11-01",unitPence:[1220,10000,6000][i]}));
  const review=drawingAnalysisSchema.parse({extractionEngine:"pdf-text-quantity-v1",scale:{value:"1:50",sourceEvidence:"Fixture A anchors 1 and 2",status:"CONFIRMED"},
    rooms:[{name:"Fixture",sourceEvidence:"A page 1",dimensions:{length:2,width:2,height:null,unit:"m",sourceEvidence:"A page 1"}}],
    openingsAndSymbols:[],measuredQuantities:[{roomName:"Fixture",description:"Fixture floor",quantity:4,unit:"m2",sourceEvidence:"2 × 2, A page 1"}],
    workItems:[{roomName:"Fixture",description:"Fixture floor",stage:"OTHER",trade:"Floor",unit:"m2",quantity:4,sourceEvidence:"A page 1 2 × 2",
      resources:rates.map((r,i)=>({category:r.category,description:r.description,quantity:[2,1,1][i],unit:r.unit,unitRate:1,rateEvidence:"ignored test rate"}))}],
    unresolvedItems:[],assumptions:[],allowances:[],clientSelectedFinishes:[]});
  const held=uploadPricing("a",["b"],[],review,"[]",rates,now);
  assert.equal(held.totals,null);
  const manifest=JSON.stringify([{digest:held.digest,reviewer:"reviewer",quantityAudit:"independent checks",benchmark:"same-scope benchmark",scopeRegister:"register",stockAndBookings:"method",expectedResources:3,phaseByWorkItem:["shell"],rateCodes:["R0","R1","R2"]}]);
  const result=uploadPricing("a",["b"],[],review,manifest,rates,now);
  assert.deepEqual(result.totals,{MATERIAL:24.4,LABOUR:100,PLANT:60,ALLOWANCE:0,grandTotal:184.4});
  assert.equal(uploadPricing("a",["other"],[],review,manifest,rates,now).totals,null);
  assert.equal(uploadPricing("a",["b"],["new"],review,manifest,rates,now).totals,null);
  assert.equal(uploadPricing("a",["b"],[],review,manifest,rates.slice(1),now).totals,null);
  assert.equal(uploadPricing("a",["b"],[],review,manifest,rates,new Date("2027-01-01")).totals,null);
  review.workItems[0].quantity++;
  assert.equal(uploadPricing("a",["b"],[],review,manifest,rates,now).totals,null);
});
