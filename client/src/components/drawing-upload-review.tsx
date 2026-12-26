import {ReadingPanel,SavedReading} from "./drawing-trace-panel";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileSearch, Upload, ExternalLink, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { readDrawingDetails } from "@/lib/read-drawing-details";
import type { DetailField } from "@shared/drawing-title-block";
import { MAX_DRAWING_PDFS, MAX_DRAWING_PACK_BYTES, MAX_PDF_BYTES } from "@shared/drawing-pack-limits";

const DETAIL_LABELS: Record<DetailField, string> = {
  projectTitle: "Project title", location: "Site address", clientName: "Client name",
};
const DETAIL_KEYS: DetailField[] = ["projectTitle", "location", "clientName"];

type IntakeSummary = {
  id: string;
  job_id: string;
  job_title: string;
  original_filename: string;
  status: string;
  latest_quote_version: number;
  file_count?: number;
};

type DrawingReview = IntakeSummary & {
  analysis: any;
  extraction?: {register:unknown[];workload:Array<{category:string;quantity:number;unit:string;description:string;calculation:string;evidence:string}>};
  pricing?: {reason:string;digest:string;totals:{MATERIAL:number;LABOUR:number;PLANT:number;grandTotal:number}|null};
  source_hash: string;
  removal_available?: boolean;
  sheet_removal_available?: boolean;
  files?: Array<{ position: number; original_filename: string; file_size: number; source_hash: string }>;
  quoteVersions: Array<{ id: string; version_number: number; status: string; totals: Record<string, number> }>;
};

async function responseJson(response: Response) {
  if(response.status===401) window.dispatchEvent(new Event("upload-session-expired"));
  const body = await response.json();
  if (!response.ok) throw new Error(body.details?.join?.(" ") || body.error || "Request failed");
  return body;
}

function ReviewSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-600 bg-slate-900/40 p-4">
      <h4 className="mb-3 font-semibold text-amber-300">{title}</h4>
      {children}
    </section>
  );
}

function Empty() {
  return <p className="text-sm text-slate-500">Nothing supported by the drawing has been recorded.</p>;
}

