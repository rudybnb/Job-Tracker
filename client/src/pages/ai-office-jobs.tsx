import { useQuery } from "@tanstack/react-query";
import { officeJobStatus, pounds, type OfficeIntake } from "../../../shared/ai-office-summary";

async function loadJobs(signal: AbortSignal): Promise<OfficeIntake[]> {
  const response = await fetch("/api/drawing-intakes", {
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

const drawingChecks = ["Planning", "Existing plans", "Proposed plans", "Structural"] as const;
const moneyOrMissing = (amount: number | null) => amount === null ? "Not recorded" : pounds.format(amount);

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
      {rows.map(({ row, view }) => <article className="jt-job-card" key={row.id}>
        <header><div><h3>{row.client_name?.trim() || "Client name not confirmed"}</h3>
          <p>{row.job_title}{row.location && ` · ${row.location}`}</p></div>
          <span className="jt-pill">{view.status}</span>
        </header>
        <dl className="jt-job-money">
          <div><dt>Build cost</dt><dd>{moneyOrMissing(view.buildCost)}</dd></div>
          <div><dt>Markup</dt><dd>Not recorded</dd></div>
          <div><dt>Client total</dt><dd>Not recorded</dd></div>
        </dl>
        <details><summary>Drawing checks · {row.file_count} PDFs uploaded</summary>
          <ul className="jt-drawing-checks">{drawingChecks.map(kind => <li key={kind}>{kind}<span>Check not recorded</span></li>)}</ul>
          <p>Uploaded files are not proof that each drawing type has been checked.</p>
        </details>
        <details><summary>Phases &amp; workings</summary>
          <p>No phase estimate is linked to this job here.</p>
          <p><a href={view.reviewLink}>Open saved drawing review</a></p>
        </details>
      </article>)}
    </section>
  </>;
}
