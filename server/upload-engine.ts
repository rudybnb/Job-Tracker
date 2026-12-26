import { getDrawingApprovalIssues, createUnresolvedDrawingAnalysis, type DrawingAnalysis } from "../shared/drawing-workflow";
import { newRead, observe, groupMarks, padGroups, type PackRead, type PageRead } from "../client/src/lib/drawing-trace";
import { recoverMeasuredTakeoff, rateBookSchema, sha, type RateBook } from "./drive-intake-core";
import type { DrawingPdf } from "./drawing-workflow-repository";
import type { Assembly } from "./quantity-engine";

const engine = "pdf-text-quantity-v1";
const evidence = (p: PageRead) => "Source "+p.file+" p."+p.page;
export function rateBook(raw = process.env.SCULPT_ESTIMATE_RATE_BOOK_JSON): RateBook {
  try { return rateBookSchema.parse(JSON.parse(raw || "[]")); } catch { return []; }
}

// A tag can establish a size, never the installed count. Workload examples are
// per detail, not orders. No file name, PDF contents or browser flag authorises pricing.
export function analysePack(pack:PackRead, rates=rateBook()) {
  const analysis = createUnresolvedDrawingAnalysis();
  analysis.extractionEngine = engine;
  analysis.unresolvedItems = [];
  const gaps = new Set(pack.warnings);
  const assemblies:Assembly[] = [];
  for (const p of pack.pages) {
    if (!p.read || p.limited) gaps.add(evidence(p)+" · supply a legible, complete text sheet or verify the original scan.");
  }
  for (const m of groupMarks(pack)) {
    const source = m.list.map(l=>evidence(l.page)+" "+l.width+" × "+l.height+" mm").join(", ");
    const description = m.id+" · "+m.kind+" · "+m.issue;
    analysis.openingsAndSymbols.push({roomName:null,kind:m.kind==="window"?"WINDOW":m.kind==="door"?"DOOR":"OTHER",
      description, quantity:null, dimensions:m.unique?m.width+" × "+m.height+" mm":null,sourceEvidence:source});
    if(m.issue==="Two views agree on size" && m.area!==null){
      analysis.measuredQuantities.push({roomName:null,description:m.id+" projected area per detail only",quantity:m.area,
        unit:"m²",sourceEvidence:source+" · width × height / 1,000,000"});
    }
    gaps.add(description+" · "+source.slice(0,190)+" · verify revision, new/retained scope, schedule count and specification.");
  }
  for(const {first:p,items,same} of padGroups(pack)){
    const source=items.map(x=>evidence(x.page)+" "+x.mm.join(" × ")+" mm").join(", ");
    if(!same||p.mm.some(v=>v<=0)||items.some(x=>x.page.limited||x.page.roles.includes("Existing"))){
      gaps.add(p.id+" · reconcile pad dimensions and scope on "+source.slice(0,350));continue;
    }
    const volume=p.mm.reduce((a,b)=>a*b,1)/1e9;
    analysis.measuredQuantities.push({roomName:null,description:p.id+" gross C30 per detail only",quantity:volume,unit:"m³",
      sourceEvidence:source+" · length × width × depth / 1,000,000,000"});
    gaps.add(p.id+" · "+evidence(p.page)+" · confirm count, intersections, mix, placement and disposal before ordering.");
    // One reference unit for the recipe. Never use the number of occurrences.
    if(assemblies.length<100 && volume===Math.round(volume*1e6)/1e6){
      assemblies.push({kind:"padFoundations",id:p.id,optionLabel:null,count:1,width:p.mm[0]/1000,length:p.mm[1]/1000,
        depth:p.mm[2]/1000,concrete:"C30 concrete",scope:"review",supply:"unknown",basis:"stated",
        evidence:evidence(p.page)+" · "+p.id+" · "+p.mm.join(" × ")+" mm · per detail only, count unknown"});
    }else gaps.add(p.id+" · resource precision or size limit. Check original quantities.");
  }
  const has=(role:string)=>pack.pages.filter(p=>p.roles.includes(role));
  const check=(role:string)=>({status:has(role).length?"partial":"pending",evidence:has(role).map(evidence).join(", ").slice(0,1100)||"No distinct "+role+" reference read."});
  for(const role of ["Existing","Proposed","Structure"])if(!has(role).length)gaps.add(role+" · provide the applicable sheets or document exclusion.");
  gaps.add("Confirm site, current revisions, two scale anchors per measured sheet, room boundaries, demolition and new work.");
  gaps.add("Check each phase, net deductions, stock and cuts, labour and plant bookings, supply responsibility and independent audit.");
  const takeoff=recoverMeasuredTakeoff({assemblies,openItems:Array.from(gaps).slice(0,90),
    drawingChecks:{existing:check("Existing"),proposed:check("Proposed"),structural:check("Structure"),planning:check("Plan")},
    phaseScope:{shell:"Check structure and envelope",closeUp:"Check openings and services",finishes:"Check client selections",handover:"Check access, testing and cleaning"}
  },pack.hashes.length);
  for(const issue of takeoff.quantityPlan?.unresolved??[])gaps.add(issue);
  analysis.unresolvedItems=Array.from(gaps,description=>({description,status:"OPEN" as const,resolution:null}));
  return {analysis,raw:{engine,hashes:pack.hashes,register:pack.pages.map(({file,page,roles,materials,read,limited})=>({file,page,roles,materials,read,limited})),
    workload:takeoff.lines,checks:getDrawingApprovalIssues(analysis),rateCount:rates.length}};
}
let busy=false;
export async function extractUpload(files:DrawingPdf[]){
  if(busy)throw new Error("DRAWING_READER_BUSY");
  busy=true;
  try{
    const pack=newRead();
    const start=Date.now();
    for(const [index,file] of Array.from(files.entries())){
      pack.hashes.push(sha(file.buffer));
      const ref="Source "+(index+1);
      if(pack.pages.length>=240||Date.now()-start>24000){pack.warnings.push(ref+" · review unread file beyond processing limit.");continue;}
      try{
        const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
        const task=getDocument({data:new Uint8Array(file.buffer),enableXfa:false,stopAtErrors:true});
        try{
          const doc=await task.promise;
          let page=1;
          for(;page<=doc.numPages&&page<=128&&pack.pages.length<240&&Date.now()-start<24000;page++){
            try{
              const sheet=await doc.getPage(page);
              const text=await sheet.getTextContent();
              const strings=text.items.flatMap(i=>"str" in i&&i.str.trim()?[i.str.trim()]:[]);
              observe(pack,index+1,file.filename,page,strings.slice(0,12000).join(" "),strings.length>12000);
              sheet.cleanup();
            }catch{pack.warnings.push(ref+" p."+page+" · page unreadable. Check original or provide replacement.");}
          }
          if(page<=doc.numPages)pack.warnings.push(ref+" · inspect unread pages "+page+"–"+doc.numPages+".");
        }finally{await task.destroy();}
      }catch{pack.warnings.push(ref+" · cannot read PDF. Check file integrity, permissions and scan quality.");}
    }
    return analysePack(pack);
  }finally{busy=false;}
}