export default function DrawingUploadReview() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const formRef = useRef<HTMLFormElement | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const openedFromLink = useRef(false);
  const pendingRead = useRef<AbortController | null>(null);
  const applied = useRef<Partial<Record<DetailField, string>>>({});
  const [progress,setProgress]=useState("");
  const [reading, setReading] = useState(false);
  const [suggestions, setSuggestions] = useState<Awaited<ReturnType<typeof readDrawingDetails>> | null>(null);
  const [readMessage, setReadMessage] = useState("");
  useEffect(() => () => pendingRead.current?.abort(), []);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [fileError, setFileError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reviewJson, setReviewJson] = useState("");
  const [acceptedBy, setAcceptedBy] = useState("");
  const [acceptanceReference, setAcceptanceReference] = useState("");
  const { data: intakes = [] } = useQuery<IntakeSummary[]>({ queryKey: ["/api/drawing-intakes"] });
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("drawing");
    if (requested && intakes.some((intake) => intake.id === requested)) {
      setSelectedId((selected) => selected ?? requested);
    }
  }, [intakes]);

  const { data: review, error: reviewError } = useQuery<DrawingReview>({
    queryKey: ["/api/drawing-intakes", selectedId],
    enabled: !!selectedId,
    queryFn: async () => responseJson(await fetch(`/api/drawing-intakes/${selectedId}`)),
  });

  useEffect(() => {
    if (!review) return;
    setReviewJson(JSON.stringify(review.analysis, null, 2));
    if (!openedFromLink.current && new URLSearchParams(window.location.search).get("drawing") === review.id) {
      openedFromLink.current = true;
      reviewHeading.current?.focus();
    }
  }, [review]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["/api/drawing-intakes"] });
    if (selectedId) await queryClient.invalidateQueries({ queryKey: ["/api/drawing-intakes", selectedId] });
  };

  const uploadMutation = useMutation({
    mutationFn: async (form: FormData) => responseJson(await fetch("/api/drawing-intakes", { method: "POST", body: form })),
    onSuccess: async (body: any) => {
      setSelectedId(body.id);
      setSelectedFiles([]); setSuggestions(null); setReadMessage(""); setFileError(""); setReading(false);
      pendingRead.current?.abort(); applied.current={}; formRef.current?.reset();
      await refresh();
      void queryClient.invalidateQueries({queryKey:["job-evidence-jobs"]});
      toast({ title: body.reused ? "Existing draft opened" : "Draft drawing job created",
        description: `${body.file_count ?? 1} PDF(s) retained. Open the review to see the evidence and pricing checks.` });
    },
    onError: (error: Error) => toast({ title: "PDF upload failed", description: error.message, variant: "destructive" }),
  });

  const actionMutation = useMutation({
    mutationFn: async ({ path, method = "POST", body }: { path: string; method?: string; body?: unknown }) => responseJson(await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })),
    onSuccess: async () => {
      await refresh();
      toast({ title: "Drawing workflow updated" });
    },
    onError: (error: Error) => toast({ title: "Action blocked", description: error.message, variant: "destructive" }),
  });

  const removeMutation=useMutation({
    mutationFn:async({path,body}:{path:string;body:{jobId:string;sourceHash?:string}})=>responseJson(await fetch(path,{
      method:"DELETE",headers:{"Content-Type":"application/json"},credentials:"same-origin",body:JSON.stringify(body),
    })),
    onSuccess:async(_result,variables)=>{
      if(!variables.body.sourceHash){
        setSelectedId(null); setReviewJson("");
        const url=new URL(window.location.href);url.searchParams.delete("drawing");window.history.replaceState(null,"",url);
      }
      await queryClient.invalidateQueries({queryKey:["/api/drawing-intakes"]});
      await queryClient.invalidateQueries({queryKey:["job-evidence-jobs"]});
      await queryClient.invalidateQueries({queryKey:["/api/jobs"]});
      toast({title:variables.body.sourceHash?"Drawing removed":"Unused draft removed",description:"Recovery copy retained privately. Other jobs were not changed."});
    },
    onError:(error:Error)=>toast({title:"Removal blocked",description:error.message,variant:"destructive"}),
  });
  const removeDraft=()=>{
    if(!review||!window.confirm(`Remove the unused draft "${review.job_title}" and its uploaded drawing/voice/specification files? A private recovery copy will be retained. Other jobs stay unchanged.`))return;
    removeMutation.mutate({path:`/api/drawing-intakes/${review.id}`,body:{jobId:review.job_id}});
  };
  const removeSavedSheet=(file:{position:number;original_filename:string;source_hash:string})=>{
    if(!review||!window.confirm(`Remove "${file.original_filename}" from this draft drawing pack? Other files stay with the job.`))return;
    removeMutation.mutate({path:`/api/drawing-intakes/${review.id}/file/${file.position}`,body:{jobId:review.job_id,sourceHash:file.source_hash}});
  };

  const saveReview = () => {
    try {
      actionMutation.mutate({ path: `/api/drawing-intakes/${selectedId}/review`, method: "PUT", body: JSON.parse(reviewJson) });
    } catch {
      toast({ title: "Invalid JSON", description: "Correct the review JSON before saving.", variant: "destructive" });
    }
  };

  function fieldInput(field: DetailField) {
    return formRef.current?.elements.namedItem(field) as HTMLInputElement | null;
  }

  function chooseFiles(files: File[]) {
    pendingRead.current?.abort();
    setReading(false);
    setSuggestions(null);
    setReadMessage("");
    // Don't carry an old pack's suggestions to a new pack or erase user's edits.
    for (const field of DETAIL_KEYS) {
      const input = fieldInput(field);
      if (input && input.value === applied.current[field]) input.value = "";
    }
    applied.current = {};
    setSelectedFiles(files);
    const wrongType = files.find((file) => !file.name.toLowerCase().endsWith(".pdf"));
    const oversized = files.find((file) => file.size > MAX_PDF_BYTES);
    const error = wrongType ? `"${wrongType.name}" is not a PDF.`
      : oversized ? `"${oversized.name}" exceeds 15 MB.`
      : files.length > MAX_DRAWING_PDFS ? `Choose at most ${MAX_DRAWING_PDFS} PDFs.`
      : files.reduce((sum, file) => sum + file.size, 0) > MAX_DRAWING_PACK_BYTES
        ? "Together the PDFs exceed 50 MB. Select a smaller pack." : "";
    setFileError(error);
    if (error || !files.length) return;
    const controller = new AbortController();
    pendingRead.current = controller;
    setProgress("Preparing local review…");
    setReading(true);
    void readDrawingDetails(files, controller.signal, s=>{if(!controller.signal.aborted)setProgress(s)}).then(result => {
      if (!controller.signal.aborted) setSuggestions(result);
    }).catch(() => {
      if (!controller.signal.aborted) setReadMessage("Could not read the drawing text. Enter the details manually to continue.");
    }).finally(() => {
      if (!controller.signal.aborted) setReading(false);
    });
  }

  const conflicts = suggestions && DETAIL_KEYS.some(field => suggestions.fields[field].length > 1);
  const found = suggestions && DETAIL_KEYS.some(field => suggestions.fields[field].length > 0);

  function useSuggestedDetails() {
    if (!suggestions || conflicts) return;
    let count = 0;
    for (const field of DETAIL_KEYS) {
      const input = fieldInput(field);
      const value = suggestions.fields[field][0]?.value;
      if (input && !input.value.trim() && value) {
        input.value = value;
        applied.current[field] = value;
        count++;
      }
    }
    setReadMessage(count ? "Suggestions filled in. Check the fields before creating the draft." : "No empty fields to fill. Details you typed were kept.");
  }

  const analysis = review?.analysis;
  const firstFix = analysis?.workItems?.filter((item: any) => item.stage === "FIRST_FIX") || [];
  const secondFix = analysis?.workItems?.filter((item: any) => item.stage === "SECOND_FIX") || [];
  const resources = analysis?.workItems?.flatMap((item: any) => item.resources) || [];

  return (
    <div className="space-y-6">
      <div className="rounded-lg border border-amber-500/30 bg-slate-800 p-6">
        <div className="mb-4 flex items-start gap-3">
          <FileSearch className="mt-1 h-6 w-6 text-amber-400" />
          <div>
            <h2 className="text-xl font-bold text-amber-400">Upload PDF Drawing Pack</h2>
            <p className="mt-1 text-sm text-slate-300">Select all the PDFs for one job. See what was read, check sizes and inspect pricing before approval. Select files to preview locally without creating a job.</p>
            <p className="mt-1 text-xs text-slate-500">PDF only · Up to {MAX_DRAWING_PDFS} files · 15 MB per file · 50 MB total</p>
          </div>
        </div>
        <form ref={formRef} className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); if (!fileError && selectedFiles.length && !uploadMutation.isPending) {
            const data=new FormData(event.currentTarget); data.delete("drawingFile");
            selectedFiles.forEach(file=>data.append("drawingFile",file,file.name)); uploadMutation.mutate(data);
          } }}>
          <input name="projectTitle" required placeholder="Draft project title" className="rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100" />
          <input name="location" required placeholder="Site / location" className="rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100" />
          <input name="clientName" placeholder="Client name (optional)" className="rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100" />
          <label className="block min-w-0 text-sm text-slate-300">
            <span className="mb-1 block">Choose PDF drawings</span>
            <input ref={fileInput} name="drawingFile" type="file" multiple accept="application/pdf,.pdf"
              disabled={uploadMutation.isPending} onChange={(event) => chooseFiles(Array.from(event.currentTarget.files ?? []))}
              className="w-full rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-300" />
          </label>
          {selectedFiles.length > 0 && <div className="min-w-0 rounded border border-slate-700 p-3 text-sm text-slate-300 sm:col-span-2">
            <p className="font-medium">{selectedFiles.length} PDF file(s) selected</p>
            <ul className="mt-1 space-y-1">{selectedFiles.map((file, index) =>
              <li key={index} className="flex items-center justify-between gap-3 break-all"><span>{file.name}</span>
                <button type="button" disabled={uploadMutation.isPending} className="shrink-0 text-red-300 hover:underline" aria-label={`Remove selected drawing ${file.name}`}
                  onClick={()=>{
                    const remaining=selectedFiles.filter((_,i)=>i!==index);
                    if(fileInput.current){try{const dt=new DataTransfer();remaining.forEach(f=>dt.items.add(f));fileInput.current.files=dt.files;}catch{fileInput.current.value="";}}
                    chooseFiles(remaining);
                  }}>Remove</button>
              </li>)}</ul>
          </div>}
          {suggestions && selectedFiles.length>0 && <ReadingPanel data={{trace:suggestions.trace,files:selectedFiles}}/>}
          {reading && <p className="sm:col-span-2 text-amber-200" role="status">{progress}</p>}
          {reading && <div className="flex flex-wrap items-center gap-3 text-sm text-slate-300 sm:col-span-2">
            <span role="status">Reading the PDF title blocks…</span>
            <button type="button" className="text-amber-300 underline" onClick={() => {
              pendingRead.current?.abort(); setReading(false); setReadMessage("Reading skipped. Enter the details manually to continue.");
            }}>Stop reading and enter details manually</button>
          </div>}
          {suggestions && <section aria-label="Suggested drawing details" className="min-w-0 rounded border border-slate-700 p-3 text-sm text-slate-300 sm:col-span-2">
            <p className="font-semibold text-amber-300">Suggested drawing details</p>
            {found ? <dl className="mt-2 space-y-2">
              {DETAIL_KEYS.map(field => <div key={field}>
                <dt className="font-medium">{DETAIL_LABELS[field]}</dt>
                {suggestions.fields[field].length === 0 && <dd className="text-slate-400">Not found</dd>}
                {suggestions.fields[field].slice(0, 4).map(candidate => <dd key={candidate.value} className="break-words">
                  {candidate.value} <span className="text-slate-400">({candidate.evidence.slice(0, 2).map(e => `${e.file}, page ${e.page}`).join("; ")})</span>
                </dd>)}
              </div>)}
            </dl> : <p className="mt-1">No clearly labelled details found. Enter them manually.</p>}
            {conflicts && <p role="alert" className="mt-2 text-amber-200">The sheets disagree. Nothing was filled in. Check the sources and enter the correct details.</p>}
            {(suggestions.unreadable.length > 0 || suggestions.partial.length > 0) && <p className="mt-2 text-amber-200">
              Some PDF pages couldn't be read fully. Check scans or omitted pages before trusting the suggestions.
            </p>}
            {found && !conflicts && <button type="button" onClick={useSuggestedDetails} className="mt-2 rounded border border-amber-500 px-3 py-1 text-amber-200">Use suggested details</button>}
          </section>}
          {readMessage && <p role="status" className="text-sm text-slate-300 sm:col-span-2">{readMessage}</p>}
          {fileError && <p role="alert" className="text-sm text-red-300 sm:col-span-2">{fileError}</p>}
          <Button disabled={uploadMutation.isPending || !!fileError || selectedFiles.length === 0} className="sm:col-span-2 bg-amber-500 text-slate-950 hover:bg-amber-400">
            <Upload className="mr-2 h-4 w-4" />{uploadMutation.isPending ? "Saving drawing pack..." : "Create Draft Drawing Job"}
          </Button>
        </form>
      </div>

      {intakes.length > 0 && (
        <div className="rounded-lg border border-slate-700 bg-slate-800 p-4">
          <h3 className="mb-3 font-semibold text-slate-100">Drawing Reviews</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {intakes.map((intake) => (
              <button key={intake.id} onClick={() => setSelectedId(intake.id)} className={`rounded border p-3 text-left ${selectedId === intake.id ? "border-amber-400 bg-amber-400/10" : "border-slate-600 bg-slate-900/40"}`}>
                <span className="block font-medium text-slate-100">{intake.job_title}</span>
                <span className="block text-xs text-slate-400">{(intake.file_count ?? 1) > 1 ? `${intake.file_count} PDF drawings` : intake.original_filename}</span>
                <span className="mt-2 inline-block text-xs font-semibold text-amber-300">{intake.status.replaceAll("_", " ")} · quote v{intake.latest_quote_version}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {reviewError && <p role="alert" className="text-amber-300">Could not open the saved drawing review. Check access and reload.</p>}
      {review && analysis && (
        <div className="space-y-4 rounded-lg border border-slate-700 bg-slate-800 p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 ref={reviewHeading} tabIndex={-1} className="text-xl font-bold text-slate-100">Administrator Drawing Review</h3>
              <p className="text-sm text-slate-400">{review.job_title} · {review.status.replaceAll("_", " ")}</p>
              {review.removal_available&&<button type="button" disabled={removeMutation.isPending||actionMutation.isPending} onClick={removeDraft}
                className="mt-2 inline-flex items-center gap-1 rounded border border-red-500/60 px-3 py-1 text-sm text-red-300"><Trash2 className="h-4 w-4"/>Remove unused draft</button>}
            </div>
          </div>
          {review.extraction && <ReviewSection title="Server quantity and pricing checks">
            <p>{review.extraction.register.length} pages inspected · {analysis.measuredQuantities.length} reference measurements · {analysis.unresolvedItems.filter((i:any)=>i.status==="OPEN").length} open checks</p>
            <p className="my-2 text-amber-200">{review.pricing?.totals?"Office draft":"Pricing held"} · {review.pricing?.reason}</p>
            {review.pricing?.totals && <div className="grid gap-2 sm:grid-cols-3">
              {(["MATERIAL","LABOUR","PLANT"] as const).map(c=><p key={c}>{c} £{review.pricing!.totals![c].toFixed(2)}</p>)}
            </div>}
            <details><summary className="cursor-pointer text-sky-300">Review evidence and resource calculations</summary>
              {analysis.measuredQuantities.map((q:any,i:number)=><p className="my-2" key={i}>{q.description} · {q.quantity} {q.unit} · {q.sourceEvidence}</p>)}
              {review.extraction.workload.map((r,i)=><p key={i}>{r.category} · {r.description} · {r.quantity} {r.unit} · {r.calculation} · {r.evidence}</p>)}
              <p className="break-all text-xs">Review fingerprint · {review.pricing?.digest}</p>
            </details>
          </ReviewSection>}
          <SavedReading key={JSON.stringify([review.id,review.source_hash,review.files?.map(f=>f.source_hash)])} review={review}/>
          <ReviewSection title="Original Drawing Files">
            <ul className="space-y-1">
              {(review.files ?? [{ position: 1, original_filename: review.original_filename, source_hash: review.source_hash }]).map((file) =>
                <li key={file.position} className="flex flex-wrap items-center justify-between gap-2"><a href={`/api/drawing-intakes/${review.id}/file/${file.position}`} target="_blank" rel="noreferrer"
                  className="inline-flex max-w-full items-center break-all text-sm text-amber-300 hover:text-amber-200">
                  {file.original_filename}<ExternalLink aria-hidden="true" className="ml-1 h-4 w-4 shrink-0" />
                </a>{review.removal_available&&review.sheet_removal_available&&(review.files?.length??1)>1&&<button type="button" disabled={removeMutation.isPending||actionMutation.isPending}
                  className="text-sm text-red-300 hover:underline" aria-label={`Remove saved drawing ${file.original_filename}`} onClick={()=>removeSavedSheet(file)}>Remove</button>}</li>)}
            </ul>
            {review.removal_available&&<p className="mt-2 text-xs text-slate-400">{review.sheet_removal_available?"Accidental sheets can be removed before review and pricing. Keep at least one PDF, or remove the unused draft.":"This pack has review information; original sheets must stay together."}</p>}
          </ReviewSection>

          <div className="grid gap-4 lg:grid-cols-2">
            <ReviewSection title="Detected Rooms, Dimensions & Scale">
              <p className="mb-2 text-sm text-slate-300">Scale: {analysis.scale.value || "Unresolved"} ({analysis.scale.status})</p>
              {analysis.rooms.length ? analysis.rooms.map((room: any) => <p key={room.name} className="text-sm text-slate-300">{room.name}: {room.dimensions.length ?? "?"} × {room.dimensions.width ?? "?"} × {room.dimensions.height ?? "?"} {room.dimensions.unit || ""}</p>) : <Empty />}
            </ReviewSection>
            <ReviewSection title="Doors, Windows & Symbols">
              {analysis.openingsAndSymbols.length ? analysis.openingsAndSymbols.map((item: any, index: number) => <p key={index} className="text-sm text-slate-300">{item.kind}: {item.description} {item.quantity ?? "unmeasured"}</p>) : <Empty />}
            </ReviewSection>
            <ReviewSection title="Measured Quantities">
              {analysis.measuredQuantities.length ? analysis.measuredQuantities.map((item: any, index: number) => <p key={index} className="text-sm text-slate-300">{item.description}: {item.quantity} {item.unit}</p>) : <Empty />}
            </ReviewSection>
            <ReviewSection title="First-fix & Second-fix Work">
              {[...firstFix, ...secondFix].length ? <>{firstFix.map((item: any, index: number) => <p key={`f-${index}`} className="text-sm text-slate-300">First fix · {item.roomName}: {item.description}</p>)}{secondFix.map((item: any, index: number) => <p key={`s-${index}`} className="text-sm text-slate-300">Second fix · {item.roomName}: {item.description}</p>)}</> : <Empty />}
            </ReviewSection>
            <ReviewSection title="Materials, Labour & Plant">
              {resources.length ? resources.map((item: any, index: number) => <p key={index} className="text-sm text-slate-300">{item.category}: {item.description}, {item.quantity} {item.unit} @ GBP {item.unitRate}</p>) : <Empty />}
            </ReviewSection>
            <ReviewSection title="Assumptions, Allowances & Unresolved">
              {analysis.assumptions.map((item: any, index: number) => <p key={`a-${index}`} className="text-sm text-slate-300">Assumption: {item.description} ({item.approved ? "approved" : "not approved"})</p>)}
              {analysis.allowances.map((item: any, index: number) => <p key={`l-${index}`} className="text-sm text-slate-300">Allowance: {item.description} · GBP {item.amount}</p>)}
              {analysis.unresolvedItems.map((item: any, index: number) => <p key={`u-${index}`} className="text-sm text-rose-300">{item.status}: {item.description}</p>)}
            </ReviewSection>
            <ReviewSection title="Client-selected Finishes (Separate)">
              {analysis.clientSelectedFinishes.length ? analysis.clientSelectedFinishes.map((item: any, index: number) => <p key={index} className="text-sm text-slate-300">{item.description}: {item.selectionStatus}</p>) : <Empty />}
            </ReviewSection>
          </div>

          {review.status === "REVIEW_REQUIRED" && (
            <div className="space-y-3">
              <label className="block text-sm font-semibold text-slate-200" htmlFor="drawing-review-json">Structured review data</label>
              <p className="text-xs text-slate-400">Use only supported quantities. Unresolved items, allowances or missing audit evidence hold pricing. Source evidence is mandatory.</p>
              <textarea id="drawing-review-json" value={reviewJson} onChange={(event) => setReviewJson(event.target.value)} rows={22} className="w-full rounded border border-slate-600 bg-slate-950 p-3 font-mono text-xs text-slate-200" />
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={saveReview} disabled={actionMutation.isPending||removeMutation.isPending}>Save Review</Button>
                <Button onClick={() => actionMutation.mutate({ path: `/api/drawing-intakes/${review.id}/approve` })} disabled={actionMutation.isPending||removeMutation.isPending||!!review.extraction&&!review.pricing?.totals} className="bg-amber-500 text-slate-950 hover:bg-amber-400">Approve & Generate Versioned Budget Quote</Button>
              </div>
            </div>
          )}

          {review.status === "APPROVED" && (
            <div className="space-y-3 rounded border border-emerald-500/30 bg-emerald-950/20 p-4">
              <p className="text-sm text-emerald-200">The approved quote is preserved but has not been sent automatically. Record acceptance only after receiving it from the client.</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <input value={acceptedBy} onChange={(event) => setAcceptedBy(event.target.value)} placeholder="Client / accepting person" className="rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100" />
                <input value={acceptanceReference} onChange={(event) => setAcceptanceReference(event.target.value)} placeholder="Acceptance reference (optional)" className="rounded border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100" />
              </div>
              <Button disabled={!acceptedBy || actionMutation.isPending} onClick={() => {
                if (confirm("Record client acceptance and create pending room/work items? This does not allocate contractors or send messages.")) {
                  actionMutation.mutate({ path: `/api/drawing-intakes/${review.id}/accept`, body: { acceptedBy, acceptanceReference: acceptanceReference || null } });
                }
              }}>Record Acceptance & Create Room Workflow</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
