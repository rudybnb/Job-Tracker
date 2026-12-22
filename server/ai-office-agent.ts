import { createHash, randomUUID } from "node:crypto";
import type { Sql } from "postgres";
import { workingEstimateSchema, drawingFileHash } from "../shared/working-estimate";
import type { EstimateCheckRequest, LiveOfficeState, LiveOfficeTask, OfficeCheckFinding, OfficeCheckResult } from "../shared/ai-office-live";

const MAX_PDF=15*1024*1024;
const MAX_PACK=50*1024*1024;
export class OfficeAgentError extends Error {
  constructor(message:string, readonly statusCode=400) { super(message); }
}
type ClaimedTask={id:number; drawing_intake_id:string; working_estimate_id:number; estimate_revision:string; claim_id:string};
type Snapshot={id:number;revision:string;file_hashes:string[];estimate:unknown;matches:boolean;status:string;quote_count:number};
type RawTask=Record<string,any>;

function mapTask(r:RawTask):LiveOfficeTask {
  const start=r.started_at ? new Date(r.started_at).getTime():undefined;
  const finish=r.finished_at ? new Date(r.finished_at).getTime():undefined;
  return {id:r.id,to:"est",instruction:r.instruction,stage:r.stage,stageSince:new Date(r.stage_since).getTime(),
    lastRunMs:start!==undefined&&finish!==undefined?Math.max(0,finish-start):undefined,
    progressDone:r.progress_done,progressTotal:r.progress_total,intakeId:r.drawing_intake_id,
    revision:r.estimate_revision,jobTitle:r.job_title??"Saved drawing job",result:r.result??null};
}
export class PostgresOfficeAgent {
  constructor(private readonly sql:Sql) {}
  async ready() {
    const [r]=await this.sql`SELECT to_regclass('public.ai_office_task') IS NOT NULL AS ready`;
    return r?.ready===true;
  }
  async state():Promise<LiveOfficeState> {
    const jobs=await this.sql`
      SELECT d.id AS intake_id, j.title, j.location, w.revision, w.estimate
      FROM drawing_intake d JOIN jobs j ON j.id=d.job_id
      JOIN LATERAL (SELECT revision, estimate, file_hashes FROM drawing_working_estimate WHERE drawing_intake_id=d.id ORDER BY id DESC LIMIT 1) w ON true
      WHERE w.file_hashes=(SELECT array_agg(h.hash ORDER BY h.hash) FROM (
        SELECT d.source_hash::text AS hash UNION ALL SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id=d.id
      ) h)
      ORDER BY d.created_at DESC LIMIT 200
    `;
    const tasks=await this.sql`
      SELECT t.*,j.title AS job_title FROM ai_office_task t
      JOIN drawing_intake d ON d.id=t.drawing_intake_id JOIN jobs j ON j.id=d.job_id
      ORDER BY (t.stage='Done'), t.id DESC LIMIT 200
    `;
    return {
      available:true,serverNow:Date.now(),
      jobs:jobs.filter(r=>workingEstimateSchema.safeParse(r.estimate).success).map(r=>({intakeId:r.intake_id,title:r.title,location:r.location??null,revision:r.revision})),
      tasks:tasks.map(mapTask),
    };
  }
  async enqueue(body:EstimateCheckRequest, actor:string):Promise<{id:number;reused:boolean}> {
    return this.sql.begin(async tx=>{
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${body.intakeId}, 0))`;
      const [retry]=await tx`SELECT id,drawing_intake_id,estimate_revision,instruction,created_by FROM ai_office_task WHERE request_id=${body.requestId}`;
      if(retry) {
        if(retry.drawing_intake_id!==body.intakeId||retry.estimate_revision!==body.revision||retry.instruction!==body.instruction||retry.created_by!==actor)
          throw new OfficeAgentError("That request ID belongs to a different task.",409);
        return {id:retry.id,reused:true};
      }
      const [snapshot]=await tx`
        SELECT w.id,w.revision,w.estimate,w.file_hashes=(SELECT array_agg(h.hash ORDER BY h.hash) FROM (
          SELECT d.source_hash::text AS hash UNION ALL SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id=d.id
        ) h) AS matches
        FROM drawing_intake d JOIN LATERAL (SELECT id,revision,estimate,file_hashes FROM drawing_working_estimate WHERE drawing_intake_id=d.id ORDER BY id DESC LIMIT 1) w ON true
        WHERE d.id=${body.intakeId}
      `;
      if(!snapshot||snapshot.revision!==body.revision||!snapshot.matches||!workingEstimateSchema.safeParse(snapshot.estimate).success)
        throw new OfficeAgentError("Select the current saved working estimate again. No check was queued.",409);
      const [open]=await tx`SELECT id FROM ai_office_task WHERE working_estimate_id=${snapshot.id} AND stage IN ('Queued','Working') ORDER BY id LIMIT 1`;
      if(open)return {id:open.id,reused:true};
      const [created]=await tx`INSERT INTO ai_office_task(request_id,drawing_intake_id,working_estimate_id,estimate_revision,instruction,created_by)
        VALUES (${body.requestId},${body.intakeId},${snapshot.id},${body.revision},${body.instruction},${actor}) RETURNING id`;
      return {id:created.id,reused:false};
    });
  }
  async acknowledge(id:number, actor:string) {
    const [row]=await this.sql`UPDATE ai_office_task SET stage='Done',stage_since=now(),reviewed_at=now(),reviewed_by=${actor},updated_at=now()
      WHERE id=${id} AND stage='Needs review' RETURNING id`;
    if(!row)throw new OfficeAgentError("Only a finished check awaiting review can be marked seen.",409);
    return {id:row.id};
  }
  async claim():Promise<ClaimedTask|undefined> {
    return this.sql.begin(async tx=>{
      // A crashed worker never leaves a task appearing to run indefinitely.
      await tx`UPDATE ai_office_task SET stage='Needs review',stage_since=now(),finished_at=now(),claim_id=NULL,lease_until=NULL,updated_at=now(),
        result=coalesce(result,jsonb_build_object('checks','[]'::jsonb,'revision',estimate_revision)) || jsonb_build_object('summary','Check interrupted before completion. Review and submit a fresh check.','attention',coalesce(result->'attention','[]'::jsonb)||jsonb_build_array('The worker stopped before all checks were finished.'))
        WHERE stage='Working' AND lease_until < now()`;
      const [queued]=await tx`SELECT id FROM ai_office_task WHERE stage='Queued' ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1`;
      if(!queued)return undefined;
      const claim=randomUUID();
      const [r]=await tx`UPDATE ai_office_task SET stage='Working',stage_since=now(),started_at=now(),claim_id=${claim},lease_until=now()+interval '2 minutes',updated_at=now()
        WHERE id=${queued.id} AND stage='Queued' RETURNING id,drawing_intake_id,working_estimate_id,estimate_revision,claim_id`;
      return r as ClaimedTask|undefined;
    });
  }
  async snapshot(task:ClaimedTask):Promise<Snapshot|undefined> {
    const [r]=await this.sql`
      SELECT w.id,w.revision,w.file_hashes,w.estimate,d.status,
        (SELECT count(*)::int FROM budget_quote_version WHERE drawing_intake_id=d.id) AS quote_count,
        w.file_hashes=(SELECT array_agg(h.hash ORDER BY h.hash) FROM (
          SELECT d.source_hash::text AS hash UNION ALL SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id=d.id
        ) h) AS matches
      FROM drawing_intake d JOIN drawing_working_estimate w ON w.drawing_intake_id=d.id
      WHERE d.id=${task.drawing_intake_id} AND w.id=${task.working_estimate_id}
        AND w.id=(SELECT max(id) FROM drawing_working_estimate WHERE drawing_intake_id=d.id)
        AND w.revision=${task.estimate_revision}
    `;
    return r as Snapshot|undefined;
  }
  async drawingPack(task:ClaimedTask, snapshot:Snapshot):Promise<OfficeCheckFinding> {
    const rows=await this.sql`
      SELECT 1 AS position,source_hash::text AS hash,file_size,original_filename FROM drawing_intake WHERE id=${task.drawing_intake_id}
      UNION ALL SELECT position,source_hash::text,file_size,original_filename FROM drawing_intake_file WHERE drawing_intake_id=${task.drawing_intake_id}
      ORDER BY position
    `;
    const expected=[...snapshot.file_hashes].sort();
    const observed=rows.map(r=>r.hash).sort();
    if(!snapshot.matches||rows.length<1||rows.length>10||expected.length!==rows.length||expected.some((h,i)=>h!==observed[i]||!drawingFileHash.safeParse(h).success)
       ||rows.some(r=>!Number.isSafeInteger(r.file_size)||r.file_size<5||r.file_size>MAX_PDF)||rows.reduce((n,r)=>n+r.file_size,0)>MAX_PACK)
      return {title:"Drawing pack",outcome:"attention",detail:"The retained drawing pack does not match the selected estimate or the supported file limits."};
    // Read and hash the retained bytes, one PDF at a time. No PDF is sent externally.
    for(const r of rows) {
      const [file]=r.position===1 ? await this.sql`SELECT original_file_base64 FROM drawing_intake WHERE id=${task.drawing_intake_id} AND octet_length(original_file_base64)<=${Math.ceil(MAX_PDF/3)*4}`
        : await this.sql`SELECT original_file_base64 FROM drawing_intake_file WHERE drawing_intake_id=${task.drawing_intake_id} AND position=${r.position} AND octet_length(original_file_base64)<=${Math.ceil(MAX_PDF/3)*4}`;
      if(!file)return {title:"Drawing pack",outcome:"attention",detail:"A retained PDF is missing or exceeds the supported size."};
      const bytes=Buffer.from(file.original_file_base64,"base64");
      if(bytes.length!==r.file_size||bytes.subarray(0,5).toString("ascii")!=="%PDF-"||createHash("sha256").update(bytes).digest("hex")!==r.hash)
        return {title:"Drawing pack",outcome:"attention",detail:"At least one retained PDF failed its size, format or fingerprint check."};
    }
    return {title:"Drawing pack",outcome:"verified",detail:`${rows.length} retained PDF file(s) verified against the exact saved estimate fingerprints. This verifies file identity, not dimensions.`};
  }
  async reportCheck(task:ClaimedTask):Promise<OfficeCheckFinding> {
    const [r]=await this.sql`SELECT sha256,pdf FROM drawing_working_estimate_report WHERE working_estimate_id=${task.working_estimate_id} AND octet_length(pdf)<=${MAX_PDF}`;
    if(!r)return {title:"Private buying schedule",outcome:"attention",detail:"No valid private report is attached to this exact estimate revision."};
    const bytes=Buffer.from(r.pdf);
    if(bytes.length<5||bytes.subarray(0,5).toString("ascii")!=="%PDF-"||createHash("sha256").update(bytes).digest("hex")!==r.sha256)
      return {title:"Private buying schedule",outcome:"attention",detail:"The attached report failed its PDF or fingerprint check."};
    return {title:"Private buying schedule",outcome:"verified",detail:`Attached private PDF verified (${bytes.length.toLocaleString("en-GB")} bytes). Individual buying quantities and current supplier rates are not independently certified by this check.`};
  }
  async progress(task:ClaimedTask,result:OfficeCheckResult) {
    const [row]=await this.sql`UPDATE ai_office_task SET progress_done=${result.checks.length},result=(${JSON.stringify(result)}::text)::jsonb,
      lease_until=now()+interval '2 minutes',updated_at=now() WHERE id=${task.id} AND claim_id=${task.claim_id} AND stage='Working'
      RETURNING id`;
    if(!row)throw new OfficeAgentError("The check no longer has its worker lease.",409);
  }
  async finish(task:ClaimedTask,result:OfficeCheckResult) {
    // Recheck current revision while holding a shared lock against estimate-link writes.
    return this.sql.begin(async tx=>{
      await tx`SELECT id FROM drawing_intake WHERE id=${task.drawing_intake_id} FOR SHARE`;
      const [row]=await tx`
        SELECT w.id,w.file_hashes=(SELECT array_agg(h.hash ORDER BY h.hash) FROM (
          SELECT d.source_hash::text AS hash UNION ALL SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id=d.id
        ) h) AS matches FROM drawing_intake d JOIN LATERAL (SELECT id,file_hashes FROM drawing_working_estimate WHERE drawing_intake_id=d.id ORDER BY id DESC LIMIT 1) w ON true
        WHERE d.id=${task.drawing_intake_id}`;
      if(!row||row.id!==task.working_estimate_id||!row.matches){
        result={...result,summary:"The drawing pack or estimate revision changed; these results are not current.",attention:[...result.attention,"Run a new check on the current estimate."]};
      }
      await tx`UPDATE ai_office_task SET stage='Needs review',stage_since=now(),finished_at=now(),claim_id=NULL,lease_until=NULL,updated_at=now(),
        result=(${JSON.stringify(result)}::text)::jsonb,progress_done=${result.checks.length}
        WHERE id=${task.id} AND claim_id=${task.claim_id} AND stage='Working'`;
    });
  }
  async runOne():Promise<boolean> {
    const task=await this.claim();if(!task)return false;
    const result:OfficeCheckResult={summary:"Read-only saved estimate check in progress.",checks:[],attention:[],revision:task.estimate_revision};
    try{
      const snapshot=await this.snapshot(task);
      if(!snapshot||!snapshot.matches) {
        result.summary="The saved estimate is no longer current. No estimate check was performed.";
        result.attention.push("Select the current drawing pack and estimate revision.");
      } else {
        const pack=await this.drawingPack(task,snapshot);
        result.checks.push(pack);await this.progress(task,result);
        if(pack.outcome==="attention") {
          result.summary="The drawing pack could not be verified; pricing checks stopped.";result.attention.push(pack.detail);
        } else {
          const parsed=workingEstimateSchema.safeParse(snapshot.estimate);
          const figures=parsed.success;
          result.checks.push({title:"Estimate arithmetic",outcome:figures?"verified":"attention",
            detail:figures?"Build cost, markup, four phases and VAT reconcile exactly. Options remain outside the base estimate.":"Saved estimate values or phase totals do not reconcile."});
          if(parsed.success){
            result.directPence=parsed.data.buildCost;result.exVatPence=parsed.data.exVat;result.totalPence=parsed.data.totalWithIllustrativeVat;
            result.attention.push(parsed.data.nextCheck);
            for(const [kind,check] of Object.entries(parsed.data.drawingChecks))if(["partial","pending","missing"].includes(check.status))
              result.attention.push(kind+": "+check.evidence);
          } else result.attention.push("Reconcile the working estimate before using its price.");
          await this.progress(task,result);
          const report=await this.reportCheck(task);result.checks.push(report);
          if(report.outcome==="attention")result.attention.push(report.detail);
          await this.progress(task,result);
          result.summary="Saved-record checks completed. Measurements, delivered supplier rates and the final client quote still need review.";
          result.attention.push(`Drawing status: ${snapshot.status}. Recorded quote versions: ${snapshot.quote_count}. No quote, purchase or assignment changed.`);
        }
      }
    }catch{
      result.summary="The read-only check was interrupted; the completed checks are retained.";
      result.attention.push("Review the saved job and run a new check if needed.");
    }
    await this.finish(task,result);return true;
  }
}

/** Single in-process worker on the existing Render service, no extra paid service.
 * Database claims survive tab closure; bounded read-only checks never send external communications. */
export function createOfficeWorker(repository:Pick<PostgresOfficeAgent,"ready"|"runOne">){
  let timer:ReturnType<typeof setInterval>|undefined;let busy=false;let enabled=false;let started=false;
  async function tick(){
    if(!started||busy)return;
    busy=true;try{if(!enabled)enabled=await repository.ready();if(enabled)await repository.runOne();}catch{console.warn("AI Office check worker could not process a task.");}finally{busy=false;}
  }
  return {
    async start(){
      if(started)return;
      started=true;timer=setInterval(()=>void tick(),5000);timer.unref();await tick();
    },
    kick(){void tick();},
    stop(){started=false;enabled=false;if(timer)clearInterval(timer);}
  };
}
