import {useState,useEffect} from "react";
import {readDrawingDetails} from "@/lib/read-drawing-details";
import {breakdown, groupMarks, padGroups, type PackRead,type PageRead,type SavedLine} from "@/lib/drawing-trace";
import {MAX_DRAWING_PACK_BYTES,MAX_PDF_BYTES,MAX_DRAWING_PDFS} from "@shared/drawing-pack-limits";

type Sheet={original_filename:string;position:number;source_hash:string}
type Saved={id:string;original_filename:string;source_hash:string;files?:Sheet[]}
type Task={intake_ref:string;stage:string;detail:string;result?:{rows:SavedLine[];openItems:string[];partialSubtotal:number}}
type Result={trace:PackRead;files:File[];task?:Task;rateCount?:number}
const gbp=(v:number)=>v.toLocaleString("en-GB",{style:"currency",currency:"GBP"})
const stage="border-t border-slate-700 py-3"
const heading="font-semibold text-amber-300 cursor-pointer"
const label=(p:PageRead)=>"PDF "+p.file+" · p"+p.page
function Original({file,page}:{file:File;page:number}){
  const [url,set]=useState("")
  useEffect(()=>{const u=URL.createObjectURL(file);set(u);return ()=>URL.revokeObjectURL(u)},[file])
  return url?<a className="text-sky-300 underline" href={url+"#page="+page} rel="noopener noreferrer" target="_blank">Open original</a>:null
}
function Pricing({data}:{data:Result}){
  const task=data.task
  const rows=task?.result?.rows??[]
  const groups=breakdown(rows)
  const matches=groups.flatMap(c=>c.items)
  const sum=groups.reduce((n,c)=>n+(c.pence??0),0)
  const reconciled=sum===task?.result?.partialSubtotal
  return <div className={stage}>
    <h4 className={heading}>4 · Pricing checks</h4>
    <p>{task?task.stage+" · "+task.detail:data.rateCount===undefined?"No current saved estimate linked to this preview.":"No current estimate for this job."}
      {data.rateCount!==undefined&&" "+data.rateCount+" office rates configured."}</p>
    <div className="my-2 grid gap-2 sm:grid-cols-3">
      {groups.map((g,i)=><div className="rounded bg-slate-800 p-3" key={g.category}><span className="text-xs uppercase tracking-widest text-slate-400">{["Materials","Labour","Plant"][i]}</span>
        <div className="text-base font-semibold">{reconciled&&g.pence!==null?gbp(g.pence/100):"Held"}</div>
        <p className="text-xs">{g.pence===null?["Stock and supply checks","Crew or task quantities","Equipment and hire period"][i]:reconciled?g.items.length+" matched base lines":"Check saved subtotal"}</p></div>)}
    </div>
    {matches.length>0&&reconciled&&<p>Matched base lines only · {gbp(sum/100)}</p>}
    {rows.length>0&&<details><summary className={heading}>Inspect {rows.length} saved resource lines</summary>
      {rows.map((r,i)=><div className={stage} key={i}><b>{r.description} · {r.category} · {r.scope??"Review"}</b><p>{r.calculation}</p>
        <p>{r.quantity} {r.unit} {reconciled&&matches.includes(r)?" × "+gbp(r.unitPence!/100)+" = "+gbp(r.totalPence!/100):" · excluded from subtotal"} · {r.rateSource||r.pricingStatus||"Rate missing"}</p></div>)}</details>}
    {task?.result?.openItems?.map((s,i)=><p key={i}>{s}</p>)}
    <p className="mt-3 rounded border border-amber-500/40 p-3 text-amber-200">Whole-job price withheld. Check scope, quantities, stock, labour, hire and rates. This review cannot approve or send a quote.</p>
  </div>
}
export function ReadingPanel({data}:{data:Result}){
  const {trace,files}=data
  const marks=groupMarks(trace)
  const readable=trace.pages.filter(p=>p.read)
  const terms=new Set(readable.flatMap(p=>p.materials))
  const roles=new Set(readable.flatMap(p=>p.roles))
  const [query,setQuery]=useState("")
  const visible=trace.pages.filter(p=>[label(p),p.name,...p.roles,...p.materials,...p.notes].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
  return <section className="min-w-0 break-words rounded-lg border border-slate-600 bg-slate-950 p-4 text-sm leading-6 text-slate-200 sm:col-span-2" aria-label="Drawing to pricing">
    <h3 className="text-lg font-semibold text-white">Drawing to pricing</h3>
    <p className="mb-3 text-slate-400">Read-only review · Local PDF text · No paid AI run</p>
    <h4 className={heading}>1 · Read the pack</h4>
    <p>{files.length} PDF(s) · {trace.pages.length} pages inspected · {readable.length} with text</p>
    {trace.warnings.map((v,i)=><p className="text-amber-200" key={i}>{v}</p>)}
    {readable.length<trace.pages.length&&<p className="text-amber-200">Pages without readable text need OCR or the original searchable PDF. Image geometry has not been measured.</p>}
    <div className="my-2 flex flex-wrap gap-2">{["Existing","Proposed","Removal","Structure"].map(r=><span key={r} className="rounded bg-slate-800 px-2 py-1">{r} · {roles.has(r)?"mentioned":"check"}</span>)}</div>
    <details className={stage}><summary className={heading}>2 · Inspect sheets, specifications and dimensions ({terms.size} material and detail terms)</summary>
      <p>Mentions can include legends and retained work. Check each source and revision. Up to 24 excerpts per page.</p>
      <input aria-label="Search drawing evidence" className="my-2 w-full rounded bg-slate-800 p-2" placeholder="Search sheets or notes, e.g. C30, roof or first floor" value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")e.preventDefault()}}/>
      <div className="max-h-96 overflow-y-auto">{visible.length===0&&"No matching sheet excerpts."}
      {visible.map(p=><details className={stage} key={label(p)}><summary className="cursor-pointer">{label(p)} · {p.name} · {p.read?p.roles.join(" / ")||"Other text":"No text"}{p.limited?" · limited":""}</summary>
        <Original file={files[p.file-1]} page={p.page}/>
        <p className="text-emerald-200">{p.materials.join(" · ")}</p>{p.notes.map((s,i)=><p className="border-l border-slate-500 pl-2 my-2" key={i}>{s}</p>)}</details>)}</div>
    </details>
    <div className={stage}>
      <h4 className={heading}>3 · Check measurements</h4>
      <p>Written sizes only. No wall runs, structural connections, unlabelled symbols or buying quantities inferred by this reader.</p>
      {marks.length+trace.pads.length===0&&<p className="text-amber-200">No supported tagged opening, roof lantern or dimensioned C30 pad found. Check the sheet excerpts above.</p>}
      <div className="max-h-72 overflow-y-auto">
      {marks.map(r=><div key={r.id} className="mt-2 rounded bg-slate-800 p-2"><b>{r.id} · {r.kind}</b> · {r.issue}
        {r.list.map((m,i)=><p key={i}>{label(m.page)} · {m.width} × {m.height} mm</p>)}
        {r.area!==null&&<p>One projected area · {r.area} m²</p>}</div>)}
      {padGroups(trace).map(({first:p,items,same})=><div className="mt-2 rounded bg-slate-800 p-2" key={p.id}>
        <b>{p.id} · C30 · {same?"Check count and overlaps":"Conflicting dimensions. Calculation held."}</b>
        {items.map((m,i)=><p key={i}>{label(m.page)} · {m.mm.join(" × ")} mm</p>)}
        {same&&<p>{p.mm.reduce((n,x)=>n*x,1)/1e9} m³ gross per pad. Repeated references do not establish a count.</p>}
      </div>)}</div>
    </div>
    <Pricing data={data}/>
  </section>
}
function Replay({data}:{data:Result}){
  const [status,setStatus]=useState("")
  const [running,setRunning]=useState(false)
  async function replay(){
    setRunning(true)
    setStatus("Reading original PDFs on JobTracker…")
    try{
      const form=new FormData()
      data.files.forEach(f=>form.append("drawingFile",f,f.name))
      const response=await fetch("/api/drawing-intakes/replay",{method:"POST",body:form})
      if(response.status===401)window.dispatchEvent(new Event("upload-session-expired"))
      if(!response.ok)throw Error()
      const {raw,analysis,pricing,saved}=await response.json()
      if(saved!==false||JSON.stringify(raw.hashes)!==JSON.stringify(data.trace.hashes))throw Error()
      setStatus(raw.hashes.length+" PDFs matched · "+raw.register.length+" pages inspected · "+analysis.openingsAndSymbols.length+
        " opening references · "+analysis.measuredQuantities.length+" measurements · "+analysis.unresolvedItems.length+
        " open checks · "+(pricing.totals?"Review required":"Pricing held")+" · No changes saved")
    }catch{setStatus("Replay could not be verified. Check file access and try again.")}
    finally{setRunning(false)}
  }
  return <div className="my-3 rounded border border-slate-600 p-3">
    <button className="text-sm text-sky-300 underline" type="button" onClick={replay} disabled={running}>Test upload again without saving</button>
    <p role="status" className="mt-1 text-sm text-slate-200">{status||"Check these PDFs against the server reader and pricing rules. No paid AI calls."}</p>
  </div>
}
export function SavedReading({review}:{review:Saved}){
  const [message,setMessage]=useState("Loading saved PDFs…")
  const [result,setResult]=useState<Result>()
  const [reload,retry]=useState(0)
  const id=review.id
  const list=JSON.stringify(review.files?.length?review.files:[{position:1,source_hash:review.source_hash,original_filename:review.original_filename}])
  useEffect(()=>{
    const controller=new AbortController()
    const signal=controller.signal
    setResult(undefined)
    const run=async()=>{
      const files:File[]=[]
      const sources:Sheet[]=JSON.parse(list)
      if(sources.length>MAX_DRAWING_PDFS)throw Error()
      let n=0
      for(const s of sources){
        setMessage("Opening saved PDF "+(files.length+1)+" of "+sources.length)
        const response=await fetch("/api/drawing-intakes/"+encodeURIComponent(id)+"/file/"+s.position,{signal,cache:"no-store"})
        if(!response.ok||!response.headers.get("content-type")?.includes("application/pdf"))throw Error()
        const blob=await response.blob()
        n+=blob.size
        if(blob.size>MAX_PDF_BYTES||n>MAX_DRAWING_PACK_BYTES)throw Error()
        files.push(new File([blob],s.original_filename,{type:"application/pdf"}))
      }
      const {trace}=await readDrawingDetails(files,signal,setMessage)
      if(signal.aborted)return
      if(sources.some((s,i)=>s.source_hash!==trace.hashes[i]))throw Error()
      const data:Result={files,trace}
      try{
        const status=await fetch("/api/ai-office/intake-status",{signal,cache:"no-store"})
        if(status.ok){
          const office=await status.json()
          data.task=office.tasks?.find((t:Task)=>t.intake_ref===id)
          data.rateCount=office.rateCount
        }else trace.warnings.push("Office pricing status unavailable.")
      }catch{trace.warnings.push("Office pricing status unavailable.")}
      if(!signal.aborted)setResult(data)
    }
    run().catch(()=>{if(!signal.aborted)setMessage("Could not verify this saved pack. Reload the review or check file access.")})
    return ()=>controller.abort()
  },[id,list,reload])
  return <div>{result?<><Replay data={result}/><ReadingPanel data={result}/></>:<p role="status" className="text-slate-300">{message}</p>}
    <button type="button" className="text-sm text-sky-300 underline" onClick={()=>retry(n=>n+1)}>Refresh drawing and pricing checks</button></div>
}
