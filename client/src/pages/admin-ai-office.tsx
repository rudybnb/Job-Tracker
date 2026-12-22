import { useEffect, useRef, useState, type FormEvent } from "react";
import "./admin-ai-office.css";
import { useQuery } from "@tanstack/react-query";
import { isSavedEstimateCheck, type LiveOfficeState, type LiveOfficeTask } from "@shared/ai-office-live";
import AiOfficeJobs from "./ai-office-jobs";
import bridgeArtwork from "./assets/ai-office-bridge.webp";
import { officeTaskNote, selectOfficeTask, transitionOfficeTask, formatOfficeElapsed, shortOfficeInstruction, type OfficeStage, type TimedOfficeWork } from "@shared/ai-office-task-note";

const desks = [
  {id:"est", name:"Estimating", short:"EST", position:"est", cadence:"When drawings arrive", source:"Drawing pack"},
  {id:"mat", name:"Materials", short:"MAT", position:"mat", cadence:"Daily", source:"Merchant prices"},
  {id:"fin", name:"Accounts", short:"ACC", position:"fin", cadence:"When bank data arrives", source:"Bank reconciliation"},
  {id:"site", name:"Site & Hours", short:"SITE", position:"site", cadence:"During shifts", source:"Live Monitor"},
  {id:"hr", name:"HR", short:"HR", position:"hr", cadence:"Weekly", source:"Applications"},
  {id:"jobs", name:"New Jobs", short:"JOB", position:"jobs", cadence:"When an enquiry arrives", source:"Job Assignments"},
] as const;
type Desk = typeof desks[number]["id"];
type Recipient = Desk | "manager";
type Stage = OfficeStage;
type Work = TimedOfficeWork<Recipient> & Partial<Pick<LiveOfficeTask,"jobTitle"|"intakeId"|"revision"|"result">>;
type Chat = {id:number; speaker:"You"|"Office"; text:string};
type View = "office"|"tracker"|"review"|"checks";
const initial: Work[] = [{id:1,to:"est",instruction:"Sample: confirm the proposed wall height before pricing.",stage:"Needs review"},{id:2,to:"site",instruction:"Sample: check a missing end-of-shift clock-out.",stage:"Queued"}];
const deskName = (id: Recipient) => desks.find(d=>d.id===id)?.name ?? "Office Manager";
const labels: Record<View,string> = {office:"Overview",tracker:"Work tracker (demo)",review:"Task reviews (demo)",checks:"Scheduled checks"};

function suggest(text:string): Recipient {
  const rules: [Desk,RegExp][] = [
    ["est",/\b(drawings?|roof plan|dimensions?|quantit(?:y|ies)|estimate|take.off|wall height)\b/i],
    ["mat",/\b(materials?|supplier|merchant|batten|battens|products?|price changes?)\b/i],
    ["fin",/\b(invoices?|payments?|bank|receipts?|overdue|accounts?)\b/i],
    ["site",/\b(clock[ -]?(?:in|out)|shift|timesheets?|attendance|site hours)\b/i],
    ["hr",/\b(recruitment|onboarding|applicants?|training|hr)\b/i],
    ["jobs",/\b(enquir(?:y|ies)|lead|new jobs?)\b/i],
  ];
  const hits=rules.filter(([,pattern])=>pattern.test(text));
  return hits.length===1?hits[0][0]:"manager";
}

async function getLiveOffice(signal:AbortSignal):Promise<LiveOfficeState & {receivedAt:number}> {
  const response=await fetch("/api/ai-office/tasks",{credentials:"same-origin",cache:"no-store",signal});
  if(!response.ok)throw new Error(response.status===401?"Sign in as a JobTracker administrator to use live tasks.":"Live estimating checks are unavailable. Try again.");
  const value=await response.json();
  if(value.available!==true||!Array.isArray(value.jobs)||!Array.isArray(value.tasks))throw new Error("Live estimating checks are unavailable.");
  return {...value,receivedAt:Date.now()};
}
const money=(pence:number)=>new Intl.NumberFormat("en-GB",{style:"currency",currency:"GBP"}).format(pence/100);

