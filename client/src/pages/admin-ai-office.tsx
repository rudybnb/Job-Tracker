import { useEffect, useRef, useState, type FormEvent } from "react";
import "./admin-ai-office.css";
import AiOfficeJobs from "./ai-office-jobs";
import bridgeArtwork from "./assets/ai-office-bridge.webp";
import { officeTaskNote, selectOfficeTask, transitionOfficeTask, type OfficeStage, type TimedOfficeWork } from "@shared/ai-office-task-note";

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
type Work = TimedOfficeWork<Recipient>;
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

function TaskCallout({ recipient, task, extra }: {recipient: Recipient; task:Work; extra:number}) {
  const [now,setNow]=useState(()=>Date.now());
  useEffect(()=>{
    setNow(Date.now());
    if(task.stage==="Needs review"||task.stage==="Done"||task.stageSince===undefined)return;
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[task.id,task.stage,task.stageSince]);
  const note=officeTaskNote(task,now);
  return <div id={"jt-task-note-"+recipient} className={"jt-task-note jt-note-"+recipient} data-stage={task.stage} data-task-id={task.id}>
    <div className="jt-note-handwriting" aria-hidden="true" title={task.instruction}><span>{note.text}</span>{extra>0&&<sup aria-label={extra+" more open tasks"}>+{extra}</sup>}</div>
    <div className="jt-note-meta" aria-hidden="true" title={note.label+" (demo; stage indicator, not a completion percentage)"}>
      <span className="jt-note-duration">{note.duration}</span>
      <span className="jt-note-progress" role="img" aria-label={note.label}>{[1,2,3].map(n=><i key={n} data-filled={n<=note.step}/>)}</span><span className="jt-note-stage-count">{note.step}/3</span>
    </div>
    <svg className="jt-note-arrow" viewBox="0 0 44 24" aria-hidden="true"><path d="M3 2 Q15 17 38 19 M30 13 L38 19 L29 22" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
    <span className="jt-note-sr">Demo task: {task.instruction}. {task.stage}. {note.duration}. {note.label}.{extra>0?" "+extra+" more open tasks.":""}</span>
  </div>;
}

export default function AdminAiOffice({standalone=false}:{standalone?:boolean}={}) {
  const [view,setView]=useState<View>("office");
  const [bridgeFailed,setBridgeFailed]=useState(false);
  const [to,setTo]=useState<Recipient>("manager");
  const [filter,setFilter]=useState<Recipient|"all">("all");
  const [instruction,setInstruction]=useState("");
  const [work,setWork]=useState<Work[]>(()=>initial.map(item=>item.stage==="Queued"?{...item,stageSince:Date.now()}:item));
  const [paused,setPaused]=useState<Partial<Record<Desk,boolean>>>({});
  const [focusWork,setFocusWork]=useState<number|null>(null);
  const [chat,setChat]=useState<Chat[]>([{id:0,speaker:"Office",text:"Tell me what needs doing or choose a department. This is an offline demo: you can follow a task from instruction to review without changing any job records."}]);
  const seq=useRef(2);
  const messageId=useRef(0);
  const history=useRef<HTMLDivElement>(null);
  const input=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{if(history.current) history.current.scrollTop=history.current.scrollHeight;},[chat]);
  const count=(stage:Stage)=>work.filter(item=>item.stage===stage).length;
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
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value=instruction.trim();
    if(!value||value.length>1000)return;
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
          <span className="jt-navdot" aria-hidden="true">{key==="office"?"◈":key==="tracker"?"▤":key==="review"?"✓":"◷"}</span><span>{labels[key]}</span>{key==="tracker"||key==="review"?<b>{key==="tracker"?active:count("Needs review")}</b>:null}
        </button>)}
        <p>DEPARTMENTS</p>
        {desks.map(d=><button key={d.id} aria-pressed={view==="tracker"&&filter===d.id} onClick={()=>openDesk(d.id)}><span className="jt-navdot">{d.short.slice(0,1)}</span><span>{d.name}</span></button>)}
      </div>
      <div className="jt-side-bottom"><span className="jt-demo">● INSTRUCTIONS: DEMO</span>{!standalone&&<a href="/admin">Back to JobTracker</a>}</div>
    </aside>

    <section className="jt-centre" aria-labelledby="jt-center-title">
      <header className="jt-center-head"><div><p>SCULPT PROJECTS / JOBTRACKER</p><h1 id="jt-center-title">Office floor</h1></div></header>
      <section className="jt-office-map" aria-label="Office floor (demo)">
          <div className="jt-map-panel">
          <header><div><h2>Construction AI Office</h2><p>Choose an agent on the command bridge to see their work. Activity is simulated until live agents are connected.</p></div><span className="jt-pill">Demo activity</span></header>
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
            <button className="jt-desk jt-manager" aria-describedby={managerNote.task?"jt-task-note-manager":undefined} aria-label="Office Manager: give instructions" title={managerNote.task?managerNote.task.instruction:"Talk to the Office Manager (demo)"} onClick={()=>{setTo("manager");input.current?.focus();}}>
              {bridgeFailed?<span className="jt-workstation" aria-hidden="true"><i></i><b>GM</b></span>:null}
              <span className="jt-desk-badge"><strong>Office Manager</strong><span className="jt-desk-short" aria-hidden="true">GM</span><small>{bridgeFailed?"Gives work to desks":"Talk to manager"}</small></span>
            </button>
            {managerNote.task&&<TaskCallout key={managerNote.task.id} recipient="manager" task={managerNote.task} extra={managerNote.extra}/>}
            {desks.map(d=>{
              const current=selectOfficeTask(work,d.id);
              const tasks=work.filter(item=>item.to===d.id&&item.stage!=="Done");
              const state=tasks.some(item=>item.stage==="Working")?"Working":tasks.some(item=>item.stage==="Needs review")?"Review":tasks.length?"Queued":"Idle";
              return <div className="jt-desk-slot" key={d.id}><button className={"jt-desk jt-desk-"+d.position} aria-describedby={current.task?"jt-task-note-"+d.id:undefined} aria-label={d.name+" "+state+" (demo)"} aria-pressed={view==="tracker"&&filter===d.id} title={current.task?current.task.instruction:d.name+": "+state+" (demo)"} onClick={()=>openDesk(d.id)}>
                {bridgeFailed?<span className="jt-workstation" aria-hidden="true"><i></i><b>{d.short}</b></span>:null}
                <span className="jt-desk-badge"><strong>{d.name}</strong><span className="jt-desk-short" aria-hidden="true">{d.short}</span><small data-state={state}>{state}</small></span>
              </button>{current.task&&<TaskCallout key={current.task.id} recipient={d.id} task={current.task} extra={current.extra}/>}</div>;
            })}
          </div>
          </div>
        </div>
      </section>
      <div className="jt-summary" aria-label="Demo task progress">
        {(["Queued","Working","Needs review","Done"] as Stage[]).map(stage=>
          <div key={stage}>
            <small>{stage} (demo)</small><strong>{count(stage)}</strong>
          </div>
        )}
      </div>

    <section className="jt-chat" aria-labelledby="jt-chat-title">
      <header className="jt-chat-head"><div className="jt-chat-icon" aria-hidden="true">GM</div><div><p>INSTRUCTIONS & UPDATES</p><h2 id="jt-chat-title">Talk to the Office</h2></div></header>
      <details className="jt-chat-transcript">
        <summary>Conversation &amp; shortcuts (demo)</summary>
        <div className="jt-chat-history" ref={history} role="log" aria-label="Office conversation">
        {chat.map(m=><article className={"jt-bubble "+(m.speaker==="You"?"jt-owner":"")} key={m.id}><small>{m.speaker==="Office"?"Office Manager":m.speaker}</small><p>{m.text}</p></article>)}
        </div>
        <div className="jt-quick">{["Demo task briefing","Check the drawing dimensions","Who missed a clock-out?"].map(prompt=><button type="button" key={prompt} onClick={()=>{setTo("manager");setInstruction(prompt);input.current?.focus();}}>{prompt}</button>)}</div>
      </details>
      {chat.length>1&&<p className="jt-latest-message" role="status">{chat[chat.length-1].text}</p>}
      <form className="jt-composer" onSubmit={submit}>
        <label>Send to<select value={to} onChange={e=>setTo(e.target.value as Recipient)}><option value="manager">Office Manager</option>{desks.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <label className="jt-composer-input">Instruction<textarea ref={input} rows={2} value={instruction} maxLength={1000} onChange={e=>setInstruction(e.target.value)} placeholder="Ask for an update or give the office a task…" /></label>
        <div className="jt-send"><small>Demo only · nothing leaves this tab</small><button type="submit" disabled={!instruction.trim()}>Send</button></div>
      </form>
    </section>
    </section>

    <section className="jt-right" aria-labelledby="jt-right-title">
      <header className="jt-center-head"><div><p>{view==="office"?"LIVE JOB RECORDS":"OFFICE WORKSPACE · DEMO"}</p><h2 id="jt-right-title">{labels[view]}</h2></div></header>
      {view==="office"&&(standalone?<p className="jt-office-note">Drawing jobs are available in the signed-in JobTracker.</p>:<AiOfficeJobs />)}
      {(view==="tracker"||view==="review")&&<section className="jt-list-panel" aria-label={labels[view]}>
        <div className="jt-list-heading"><div><h2>{view==="review"?"Decisions waiting for you":"Track instructions"}</h2><p>{view==="review"?"Review a sample result here. No approval updates an operational record.":"Follow the owner and status of each sample task."}</p></div>
          <label>Department<select value={filter} onChange={e=>setFilter(e.target.value as Recipient|"all")}><option value="all">All departments</option><option value="manager">Office Manager</option>{desks.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        </div>
        {shown.length===0&&<p className="jt-empty">No demo tasks in this view.</p>}
        {shown.map(item=><article className={"jt-task "+(focusWork===item.id?"jt-task-focus":"")} key={item.id} data-task={item.id}>
          <div className="jt-task-meta"><small>#{item.id} · {deskName(item.to)}</small><b data-state={item.stage}>{item.stage}</b></div>
          <h3>{item.instruction}</h3>
          {item.stage==="Triage"&&<label>Assign department<select aria-label={"Assign department for task "+item.id} value="" onChange={event=>{
            const value=event.target.value as Desk;
            if(!value)return;
            const now=Date.now();
            setWork(old=>old.map(row=>row.id===item.id?{...transitionOfficeTask(row,"Queued",now),to:value}:row));
            post("Office","Demo task #"+item.id+" assigned to "+deskName(value)+".");
          }}><option value="">Choose a department</option>{desks.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>}
          {item.stage==="Needs review"&&<p>Demo result only. Confirm against the original evidence before using it.</p>}
          {item.stage==="Queued"&&<button className="jt-quiet" onClick={()=>advance(item,"Working")}>Simulate start</button>}
          {item.stage==="Working"&&<button className="jt-quiet" onClick={()=>advance(item,"Needs review")}>Simulate result for review</button>}
          {item.stage==="Needs review"&&<div className="jt-task-actions"><button className="jt-quiet" onClick={()=>advance(item,"Done")}>Mark sample reviewed</button><button className="jt-quiet" onClick={()=>advance(item,"Queued")}>Return to desk</button></div>}
        </article>)}
      </section>}
      {view==="checks"&&<section className="jt-list-panel" aria-label="Proposed schedules"><div className="jt-list-heading"><div><h2>Planned checks</h2><p>No live scheduler is connected. Last run and next run will appear once checks are connected.</p></div></div>
        {desks.map(d=><article key={d.id} className="jt-task"><div className="jt-task-meta"><small>{d.source}</small><b>{paused[d.id]?"Paused (demo)":"Proposed"}</b></div><h3>{d.name}</h3><p>{d.cadence} · No runs yet</p><button className="jt-quiet" aria-label={(paused[d.id]?"Resume ":"Pause ")+d.name+" sample check"} onClick={()=>setPaused(old=>({...old,[d.id]:!old[d.id]}))}>{paused[d.id]?"Resume demo":"Pause demo"}</button></article>)}
      </section>}
    </section>
  </main>;
}
