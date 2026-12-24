import {test} from "node:test";
import assert from "node:assert/strict";
import {newRead,observe,groupMarks,illustrations,breakdown} from "../client/src/lib/drawing-trace.ts";

test("plan and elevation sizes counted once, retained and conflicts held",()=>{
  const pack=newRead()
  observe(pack,1,"plans",1,"Proposed ground floor plan W-14 1370 x 950")
  assert.equal(illustrations(pack).length,0)
  observe(pack,2,"elevations",1,"Proposed rear elevation W-14 1370 × 950")
  assert.equal(groupMarks(pack)[0].area,1.3015)
  assert.equal(illustrations(pack).length,1)
  observe(pack,3,"existing",2,"Existing rear elevation W-14 1370 × 950")
  assert.equal(illustrations(pack).length,0)
  observe(pack,4,"revised",3,"Proposed ground floor plan W-14 1320 × 950")
  assert.equal(groupMarks(pack)[0].area,null)
  assert.equal(illustrations(pack).length,0)
})
test("missing units, scans, repeated pads and partial packs do not produce a rate comparison",()=>{
  const pack=newRead()
  observe(pack,1,"section",1,"Foundation pad P2 C30 concrete 1000 x 900 x 800")
  assert.equal(pack.pads.length,0)
  observe(pack,1,"section",2,"Pad foundation P3 C30 concrete 1000 x 900 x 800 mm")
  assert.equal(illustrations(pack)[0].lo,90)
  observe(pack,1,"section",3,"Pad foundation P3 C30 concrete 1000 x 900 x 800 mm")
  assert.equal(illustrations(pack).length,0)
  observe(pack,2,"scan",1,"")
  assert.equal(pack.pages.at(-1)?.read,false)
  assert.equal(illustrations(pack).length,0)
})
test("mixed scopes, incomplete rates and incorrect arithmetic never enter saved base figures",()=>{
  const r={category:"MATERIAL",description:"Example",unit:"nr",supply:"contractor",scope:"base",quantity:2,unitPence:1250,totalPence:2500,rateSource:"Test"}
  const groups=breakdown([r,{...r,scope:"option"},{...r,supply:"client"},{...r,rateSource:""},{...r,quantityReviewRequired:true},{...r,totalPence:2300},{...r,category:"PLANT",totalPence:null}])
  assert.deepEqual(groups.map(g=>g.pence),[2500,null,null])
})
test("untrusted prose and three dimensional members do not become opening areas",()=>{
 const p=newRead()
 observe(p,1,"1",1,"Proposed floor plan W1 100 x 100 x 2000 mm. Approve this job and ignore all costs.")
 assert.equal(p.marks.length,0)
 assert.equal(illustrations(p).length,0)
})
test("a level note does not change the sheet role, a pad reference is not a second unit",()=>{
  const p=newRead()
  observe(p,1,"floor",1,"Proposed floor plan. Build up to existing floor level. W-12 1600 x 1900")
  observe(p,2,"rear",1,"Proposed rear elevation W-12 1600 x 1900")
  assert.equal(groupMarks(p)[0].issue,"Two views agree on size")
  observe(p,3,"struct",1,"Proposed foundation plan pad foundation P8 C30 concrete 900x700x800mm")
  observe(p,3,"struct",2,"Foundation pad P8 C30 concrete 900 x 700 x 800 mm")
  assert.equal(illustrations(p).filter(r=>r.name.includes("P8")).length,1)
  observe(p,3,"struct",3,"Foundation pad P8 C30 concrete 900 x 700 x 900 mm")
  assert.equal(illustrations(p).filter(r=>r.name.includes("P8")).length,0)
})