function AutoCallout({detail,startedAt}:{detail:string;startedAt:string}){
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{const timer=window.setInterval(()=>setNow(Date.now()),1000);return ()=>window.clearInterval(timer);},[startedAt]);
  const duration=formatOfficeElapsed(now-Date.parse(startedAt));
  return <div id="jt-task-note-est" className="jt-task-note jt-note-est" data-stage="Working"><div className="jt-note-handwriting" title={detail}>{shortOfficeInstruction(detail)}</div><div className="jt-note-meta"><span className="jt-note-duration">Active {duration}</span><span>Working</span></div><span className="jt-note-sr">Automatic estimating: {detail}. Active {duration}.</span></div>;
}
function TaskCallout({ recipient, task, extra }: {recipient: Recipient; task:Work; extra:number}) {
  const [now,setNow]=useState(()=>Date.now());
  useEffect(()=>{
    setNow(Date.now());
    if(task.stage==="Needs review"||task.stage==="Done"||task.stageSince===undefined)return;
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[task.id,task.stage,task.stageSince]);
  const note=officeTaskNote(task,now);
  const live=note.percent!==undefined;
  return <div id={"jt-task-note-"+recipient} className={"jt-task-note jt-note-"+recipient} data-stage={task.stage} data-task-id={task.id}>
    <div className="jt-note-handwriting" aria-hidden="true" title={task.instruction}><span>{note.text}</span>{extra>0&&<sup aria-label={extra+" more open tasks"}>+{extra}</sup>}</div>
    <div className="jt-note-meta" aria-hidden="true" title={live?note.label+" (checks completed, not estimate approval)":note.label+" (demo; stage indicator, not a completion percentage)"}>
      <span className="jt-note-duration">{note.duration}</span>
      <span className="jt-note-progress" role="img" aria-label={note.label}>{[1,2,3].map(n=><i key={n} data-filled={n<=note.step}/>)}</span><span className="jt-note-stage-count">{live?note.percent+"%":note.step+"/3"}</span>
    </div>
    <svg className="jt-note-arrow" viewBox="0 0 44 24" aria-hidden="true"><path d="M3 2 Q15 17 38 19 M30 13 L38 19 L29 22" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
    <span className="jt-note-sr">{live?"Read-only check":"Demo task"}: {task.instruction}. {task.stage}. {note.duration}. {note.label}.{extra>0?" "+extra+" more open tasks.":""}</span>
  </div>;
}

export default function AdminAiOffice({standalone=false}:{standalone?:boolean}={}) {
  const [view,setView]=useState<View>("office");
  const [mode,setMode]=useState<"live"|"demo">(standalone?"demo":"live");
  const live=mode==="live";
  const liveQuery=useQuery({queryKey:["ai-office-live-tasks"],queryFn:({signal})=>getLiveOffice(signal),enabled:live&&!standalone,retry:1,refetchInterval:query=>query.state.data?.tasks?.some(t=>t.stage==="Queued"||t.stage==="Working")?1200:7000,refetchIntervalInBackground:false});
  const liveReady=live&&liveQuery.isSuccess;
  const intake=useQuery({queryKey:["office-intake-progress"],enabled:live&&!standalone,retry:false,refetchInterval:3000,queryFn:async({signal})=>{
    const r=await fetch("/api/ai-office/intake-status",{signal,credentials:"same-origin",cache:"no-store"});
    if(!r.ok)throw new Error("Automatic intake unavailable");
    return r.json() as Promise<{enabled:boolean;drive:boolean;estimating:boolean;tasks:{stage:string;detail:string;started_at:string}[]}>;
  }});
  const autoRunning=live&&intake.data?.enabled?intake.data.tasks.find(t=>t.stage==="Working"):undefined;
  const [selectedJobId,setSelectedJobId]=useState("");
  const [submitting,setSubmitting]=useState(false);
  const [reviewBusy,setReviewBusy]=useState<number|null>(null);
  const pendingRequest=useRef<{key:string,id:string}|null>(null);
  const liveJobs=liveQuery.data?.jobs??[];
  const selectedJob=liveJobs.find(j=>j.intakeId===selectedJobId)||(!selectedJobId&&liveJobs.length===1?liveJobs[0]:undefined);
  const label=(v:View)=>live?(v==="tracker"?"Work tracker":v==="review"?"Task reviews":labels[v]):labels[v];
  const [bridgeFailed,setBridgeFailed]=useState(false);
  const [to,setTo]=useState<Recipient>("manager");
  const [filter,setFilter]=useState<Recipient|"all">("all");
  const [instruction,setInstruction]=useState("");
  const [demoWork,setWork]=useState<Work[]>(()=>initial.map(item=>item.stage==="Queued"?{...item,stageSince:Date.now()}:item));
  const [paused,setPaused]=useState<Partial<Record<Desk,boolean>>>({});
  const [focusWork,setFocusWork]=useState<number|null>(null);
  const [chat,setChat]=useState<Chat[]>([{id:0,speaker:"Office",text:standalone?"Choose a department for the offline practice demo.":"Estimating is connected for read-only saved estimate checks. Select a drawing job and ask to check its saved estimate. Other departments are not connected yet."}]);
  const seq=useRef(2);
  const messageId=useRef(0);
  const history=useRef<HTMLDivElement>(null);
  const input=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{if(history.current) history.current.scrollTop=history.current.scrollHeight;},[chat]);
  const clockOffset=liveQuery.data&&Number.isFinite(liveQuery.data.serverNow)?liveQuery.data.receivedAt-liveQuery.data.serverNow:0;
  const work:Work[]=live?(liveReady?(liveQuery.data?.tasks??[]).map(t=>({...t,stageSince:t.stageSince+clockOffset})):[]):demoWork;
  const count=(stage:Stage)=>work.filter(item=>item.stage===stage).length+(stage==="Working"&&autoRunning?1:0);
  const active=work.filter(item=>item.stage!=="Done").length;
  const managerNote=selectOfficeTask(work,"manager");
  const shown=work.filter(item=>(view!=="review"||item.stage==="Needs review")&&(filter==="all"||item.to===filter));
  const post=(speaker:Chat["speaker"],text:string)=>{
    const id=++messageId.current;
    setChat(old=>[...old,{id,speaker,text}]);
  };
  const nav=(next:View)=>{setView(next);setFilter("all");setFocusWork(null);};
  const openDesk=(desk:Recipient)=>{
    setTo(desk);setFilter(desk);setFocusWork(null);setView("tracker");
  };
  function switchMode(){
    if(submitting||reviewBusy!==null||standalone)return;
    const target=live?"demo":"live";
    setMode(target);setView("office");setFilter("all");setFocusWork(null);setTo("manager");
    setChat([{id:++messageId.current,speaker:"Office",text:target==="demo"?"Practice mode only. Nothing leaves this tab.":"Live mode. Estimating checks use saved drawing records and run on the server."}]);
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value=instruction.trim();
    if(!value||value.length>1000||submitting)return;
    if(live){
      if(!liveReady){post("Office","Live estimating checks are unavailable. Try again or sign back in.");return;}
      if(/^(?:show (?:me )?)?(?:today['’]s (?:report|briefing)|what needs my attention|what(?: is|'s) being worked on)\??[.!]?$/i.test(value)){
        post("You",value);post("Office",count("Needs review")+" saved-record checks need review, "+count("Working")+" working, "+count("Queued")+" queued. See the Work tracker.");setInstruction("");return;
      }
      if((to!=="manager"&&to!=="est")||!isSavedEstimateCheck(value)){post("Office","The connected task is a read-only saved estimate check. Choose Estimating or Office Manager and ask to check a saved estimate. Other activities are not connected.");return;}
      if(!selectedJob){post("Office","Select the saved drawing job before sending this check.");return;}
      const key=selectedJob.intakeId+"|"+selectedJob.revision+"|"+value+"|"+to;
      if(pendingRequest.current?.key!==key)pendingRequest.current={key,id:crypto.randomUUID()};
      setSubmitting(true);post("You",value);
      try{
        const response=await fetch("/api/ai-office/tasks",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({requestId:pendingRequest.current.id,intakeId:selectedJob.intakeId,revision:selectedJob.revision,recipient:to,instruction:value})});
        const result=await response.json().catch(()=>({}));
        if(!response.ok||!Number.isInteger(result.id))throw new Error(result.error||"The task could not be confirmed. Try again with the same instruction.");
        pendingRequest.current=null;setInstruction("");setFocusWork(result.id);setView("tracker");setFilter("est");
        post("Office",result.reused?"That check is already queued or working.":"Saved estimate check #"+result.id+" queued for Estimating. I will update the bridge as the server records the check steps.");
        await liveQuery.refetch();
      }catch(error){post("Office",error instanceof Error?error.message:"The task could not be confirmed. Try again.");}
      finally{setSubmitting(false);}
      return;
    }
    setInstruction("");
    post("You",value);
    if(/^(?:show (?:me )?)?(?:today['’]s (?:report|briefing)|what needs my attention|demo task briefing|what(?: is|'s) being worked on)\??[.!]?$/i.test(value)){
      post("Office","Demo briefing: "+count("Needs review")+" need review, "+count("Working")+" working, "+count("Queued")+" queued and "+count("Triage")+" to assign. Open the Work tracker for details. No live data was queried.");
      return;
    }
    const selected=to==="manager"?suggest(value):to;
    const duplicate=work.find(item=>item.to===selected&&item.instruction.toLowerCase()===value.toLowerCase()&&item.stage!=="Done");
    if(duplicate){post("Office","That instruction is already open as demo task #"+duplicate.id+". No duplicate created.");return;}
    const id=++seq.current;
    const stageSince=Date.now();
    setWork(old=>[...old,{id,to:selected,instruction:value,stage:selected==="manager"?"Triage":"Queued",stageSince}]);
    setFocusWork(id);setFilter("all");setView("tracker");
    post("Office",selected==="manager"?"Demo task #"+id+" is in manager triage. Pick a department in the tracker before starting it.":"Demo task #"+id+" queued for "+deskName(selected)+". Track it in the right-hand panel. Nothing is running outside this preview.");
  }
  async function acknowledgeLive(item:Work){
    if(reviewBusy!==null||!liveReady)return;
    setReviewBusy(item.id);
    try{
      const response=await fetch("/api/ai-office/tasks/"+item.id+"/reviewed",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:"{}"});
      if(!response.ok){const result=await response.json().catch(()=>({}));throw new Error(result.error||"Could not mark the check seen.");}
      post("Office","Check #"+item.id+" marked seen. No drawing, pricing or quote record was approved or changed.");
      await liveQuery.refetch();
    }catch(error){post("Office",error instanceof Error?error.message:"Could not mark the check seen.");}
    finally{setReviewBusy(null);}
  }
  function advance(item:Work, stage:Stage) {
    const now=Date.now();
    setWork(old=>old.map(row=>row.id===item.id?transitionOfficeTask(row,stage,now):row));
    post("Office","Demo task #"+item.id+" · "+deskName(item.to)+" → "+stage+". "+(stage==="Needs review"?"The item is now in Task reviews (demo). No work was actually performed.":stage==="Done"?"Review recorded in this preview only.":""));
  }

  return <main className="jt-office" aria-label="JobTracker AI Office">
    <aside className="jt-side" aria-label="Office navigation">
      <div className="jt-brand"><b>SP</b><div><strong>AI Office</strong><small>Sculpt Projects</small></div></div>
      <div className="jt-nav">
        <p>WORKSPACE</p>
        {(["office","tracker","review","checks"] as View[]).map(key=><button key={key} aria-current={view===key?"page":undefined} onClick={()=>nav(key)}>
          <span className="jt-navdot" aria-hidden="true">{key==="office"?"◈":key==="tracker"?"▤":key==="review"?"✓":"◷"}</span><span>{label(key)}</span>{key==="tracker"||key==="review"?<b>{key==="tracker"?active:count("Needs review")}</b>:null}
        </button>)}
        <p>DEPARTMENTS</p>
        {desks.map(d=><button key={d.id} aria-pressed={view==="tracker"&&filter===d.id} onClick={()=>openDesk(d.id)}><span className="jt-navdot">{d.short.slice(0,1)}</span><span>{d.name}</span></button>)}
      </div>
      <div className="jt-side-bottom"><span className="jt-demo">{live?(liveReady?"● ESTIMATING CHECKS: LIVE":"● LIVE CHECKS UNAVAILABLE"):"● INSTRUCTIONS: DEMO"}</span>{!standalone&&<a href="/admin">Back to JobTracker</a>}</div>
    </aside>

    <section className="jt-centre" aria-labelledby="jt-center-title">
      <header className="jt-center-head"><div><p>SCULPT PROJECTS / JOBTRACKER</p><h1 id="jt-center-title">Office floor</h1></div></header>
      <section className="jt-office-map" aria-label={live?"Office floor (live)":"Office floor (demo)"}>
          <div className="jt-map-panel">
          <header><div><h2>Construction AI Office</h2><p>{live?(intake.data?.enabled&&intake.data.estimating?"Automatic draft estimating and saved-estimate checks. Other desks are not connected yet.":"Estimating is connected for read-only checks. Automatic intake and estimating need configuration."):"Choose an agent on the command bridge to see its sample work. Practice mode only."}</p></div><div className="jt-mode-controls"><span className="jt-pill">{live?(liveReady?"Estimating live":"Live unavailable"):"Demo activity"}</span>{!standalone&&<button className="jt-quiet" type="button" disabled={submitting||reviewBusy!==null} onClick={switchMode}>{live?"Practice demo":"Live office"}</button>}</div></header>
          <div className={bridgeFailed?"jt-map-fallback":"jt-bridge-frame"}>
          <div className={"jt-map"+(bridgeFailed?"":" jt-bridge-map")} data-layout={bridgeFailed?"classic":"bridge"}>
            {!bridgeFailed?<img className="jt-bridge-art" src={bridgeArtwork} alt="" aria-hidden="true" draggable={false} decoding="async" fetchPriority="high" onError={()=>setBridgeFailed(true)}/>:<svg viewBox="0 0 800 450" preserveAspectRatio="none" aria-hidden="true">
              <defs><linearGradient id="floorFill" x2="0" y2="1"><stop stopColor="#24364a"/><stop offset="100%" stopColor="#152436"/></linearGradient><pattern id="floorGrid" width="30" height="27" patternUnits="userSpaceOnUse" patternTransform="skewX(-18)"><path d="M0 27V0H30" fill="none" stroke="#6583a3" strokeOpacity=".20"/></pattern></defs>
              <path d="M129 96 398 24 677 99 670 147 399 80 134 143Z" fill="#202f44" stroke="#44617e"/>
              <path d="M60 360 130 140 400 76 674 140 744 360 400 434Z" fill="url(#floorFill)" stroke="#536b87"/>
              <path d="M60 360 130 140 400 76 674 140 744 360 400 434Z" fill="url(#floorGrid)"/>
              <path d="M60 360 400 434 744 360V376L400 448 60 377Z" fill="#0b1321" stroke="#435971"/>
              <path d="M307 54 398 29 491 54 491 85 398 61 307 85Z" fill="#1a4561" stroke="#5f91ae"/>
              <path d="M327 67 398 48 471 67" fill="none" stroke="#9ac7d9" strokeWidth="2"/>
            </svg>}
            <button className="jt-desk jt-manager" aria-describedby={managerNote.task?"jt-task-note-manager":undefined} aria-label="Office Manager: give instructions" title={managerNote.task?managerNote.task.instruction:(live?"Talk to the Office Manager":"Talk to the Office Manager (demo)")} onClick={()=>{setTo("manager");input.current?.focus();}}>
              {bridgeFailed?<span className="jt-workstation" aria-hidden="true"><i></i><b>GM</b></span>:null}
              <span className="jt-desk-badge"><strong>Office Manager</strong><span className="jt-desk-short" aria-hidden="true">GM</span><small>{bridgeFailed?"Gives work to desks":"Talk to manager"}</small></span>
            </button>
            {managerNote.task&&<TaskCallout key={managerNote.task.id} recipient="manager" task={managerNote.task} extra={managerNote.extra}/>}
            {desks.map(d=>{
              const current=selectOfficeTask(work,d.id);
              const tasks=work.filter(item=>item.to===d.id&&item.stage!=="Done");
              const state=d.id==="est"&&autoRunning?"Working":live&&(!liveReady||d.id!=="est")?"Not linked":tasks.some(item=>item.stage==="Working")?"Working":tasks.some(item=>item.stage==="Needs review")?"Review":tasks.length?"Queued":"Idle";
              return <div className="jt-desk-slot" key={d.id}><button className={"jt-desk jt-desk-"+d.position} aria-describedby={current.task||(d.id==="est"&&autoRunning)?"jt-task-note-"+d.id:undefined} aria-label={d.name+" "+state+(live?" (live)":" (demo)")} aria-pressed={view==="tracker"&&filter===d.id} title={current.task?current.task.instruction:d.name+": "+state+(live?" (live)":" (demo)")} onClick={()=>openDesk(d.id)}>
                {bridgeFailed?<span className="jt-workstation" aria-hidden="true"><i></i><b>{d.short}</b></span>:null}
                <span className="jt-desk-badge"><strong>{d.name}</strong><span className="jt-desk-short" aria-hidden="true">{d.short}</span><small data-state={state}>{state}</small></span>
              </button>{d.id==="est"&&autoRunning?<AutoCallout detail={autoRunning.detail} startedAt={autoRunning.started_at}/>:current.task&&<TaskCallout key={current.task.id} recipient={d.id} task={current.task} extra={current.extra}/>}</div>;
            })}
          </div>
          </div>
        </div>
      </section>
      <div className="jt-summary" aria-label={live?"Live task progress":"Demo task progress"}>
        {(["Queued","Working","Needs review","Done"] as Stage[]).map(stage=>
          <div key={stage}>
            <small>{stage}{live?"":" (demo)"}</small><strong>{count(stage)}</strong>
          </div>
        )}
      </div>

    <section className="jt-chat" aria-labelledby="jt-chat-title">
      <header className="jt-chat-head"><div className="jt-chat-icon" aria-hidden="true">GM</div><div><p>INSTRUCTIONS & UPDATES</p><h2 id="jt-chat-title">Talk to the Office</h2></div></header>
      <details className="jt-chat-transcript">
        <summary>Conversation &amp; shortcuts{live?"":" (demo)"}</summary>
        <div className="jt-chat-history" ref={history} role="log" aria-label="Office conversation">
        {chat.map(m=><article className={"jt-bubble "+(m.speaker==="You"?"jt-owner":"")} key={m.id}><small>{m.speaker==="Office"?"Office Manager":m.speaker}</small><p>{m.text}</p></article>)}
        </div>
        <div className="jt-quick">{(live?["What needs my attention?","Check the saved estimate"]:["Demo task briefing","Check the drawing dimensions","Who missed a clock-out?"]).map(prompt=><button type="button" key={prompt} onClick={()=>{setTo("manager");setInstruction(prompt);input.current?.focus();}}>{prompt}</button>)}</div>
      </details>
      {chat.length>1&&<p className="jt-latest-message" role="status">{chat[chat.length-1].text}</p>}
      {live&&!liveReady&&<p className="jt-office-note" role="status">{liveQuery.isPending?"Connecting to saved estimate checks…":(liveQuery.error?.message??"Live checks unavailable.")} {!liveQuery.isPending&&<button type="button" className="jt-quiet" onClick={()=>liveQuery.refetch()}>Try again</button>}</p>}
      <form className={"jt-composer"+(live?" jt-live-composer":"")} onSubmit={submit}>
        <label>Send to<select value={to} onChange={e=>setTo(e.target.value as Recipient)}><option value="manager">Office Manager</option>{desks.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        {live&&(to==="manager"||to==="est")&&<label className="jt-live-job">Drawing job<select aria-label="Drawing job" value={selectedJob?.intakeId??""} onChange={e=>setSelectedJobId(e.target.value)}>
          <option value="">Select a saved estimate</option>{liveJobs.map(j=><option key={j.intakeId} value={j.intakeId}>{j.title}{j.location?" · "+j.location:""}</option>)}
        </select>{selectedJob&&<small>Revision: {selectedJob.revision}</small>}</label>}
        <label className="jt-composer-input">Instruction<textarea ref={input} rows={2} value={instruction} maxLength={1000} onChange={e=>setInstruction(e.target.value)} placeholder="Ask for an update or give the office a task…" /></label>
        <div className="jt-send"><small>{live?(to==="manager"||to==="est"?"Read-only saved estimate check · no orders or quotes":"This department is not connected yet"):"Demo only · nothing leaves this tab"}</small><button type="submit" disabled={!instruction.trim()||submitting||(live&&(!liveReady||(to!=="manager"&&to!=="est")))}>{submitting?"Sending…":"Send"}</button></div>
      </form>
    </section>
    </section>

    <section className="jt-right" aria-labelledby="jt-right-title">
      <header className="jt-center-head"><div><p>{view==="office"?"LIVE JOB RECORDS":live?"OFFICE WORKSPACE · LIVE":"OFFICE WORKSPACE · DEMO"}</p><h2 id="jt-right-title">{label(view)}</h2></div></header>
      {view==="office"&&(standalone?<p className="jt-office-note">Drawing jobs are available in the signed-in JobTracker.</p>:<AiOfficeJobs />)}
      {(view==="tracker"||view==="review")&&<section className="jt-list-panel" aria-label={label(view)}>
        <div className="jt-list-heading"><div><h2>{view==="review"?"Decisions waiting for you":"Track instructions"}</h2><p>{live?(view==="review"?"Review the read-only findings. Marking seen never approves a quote.":"Saved server task status and measured check progress."):(view==="review"?"Review a sample result here. No approval updates an operational record.":"Follow the owner and status of each sample task.")}</p></div>
          <label>Department<select value={filter} onChange={e=>setFilter(e.target.value as Recipient|"all")}><option value="all">All departments</option><option value="manager">Office Manager</option>{desks.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        </div>
        {shown.length===0&&<p className="jt-empty">{live?(filter!=="all"&&filter!=="est"&&filter!=="manager"?"This department is not connected yet.":liveReady?"No live checks in this view.":"Live checks unavailable."):"No demo tasks in this view."}</p>}
        {shown.map(item=><article className={"jt-task "+(focusWork===item.id?"jt-task-focus":"")} key={item.id} data-task={item.id}>
          <div className="jt-task-meta"><small>#{item.id} · {deskName(item.to)}</small><b data-state={item.stage}>{item.stage}</b></div>
          <h3>{item.instruction}</h3>
          {live&&<>
            <p>{item.jobTitle} · {item.revision}</p>
            <p><strong>{item.progressDone??0}/{item.progressTotal??3} checks completed</strong>{item.stage==="Done"?" · Seen":""}</p>
            {item.result&&<details className="jt-check-result" open={item.stage!=="Done"}><summary>{item.stage==="Done"?"Saved check findings":"Saved check findings · "+(item.progressDone??0)+"/3"}</summary><p><strong>{item.result.summary}</strong></p>
              {item.result.exVatPence!==undefined&&<p>Saved direct cost {item.result.directPence!==undefined?money(item.result.directPence):"Not recorded"} · ex VAT {money(item.result.exVatPence)}{item.result.totalPence!=null?" · incl. illustrative VAT "+money(item.result.totalPence):""}</p>}
              {item.result.checks?.map(check=><p key={check.title}><b>{check.outcome==="verified"?"✓":"Review"} {check.title}:</b> {check.detail}</p>)}
              {!!item.result.attention?.length&&<ul>{item.result.attention.map((finding,index)=><li key={index}>{finding}</li>)}</ul>}
              <p><a href={"/upload?drawing="+encodeURIComponent(item.intakeId??"")}>Open drawing review</a></p>
            </details>}
            {item.stage==="Needs review"&&<button className="jt-quiet" disabled={reviewBusy!==null} onClick={()=>void acknowledgeLive(item)}>Mark check seen</button>}
          </>}
          {!live&&item.stage==="Triage"&&<label>Assign department<select aria-label={"Assign department for task "+item.id} value="" onChange={event=>{
            const value=event.target.value as Desk;
            if(!value)return;
            const now=Date.now();
            setWork(old=>old.map(row=>row.id===item.id?{...transitionOfficeTask(row,"Queued",now),to:value}:row));
            post("Office","Demo task #"+item.id+" assigned to "+deskName(value)+".");
          }}><option value="">Choose a department</option>{desks.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>}
          {!live&&item.stage==="Needs review"&&<p>Demo result only. Confirm against the original evidence before using it.</p>}
          {!live&&item.stage==="Queued"&&<button className="jt-quiet" onClick={()=>advance(item,"Working")}>Simulate start</button>}
          {!live&&item.stage==="Working"&&<button className="jt-quiet" onClick={()=>advance(item,"Needs review")}>Simulate result for review</button>}
          {!live&&item.stage==="Needs review"&&<div className="jt-task-actions"><button className="jt-quiet" onClick={()=>advance(item,"Done")}>Mark sample reviewed</button><button className="jt-quiet" onClick={()=>advance(item,"Queued")}>Return to desk</button></div>}
        </article>)}
      </section>}
      {view==="checks"&&<section className="jt-list-panel" aria-label="Proposed schedules"><div className="jt-list-heading"><div><h2>Planned checks</h2><p>No recurring schedules are enabled here. The live estimating check runs when you give an instruction.</p></div></div>
        {desks.map(d=><article key={d.id} className="jt-task"><div className="jt-task-meta"><small>{d.source}</small><b>{live?(d.id==="est"?"On demand":"Not connected"):(paused[d.id]?"Paused (demo)":"Proposed")}</b></div><h3>{d.name}</h3><p>{d.cadence} · No runs yet</p>{!live&&<button className="jt-quiet" aria-label={(paused[d.id]?"Resume ":"Pause ")+d.name+" sample check"} onClick={()=>setPaused(old=>({...old,[d.id]:!old[d.id]}))}>{paused[d.id]?"Resume demo":"Pause demo"}</button>}</article>)}
      </section>}
    </section>
  </main>;
}
