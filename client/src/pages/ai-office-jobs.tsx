import { JobEvidencePanel } from "@/components/job-evidence-panel";
import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { drawingTypes, drawingStatuses, phases } from "../../../shared/working-estimate";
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

function SupportingFiles({jobId,count}:{jobId:string;count:number}) {
  const [open,setOpen]=useState(false);
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>Voice notes &amp; client finishes{count>0?` · ${count} awaiting review`:""}</summary>{open&&<JobEvidencePanel jobId={jobId}/>}</details>;
}

export default function AiOfficeJobs() {
  const jobs = useQuery({
    queryKey: ["/api/drawing-intakes", "office-overview"],
    queryFn: ({ signal }) => loadJobs(signal),
    retry: false,
    refetchOnMount: "always",
  });
  if (jobs.isPending) return <p className="jt-office-note" role="status">Loading drawing jobs…</p>;
  if (jobs.isError) return <div className="jt-office-note" role="alert">
    <p>{jobs.error.message}</p><button className="jt-quiet" onClick={() => jobs.refetch()}>Try again</button>
  </div>;

  const rows = jobs.data.map(row => ({ row, view: officeJobStatus(row) }));
  const decisions = rows.filter(({ view }) => view.action);
  return <>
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
        const estimate = view.estimate;
        return <article className="jt-job-card" key={row.id}>
          <header><div><h3>{row.client_name?.trim() || "Client name not confirmed"}</h3>
            <p>{row.job_title}{row.location && ` · ${row.location}`}</p></div>
            <span className="jt-pill">{view.status}</span>
          </header>
          <dl className="jt-job-money">
            <div><dt>Build cost</dt><dd>{moneyOrMissing(view.buildCost)}</dd></div>
            <div><dt>Markup</dt><dd>{estimate ? formatPence(estimate.markup) : "Not recorded"}</dd></div>
            <div><dt>{estimate ? "Estimated total" : "Client total"}</dt><dd>{estimate ? formatPence(estimate.totalWithIllustrativeVat ?? estimate.exVat) : "Not recorded"}</dd>
              {estimate && <small>{estimate.totalWithIllustrativeVat === null ? "Ex VAT" : "Incl. illustrative VAT"}</small>}
            </div>
          </dl>
          <details><summary>Drawing checks · {row.file_count} PDFs uploaded</summary>
            <ul className="jt-drawing-checks">{drawingKeys.map(kind => {
              const check = estimate?.drawingChecks[kind];
              return <li key={kind}><strong>{drawingTypes[kind]}</strong><span>{check ? drawingStatuses[check.status] : "Check not recorded"}</span>
                {check && <p>{check.evidence}</p>}</li>;
            })}</ul>
          </details>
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
              {row.working_estimate_report_available === true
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
