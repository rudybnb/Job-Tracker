import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

type Kind = "voice" | "finish";
type Evidence = {id:string;kind:Kind;original_filename:string;file_size:number;context:string;created_at:string};
type Job = {id:string;title:string;location:string;client_name:string|null};
const maxBytes=15*1024*1024;
async function getJson<T>(url:string,signal?:AbortSignal):Promise<T>{
 const res=await fetch(url,{credentials:"same-origin",cache:"no-store",signal});
 if(res.status===401)window.dispatchEvent(new Event("upload-session-expired"));
 if(!res.ok){const data=await res.json().catch(()=>({}));throw new Error(data.error||"Could not open supporting files.");}return res.json();
}
export function JobEvidencePanel({jobId}:{jobId:string}) {
 const [busy,setBusy]=useState(false),[message,setMessage]=useState("");
 const [voiceNotes,setVoiceNotes]=useState(""),[finishNotes,setFinishNotes]=useState("");
 const [voiceFiles,setVoiceFiles]=useState<File[]>([]),[finishFiles,setFinishFiles]=useState<File[]>([]);
 const [recording,setRecording]=useState(false),[starting,setStarting]=useState(false);
 const audio=useRef<MediaRecorder|null>(null), stream=useRef<MediaStream|null>(null),mounted=useRef(true);
 const voiceInput=useRef<HTMLInputElement>(null),finishInput=useRef<HTMLInputElement>(null);
 const queryClient=useQueryClient();
 const key=["job-evidence",jobId];
 const endpoint=`/api/job-evidence/${encodeURIComponent(jobId)}`;
 const files=useQuery({queryKey:key,queryFn:({signal})=>getJson<Evidence[]>(endpoint,signal),retry:false});
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;const r=audio.current;if(r&&r.state!=="inactive")r.stop();stream.current?.getTracks().forEach(t=>t.stop());};},[]);
 async function startRecording(){
  setStarting(true);setMessage("");try{
   if(!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==="undefined")throw new Error("Recording is unavailable here. Upload an existing voice note instead.");
   const mic=await navigator.mediaDevices.getUserMedia({audio:true});
   if(!mounted.current){mic.getTracks().forEach(t=>t.stop());return;}
   stream.current=mic;const r=new MediaRecorder(mic);audio.current=r;const chunks:Blob[]=[];let size=0;let overflow=false;
   r.ondataavailable=e=>{if(!e.data.size)return;size+=e.data.size;if(size>maxBytes){overflow=true;if(r.state!=="inactive")r.stop();return;}chunks.push(e.data);};
   r.onstop=()=>{mic.getTracks().forEach(t=>t.stop());audio.current=null;stream.current=null;if(!mounted.current)return;setRecording(false);
    if(overflow){setMessage("Recording too large. Please record a shorter note (15 MB maximum).");return;}
    const mime=r.mimeType||chunks[0]?.type||"audio/webm", ext=mime.includes("mp4")?"m4a":mime.includes("ogg")?"ogg":"webm";
    const file=new File(chunks,`voice-note-${new Date().toISOString().replace(/[:.]/g,"-")}.${ext}`,{type:mime});
    if(file.size){setVoiceFiles(old=>[...old,file]);setMessage("Recording ready. Select Save voice notes to attach it to this job.");}
   };
   r.onerror=()=>{if(r.state!=="inactive")r.stop();mic.getTracks().forEach(t=>t.stop());if(mounted.current)setMessage("Recording failed. You can upload a voice note instead.");};
   r.start(1000);setRecording(true);
  }catch(e){stream.current?.getTracks().forEach(t=>t.stop());if(mounted.current)setMessage(e instanceof Error?e.message:"Microphone unavailable. Upload a voice note instead.");}finally{if(mounted.current)setStarting(false);}
 }
 async function save(kind:Kind){
  const pending=kind==="voice"?voiceFiles:finishFiles,context=kind==="voice"?voiceNotes:finishNotes;
  const set=kind==="voice"?setVoiceFiles:setFinishFiles,input=kind==="voice"?voiceInput:finishInput;
  if(!pending.length)return;
  setMessage("");setBusy(true);let saved=0;try{
   for(const f of pending){
    if(!f.size||f.size>maxBytes)throw new Error(`${f.name}: choose a non-empty file up to 15 MB.`);
    const body=new FormData();body.append("kind",kind);body.append("context",context);body.append("evidenceFile",f);
    const res=await fetch(endpoint,{method:"POST",credentials:"same-origin",body});const result=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(`${f.name}: ${result.error||"Upload failed"}`);
    saved++;
   }
   setMessage(`${saved} ${saved===1?"file":"files"} saved privately. Awaiting estimator review; no price changed.`);
  }catch(e){setMessage(`${saved?saved+" saved. ":""}${e instanceof Error?e.message:"Upload failed"}`);}finally{
   set(pending.slice(saved));if(input.current)input.current.value="";setBusy(false);void files.refetch();void queryClient.invalidateQueries({queryKey:["/api/drawing-intakes","office-overview"]});
  }
 }
 async function removeSaved(f:Evidence){
  if(!window.confirm(`Remove "${f.original_filename}" from this job? A private recovery copy is retained.`))return;
  setBusy(true);setMessage("");try{
   const res=await fetch(`${endpoint}/${encodeURIComponent(f.id)}`,{method:"DELETE",credentials:"same-origin"});
   const result=await res.json().catch(()=>({}));
   if(!res.ok)throw new Error(result.error||"Could not remove file.");
   setMessage("File removed. Other files and prices are unchanged.");
  }catch(e){setMessage(e instanceof Error?e.message:"Could not remove file.");}
  finally{setBusy(false);void files.refetch();void queryClient.invalidateQueries({queryKey:["/api/drawing-intakes","office-overview"]});}
 }
 return <div className="space-y-3 py-2 text-sm">
  <p className="text-slate-400">Original files stay with this job. Transcription, product identification and repricing are not connected yet; saved files await review.</p>
  <div className="grid gap-3 sm:grid-cols-2">
   <section className="rounded border border-slate-600 p-3 space-y-2"><h4 className="font-semibold text-amber-300">Voice notes</h4>
    <button type="button" className="rounded border border-amber-300 px-3 py-1" disabled={busy||starting} onClick={()=>recording?audio.current?.stop():void startRecording()}>{recording?"Stop recording":starting?"Opening microphone…":"Record voice note"}</button>
    <label className="block">Or attach existing audio<input ref={voiceInput} type="file" multiple accept="audio/*,.opus,.oga,.webm,.m4a,.mp3,.wav,.ogg" className="block w-full text-xs" disabled={busy||recording} onChange={e=>setVoiceFiles(Array.from(e.target.files||[]))}/></label>
    <label className="block">Room or context (optional)<textarea maxLength={2000} value={voiceNotes} onChange={e=>setVoiceNotes(e.target.value)} disabled={busy} className="block w-full rounded bg-slate-900 border border-slate-600 p-1"/></label>
    {voiceFiles.length>0&&<ul>{voiceFiles.map((f,i)=><li key={i} className="flex justify-between gap-2 break-all"><span>{f.name}</span><button type="button" disabled={busy||recording} className="shrink-0 text-red-300 hover:underline" onClick={()=>{setVoiceFiles(old=>old.filter((_,n)=>i!==n));if(voiceInput.current)voiceInput.current.value="";}}>Remove</button></li>)}</ul>}
    <button type="button" disabled={busy||recording||!voiceFiles.length} className="rounded bg-amber-300 text-slate-900 px-3 py-1 disabled:opacity-40" onClick={()=>void save("voice")}>Save voice notes</button>
   </section>
   <section className="rounded border border-slate-600 p-3 space-y-2"><h4 className="font-semibold text-amber-300">Client finishes &amp; pictures</h4>
    <label className="block">Attach pictures or specification lists<input ref={finishInput} type="file" multiple accept="image/jpeg,image/png,image/webp,.heic,.heif,.pdf,.xlsx,.docx,.csv,.txt" className="block w-full text-xs" disabled={busy} onChange={e=>setFinishFiles(Array.from(e.target.files||[]))}/></label>
    <label className="block">Room, preferred supplier or product link (optional)<textarea maxLength={2000} value={finishNotes} onChange={e=>setFinishNotes(e.target.value)} disabled={busy} placeholder="e.g. Kitchen tap, client likes this style, supplier if known" className="block w-full rounded bg-slate-900 border border-slate-600 p-1"/></label>
    {finishFiles.length>0&&<ul>{finishFiles.map((f,i)=><li key={i} className="flex justify-between gap-2 break-all"><span>{f.name}</span><button type="button" disabled={busy} className="shrink-0 text-red-300 hover:underline" onClick={()=>{setFinishFiles(old=>old.filter((_,n)=>i!==n));if(finishInput.current)finishInput.current.value="";}}>Remove</button></li>)}</ul>}
    <button type="button" disabled={busy||!finishFiles.length} className="rounded bg-amber-300 text-slate-900 px-3 py-1 disabled:opacity-40" onClick={()=>void save("finish")}>Save finishes &amp; pictures</button>
   </section>
  </div>
  {message&&<p role="status">{message}</p>}
  <p className="text-xs text-slate-400">15 MB per file · 50 files / 100 MB per job. No orders are placed.</p>
  {files.isPending?<p>Loading attachments…</p>:files.isError?<p role="alert">{files.error.message}</p>:files.data.length===0?<p>No supporting files yet.</p>:<ul className="space-y-2">{files.data.map(f=><li key={f.id} className="border-t border-slate-600 pt-2"><a className="text-amber-300 break-all" href={`${endpoint}/${encodeURIComponent(f.id)}`} download>{f.original_filename}</a> · {f.kind==="voice"?"Voice note":"Finish reference"} · awaiting review <button type="button" disabled={busy||recording} className="ml-2 text-red-300 hover:underline" aria-label={`Remove saved attachment ${f.original_filename}`} onClick={()=>void removeSaved(f)}>Remove</button>{f.context&&<p className="whitespace-pre-wrap break-words">{f.context}</p>}</li>)}</ul>}
 </div>;
}
export function JobEvidenceSelector(){
 const [job,setJob]=useState("");const jobs=useQuery({queryKey:["job-evidence-jobs"],queryFn:({signal})=>getJson<Job[]>("/api/job-evidence/jobs",signal),retry:false,refetchOnMount:"always"});
 useEffect(()=>{if(job&&jobs.data&&!jobs.data.some(j=>j.id===job))setJob("");},[job,jobs.data]);
 return <section className="mt-6 rounded-lg border bg-slate-800 border-slate-700 p-4 text-slate-100">
  <h2 className="font-semibold text-amber-300">Supporting job information</h2><p className="text-sm text-slate-400">Select the job once, then attach the voice notes and client choices. Original drawings remain unchanged.</p>
  {jobs.isPending?<p>Loading jobs…</p>:jobs.isError?<p role="alert">{jobs.error.message}</p>:<label className="block my-2">Choose existing job<select aria-label="Supporting files job" value={job} onChange={e=>setJob(e.target.value)} className="block max-w-full rounded border border-slate-600 bg-slate-900 p-2"><option value="">Select a job</option>{jobs.data.map(j=><option key={j.id} value={j.id}>{j.client_name?j.client_name+" · ":""}{j.title} · {j.location}</option>)}</select></label>}
  {job&&<JobEvidencePanel key={job} jobId={job}/>}
 </section>;
}
