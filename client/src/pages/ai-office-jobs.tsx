import { JobEvidencePanel } from "@/components/job-evidence-panel";
import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { drawingTypes, drawingStatuses, phases, workingEstimateSchema } from "../../../shared/working-estimate";
import { officeJobStatus, pounds, type OfficeIntake } from "../../../shared/ai-office-summary";

async function loadJobs(signal: AbortSignal): Promise<OfficeIntake[]> {
  const response = await fetch("/api/drawing-intakes/office", {
    credentials: "same-origin", cache: "no-store", signal,
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error("Sign in as a JobTracker administrator to see drawing jobs.");
  }
  if (!response.ok) throw new Error("Could not load drawing jobs.");
  const value = await response.json();
  if (!Array.isArray(value)) throw new Error("Could not load drawing jobs.");
  return value;
}

const drawingKeys = Object.keys(drawingTypes) as Array<keyof typeof drawingTypes>;
const phaseKeys = Object.keys(phases) as Array<keyof typeof phases>;
const formatPence = (pence: number) => pounds.format(pence / 100);
const moneyOrMissing = (amount: number | null) => amount === null ? "Not recorded" : pounds.format(amount);

function AttachPrivateReport({ id, revision, onAttached }: { id: string; revision: string; onAttached: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function attach(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/drawing-intakes/${encodeURIComponent(id)}/working-estimate/${encodeURIComponent(revision)}/report`, {
        method: "POST", credentials: "same-origin", body: form,
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || "Could not attach this report.");
      }
      setMessage("Private PDF attached.");
      onAttached();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not attach this report.");
    } finally { setBusy(false); }
  }
  return <form onSubmit={attach} className="jt-office-note">
    <label>Attach the PDF for this estimate <input type="file" name="reportFile" accept="application/pdf,.pdf" required disabled={busy}/></label>
    <button type="submit" className="jt-quiet" disabled={busy}>{busy ? "Attaching…" : "Attach private PDF"}</button>
    {message && <p role="status">{message}</p>}
  </form>;
}

type RemovableReview={id:string;job_id:string;job_title:string;removal_available?:boolean;sheet_removal_available?:boolean;files?:{position:number;original_filename:string;source_hash:string}[]};
function ManageDrawings({row,onChange}:{row:OfficeIntake;onChange:()=>void}){
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState("");
  const review=useQuery({queryKey:["office-drawing-removal",row.id],enabled:open,retry:false,queryFn:async({signal})=>{
    const r=await fetch("/api/drawing-intakes/"+encodeURIComponent(row.id),{signal,credentials:"same-origin",cache:"no-store"});
    if(!r.ok)throw Error("Could not load drawing removal controls.");
    return r.json() as Promise<RemovableReview>;
  }});
  async function remove(file?:NonNullable<RemovableReview["files"]>[number]){
    const saved=review.data;if(!saved||busy)return;
    const label=file?file.original_filename:saved.job_title;
    if(!window.confirm(file?`Remove drawing "${label}" from this unused draft? A private recovery copy is retained.`:`Remove the unused job "${label}" and its uploaded files? A private recovery copy is retained. Other jobs are unchanged.`))return;
    setBusy(true);setMessage("");
    try{
      const r=await fetch("/api/drawing-intakes/"+encodeURIComponent(saved.id)+(file?"/file/"+file.position:""),{method:"DELETE",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(file?{jobId:saved.job_id,sourceHash:file.source_hash}:{jobId:saved.job_id})});
      const body=await r.json().catch(()=>({}));
      if(!r.ok)throw Error(body.error||"Removal blocked. Other records were not changed.");
      setMessage(file?"Drawing removed. Recovery copy retained.":"Unused draft removed. Recovery copy retained.");
      if(file)await review.refetch();
      onChange();
    }catch(e){setMessage(e instanceof Error?e.message:"Removal failed.");}finally{setBusy(false);}
  }
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>Manage uploaded files / remove draft</summary>
    {review.isLoading&&<p>Checking removal safety…</p>}
    {review.isError&&<p role="alert">{review.error.message}</p>}
    {review.data&&<><ul>{review.data.files?.map(file=><li key={file.position}><span>{file.original_filename}</span>{" "}
      {review.data?.removal_available&&review.data.sheet_removal_available&&(review.data.files?.length??0)>1&&<button type="button" className="jt-quiet" disabled={busy} onClick={()=>void remove(file)}>Remove drawing</button>}</li>)}</ul>
      {review.data.removal_available?<button type="button" className="jt-quiet" disabled={busy} onClick={()=>void remove()}>Remove unused draft</button>:<p>This job has protected review, estimate or work history. It cannot be removed as an unused draft.</p>}
    </>}
    {message&&<p role="status">{message}</p>}
  </details>;
}
function SupportingFiles({jobId,count}:{jobId:string;count:number}) {
  const [open,setOpen]=useState(false);
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>Voice notes &amp; client finishes{count>0?` · ${count} awaiting review`:""}</summary>{open&&<JobEvidencePanel jobId={jobId}/>}</details>;
}

type AutoLine={description:string;phase:keyof typeof phases;category:string;unit:string;quantity:number;calculation:string;evidence:string;unitPence:number|null;totalPence:number|null;rateSource:string|null;scope?:string;optionLabel?:string|null;supply?:string;pricingStatus?:string;measurementBasis?:string;quantityReviewRequired?:boolean};
type AutoTask={intake_ref:string;stage:string;detail:string;result:null|{takeoff:{drawingChecks:Record<string,{status:keyof typeof drawingStatuses;evidence:string}>;quantityPlan?:{schemaVersion:number}};rows:AutoLine[];partialSubtotal:number;unpriced:number;openItems:string[];estimate:unknown;phaseSubtotals?:Record<string,number>;optionSubtotals?:Record<string,number>}};
type AutoStatus={enabled:boolean;drive:boolean;estimating:boolean;rateCount:number;configurationError:boolean;folders:{folder_label:string;stage:string;detail:string;linked_intake:string|null}[];tasks:AutoTask[]};
async function loadAuto(signal:AbortSignal):Promise<AutoStatus>{
  const r=await fetch('/api/ai-office/intake-status',{signal,credentials:'same-origin',cache:'no-store'});
  if(!r.ok)throw new Error('Automatic intake status unavailable.');
  return r.json();
}
function AutoWork({task}:{task:AutoTask}){
  return <details><summary>Automatic estimating · {task.stage}</summary><p>{task.detail}</p>
    {task.result&&<><p>Draft take-off only. Verify quantities and rates before issuing or buying.</p>{task.result.takeoff.quantityPlan&&<p>Calculated measurements: labour and plant entries are work quantities, not booked crew or hire days. Review provisional geometry and productivity before pricing.</p>}
    <p>{task.result.unpriced} unpriced or unresolved items. Matched base resource subtotal: {formatPence(task.result.partialSubtotal)} (not the job total; before contingency, markup or VAT).</p>
    {!!Object.keys(task.result.optionSubtotals??{}).length&&<><h4>Matched option resources (excluded from base)</h4>{Object.entries(task.result.optionSubtotals??{}).map(([name,sum])=><p key={name}>{name}: {formatPence(sum)}</p>)}</>}
    <div style={{overflowX:'auto'}}><table aria-label="Automatic resource list"><thead><tr><th>Material / resource name</th><th>Unit price</th><th>Total needed</th><th>Total price</th></tr></thead>
    <tbody>{task.result.rows.map((r,i)=><tr key={i}><td><details><summary>{r.description} · {phases[r.phase]}{r.scope==='option'?' · Option: '+r.optionLabel:r.scope==='review'?' · Review':''}</summary><p>{r.category}{r.measurementBasis?' · '+r.measurementBasis:''}: {r.calculation}</p><p>{r.pricingStatus??'Awaiting review'}</p><p>{r.evidence}</p><p>{r.rateSource??'Current matching rate not available'}</p></details></td><td>{r.supply==='client'&&r.category==='MATERIAL'?'Client supplies':r.unitPence===null?'Not priced':formatPence(r.unitPence)}</td><td>{r.quantity} {r.unit}</td><td>{r.supply==='client'&&r.category==='MATERIAL'?'Excluded':r.totalPence===null?'Not priced':formatPence(r.totalPence)}</td></tr>)}</tbody></table></div>
    {!!task.result.openItems.length&&<><h4>Open items</h4><ul>{task.result.openItems.map((x,i)=><li key={i}>{x}</li>)}</ul></>}
    </>}
  </details>;
}
export default function AiOfficeJobs() {
  const auto=useQuery({queryKey:['office-auto-intake'],queryFn:({signal})=>loadAuto(signal),retry:false,refetchInterval:5000});

  const jobs = useQuery({
    queryKey: ["/api/drawing-intakes", "office-overview"],
    queryFn: ({ signal }) => loadJobs(signal),
    retry: false,
    refetchOnMount: "always",
    refetchInterval: 5000,
  });
  if (jobs.isPending) return <p className="jt-office-note" role="status">Loading drawing jobs…</p>;
  if (jobs.isError) return <div className="jt-office-note" role="alert">
    <p>{jobs.error.message}</p><button className="jt-quiet" onClick={() => jobs.refetch()}>Try again</button>
  </div>;

  const rows = jobs.data.map(row => ({ row, view: officeJobStatus(row) }));
  const autoTasks=new Map((auto.data?.tasks??[]).map(t=>[t.intake_ref,t]));
  const decisions = rows.filter(({ view }) => view.action);
  return <>
    {auto.data&&<section className="jt-office-section"><details><summary>Automatic intake · {auto.data.enabled&&auto.data.drive?"Drive connected":"Drive awaiting connection"} · {auto.data.enabled&&auto.data.estimating?"Estimator configured":"Estimator awaiting connection"}</summary>
      <p>{auto.data.configurationError?"Connection configuration needs review.":auto.data.enabled?"Background service; no manual upload required for supported files.":"Background service is disabled until securely configured."}</p>
      <p>{auto.data.rateCount} approved rate rows configured. Missing rates remain unpriced.</p>
      {auto.data.folders.map((f,i)=><p key={i}>{f.folder_label}: {f.stage} · {f.detail}</p>)}</details></section>}
    <section className="jt-office-section" aria-labelledby="office-decisions">
      <h2 id="office-decisions">Needs your decision</h2>
      {decisions.length ? <ul>{decisions.map(({ row, view }) => (
        <li key={row.id}><a href={view.reviewLink}>{row.job_title}</a><span>{view.action}</span></li>
      ))}</ul> : <p className="jt-office-note">No drawing reviews waiting.</p>}
    </section>
    <section className="jt-office-section" aria-labelledby="office-jobs">
      <h2 id="office-jobs">Drawing jobs</h2>
      {!rows.length && <p className="jt-office-note">No drawing jobs yet. <a href="/upload">Upload a drawing pack</a>.</p>}
      {rows.map(({ row, view }) => {
        const task=autoTasks.get(row.id);
        const draft=workingEstimateSchema.safeParse(task?.result?.estimate);
        const automated=!view.estimate&&!row.estimate_needs_recheck&&row.status==="REVIEW_REQUIRED"&&draft.success;
        const estimate=view.estimate??(automated&&draft.success?draft.data:null);
        return <article className="jt-job-card" key={row.id}>
          <header><div><h3>{row.client_name?.trim() || "Client name not confirmed"}</h3>
            <p>{row.job_title}{row.location && ` · ${row.location}`}</p></div>
            <span className="jt-pill">{automated?"Automatic working estimate · review required":task?.stage==="Working"?"Estimating in progress":view.status}</span>
          </header>
          <dl className="jt-job-money">
            <div><dt>Build cost</dt><dd>{moneyOrMissing(automated&&estimate?estimate.buildCost/100:view.buildCost)}</dd></div>
            <div><dt>Markup</dt><dd>{estimate ? formatPence(estimate.markup) : "Not recorded"}</dd></div>
            <div><dt>{estimate ? "Estimated total" : "Client total"}</dt><dd>{estimate ? formatPence(estimate.totalWithIllustrativeVat ?? estimate.exVat) : "Not recorded"}</dd>
              {estimate && <small>{estimate.totalWithIllustrativeVat === null ? "Ex VAT" : "Incl. illustrative VAT"}</small>}
            </div>
          </dl>
          <details><summary>Drawing checks · {row.file_count} PDFs uploaded</summary>
            <ul className="jt-drawing-checks">{drawingKeys.map(kind => {
              const check = estimate?.drawingChecks[kind]??task?.result?.takeoff.drawingChecks[kind];
              return <li key={kind}><strong>{drawingTypes[kind]}</strong><span>{check ? drawingStatuses[check.status] : "Check not recorded"}</span>
                {check && <p>{check.evidence}</p>}</li>;
            })}</ul>
          </details>
          {task&&<AutoWork task={task}/>}
          <ManageDrawings row={row} onChange={()=>{void jobs.refetch();void auto.refetch();}}/>
          {row.job_id && <SupportingFiles jobId={row.job_id} count={row.supporting_evidence_count??0}/>}
          <details><summary>Phases &amp; workings</summary>
            {estimate ? <>
              <dl className="jt-office-phases" aria-label="Phase prices excluding VAT">
                {phaseKeys.map(phase => <div key={phase}><dt>{phases[phase]}</dt><dd>{formatPence(estimate.phases[phase])}</dd></div>)}
                <div><dt>Base total ex VAT</dt><dd>{formatPence(estimate.exVat)}</dd></div>
                {estimate.illustrativeVat !== null && <div><dt>Illustrative VAT</dt><dd>{formatPence(estimate.illustrativeVat)}</dd></div>}
              </dl>
              {!!estimate.options.length && <><h4>Options (not in base total)</h4><dl className="jt-office-phases">
                {estimate.options.map((option, i) => <div key={i}><dt>{option.label}</dt><dd>{formatPence(option.total)} {option.includesIllustrativeVat ? "incl. illustrative VAT" : "ex VAT"}</dd></div>)}
              </dl></>}
              {automated?<p>Full line-by-line calculation is under Automatic estimating above.</p>:row.working_estimate_report_available === true
                ? <p><a href={`/api/drawing-intakes/${encodeURIComponent(row.id)}/working-estimate/${encodeURIComponent(estimate.revision)}/report`} download>Download the private estimate and buying schedule (PDF)</a></p>
                : <><p>{estimate.sourceTitle} · PDF not attached in JobTracker yet.</p><AttachPrivateReport key={estimate.revision} id={row.id} revision={estimate.revision} onAttached={() => { void jobs.refetch(); }}/></>}
            </> : <p>No phase estimate is linked to the current drawing pack.</p>}
            <p><a href={view.reviewLink}>Open saved drawing review</a></p>
          </details>
        </article>;
      })}
    </section>
  </>;
}
