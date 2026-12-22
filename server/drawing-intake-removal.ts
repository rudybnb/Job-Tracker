import { createHash, randomUUID } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { createUnresolvedDrawingAnalysis } from "@shared/drawing-workflow";
import { DrawingWorkflowError } from "./drawing-workflow-repository";

type Tx = TransactionSql;
const blank = JSON.stringify(createUnresolvedDrawingAnalysis());

// This path is only for accidental, unpriced drawing drafts. Jobs with operational,
// commercial or approved drawing records must go through a separate archival workflow.
async function lockDraft(tx: Tx, id: string, jobId: string, allowEmptyAssigned=false, archiveTakeoffHash?:string) {
  const [d] = await tx`SELECT *, analysis = (${blank}::text)::jsonb AS untouched FROM drawing_intake WHERE id=${id} FOR UPDATE`;
  if (!d || d.job_id !== jobId) throw new DrawingWorkflowError("Drawing draft not found.", 404);
  const [job] = await tx`SELECT * FROM jobs WHERE id=${jobId} FOR UPDATE`;
  if (!job || job.external_source !== "PDF_DRAWING" || (job.status !== "pending" && !(allowEmptyAssigned && job.status === "assigned")) ||
      job.client_id || job.contractor_id || job.upload_id || job.quoted_amount || job.financial_summary || job.budget_ledger ||
      job.external_job_key || job.external_manifest_path || job.phases || job.phase_task_data ||
      d.status !== "REVIEW_REQUIRED" || d.approved_at || d.accepted_at || d.converted_at) {
    throw new DrawingWorkflowError("This is no longer an unused draft. Keep the existing job history.", 409);
  }
  const [history] = await tx`SELECT
      EXISTS(SELECT 1 FROM drawing_working_estimate WHERE drawing_intake_id=${id}) AS priced,
      EXISTS(SELECT 1 FROM budget_quote_version WHERE drawing_intake_id=${id} OR job_id=${jobId}) AS quoted,
      EXISTS(SELECT 1 FROM ai_office_task WHERE drawing_intake_id=${id}) AS tasked`;
  const [autoTable]=await tx`SELECT to_regclass('public.automated_takeoff') IS NOT NULL AS present`;
  const [automatic]=autoTable.present?await tx`SELECT stage, result IS NOT NULL AS has_result, encode(sha256(convert_to(result::text,'UTF8')),'hex') AS result_hash FROM automated_takeoff WHERE intake_ref=${id} FOR UPDATE`:[];
  const archivedTest=!!archiveTakeoffHash&&automatic?.stage==='Needs review'&&automatic.result_hash===archiveTakeoffHash;
  if(archiveTakeoffHash&&!archivedTest)throw new DrawingWorkflowError("Approved test result changed. Nothing removed.",409);
  if (history.priced || history.quoted || history.tasked || (automatic && (automatic.has_result||automatic.stage==='Working') && !archivedTest))
    throw new DrawingWorkflowError("This draft has an estimate, quote or office task. Its history must be retained.", 409);
  return { d, job };
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function identifier(s: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new DrawingWorkflowError("Unexpected job dependency. Nothing removed.", 409);
  return '"' + s + '"';
}

// Snapshot entire pre-change pack (including first sheet and original import metadata)
// as individual rows, in the same transaction as removal. Nothing public is exposed.
async function archivePack(tx: Tx, operation: string, jobId: string, id: string, sourceId: string, actor: string) {
  await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
      SELECT ${operation},${jobId},${actor},'drawing_intake',to_jsonb(d) FROM drawing_intake d WHERE id=${id}`;
  await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
      SELECT ${operation},${jobId},${actor},'drawing_intake_file',to_jsonb(f) FROM drawing_intake_file f WHERE drawing_intake_id=${id}`;
  await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
      SELECT ${operation},${jobId},${actor},'project_source_import',to_jsonb(s) FROM project_source_import s WHERE id=${sourceId} AND job_id=${jobId}`;
}

export async function removeDrawingSheet(sql: Sql, id: string, jobId: string, position: number, expectedHash: string, actor: string) {
  return sql.begin(async tx => {
    const {d,job} = await lockDraft(tx,id,jobId);
    if (!d.untouched) throw new DrawingWorkflowError("The drawing has been reviewed. Remove the draft only if it is unwanted; otherwise retain these sheets for a reviewed revision.",409);
    const extras = await tx`SELECT * FROM drawing_intake_file WHERE drawing_intake_id=${id} ORDER BY position FOR UPDATE`;
    const all = [{position:1, original_filename:d.original_filename, mime_type:d.mime_type, file_size:d.file_size, source_hash:d.source_hash, original_file_base64:d.original_file_base64},...extras];
    const selected=all.find(f=>f.position===position);
    if(!selected || selected.source_hash!==expectedHash)throw new DrawingWorkflowError("The drawing list changed. Refresh before removing a sheet.",409);
    if(all.length===1)throw new DrawingWorkflowError("Keep at least one drawing, or remove this unused draft job instead.",409);
    const remaining=all.filter(f=>f.position!==position),first=remaining[0];
    const packHash=hash(JSON.stringify(remaining.map(f=>f.source_hash).sort()));
    const packKey=hash(JSON.stringify([job.title.trim().toLowerCase(),job.location.trim().toLowerCase(),(job.client_name??"").trim().toLowerCase(),packHash]));
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${packKey},0))`;
    const [prior]=await tx`SELECT id FROM drawing_intake WHERE pack_key=${packKey} AND id<>${id}`;
    if(prior)throw new DrawingWorkflowError("That corrected pack already exists as another draft. Remove the unwanted draft instead.",409);
    const [source]=await tx`SELECT * FROM project_source_import WHERE id=${d.source_import_id} AND job_id=${jobId} AND status='RECEIVED' AND review_status='UNRESOLVED' FOR UPDATE`;
    if(!source)throw new DrawingWorkflowError("Source import has already been reviewed.",409);
    const op=randomUUID();
    await archivePack(tx,op,jobId,id,d.source_import_id,actor);
    await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
      SELECT ${op},${jobId},${actor},'jobs',to_jsonb(j) FROM jobs j WHERE id=${jobId}`;
    // The source-import evidence trigger forbids overwriting bytes/identity.
    // Replace only this unresolved source with a new immutable revision; the
    // old source is archived above, not silently edited in place.
    const metadata=JSON.stringify({retainedIn:"drawing_intake",mimeType:first.mime_type,fileSize:first.file_size,fileCount:remaining.length});
    const [replacement]=await tx`INSERT INTO project_source_import(job_id,source_type,source_stream_key,original_filename,source_hash,
      revision_number,is_current_revision,parser_version,status,review_status,reason_code,review_reason,source_metadata)
      VALUES (${jobId},${source.source_type},${source.source_stream_key},${first.original_filename},${remaining.length===1?first.source_hash:packHash},
      ${source.revision_number+1},false,${source.parser_version},'RECEIVED','UNRESOLVED',${source.reason_code},${source.review_reason},(${metadata}::text)::jsonb) RETURNING id`;
    // Replace positions atomically; first sheet lives on the intake for legacy compatibility.
    await tx`DELETE FROM drawing_intake_file WHERE drawing_intake_id=${id}`;
    await tx`UPDATE drawing_intake SET original_filename=${first.original_filename},mime_type=${first.mime_type},file_size=${first.file_size},
      source_hash=${first.source_hash},original_file_base64=${first.original_file_base64},pack_key=${packKey},source_import_id=${replacement.id},updated_at=now() WHERE id=${id}`;
    for (let i=1;i<remaining.length;i++) {
      const f=remaining[i];
      await tx`INSERT INTO drawing_intake_file(drawing_intake_id,position,original_filename,mime_type,file_size,source_hash,original_file_base64)
        VALUES(${id},${i+1},${f.original_filename},${f.mime_type},${f.file_size},${f.source_hash},${f.original_file_base64})`;
    }
    await tx`DELETE FROM project_source_import WHERE id=${source.id} AND job_id=${jobId}`;
    // Keep any manually entered notes; the autogenerated upload note is the only one we update.
    const oldNote=`Draft created from ${all.length} retained drawing PDF(s). No measurements or quote have been auto-approved.`;
    const newNote=`Draft created from ${remaining.length} retained drawing PDF(s). No measurements or quote have been auto-approved.`;
    await tx`UPDATE jobs SET notes=${newNote} WHERE id=${jobId} AND notes=${oldNote}`;
    return {removed:true,file_count:remaining.length};
  });
}

export async function removeUnusedDrawingDraft(sql: Sql, id: string, jobId: string, actor: string, archiveTakeoffHash?:string) {
  return sql.begin(async tx => {
    // Legacy tables sometimes have a job_id without a foreign key. Discover and
    // lock all direct dependency tables briefly so a check-in/assignment cannot
    // slip into the gap between verification and removal.
    await tx`SET LOCAL lock_timeout='2s'`;
    const deps=await tx`SELECT c.table_name,c.column_name FROM information_schema.columns c
      JOIN information_schema.tables t USING(table_schema,table_name)
      WHERE c.table_schema='public' AND t.table_type='BASE TABLE'
        AND c.column_name IN ('job_id','applied_to_job_id') AND c.table_name<>'job_intake_removal_archive'
      ORDER BY c.table_name,c.column_name`;
    const lockNames=Array.from(new Set(['jobs','drawing_intake_file','drawing_working_estimate','ai_office_task',...deps.map(x=>String(x.table_name))])).sort();
    await tx.unsafe('LOCK TABLE '+lockNames.map(t=>'public.'+identifier(t)).join(',')+' IN SHARE ROW EXCLUSIVE MODE');
    const {d}=await lockDraft(tx,id,jobId,true,archiveTakeoffHash);
    for(const dep of deps) {
      const table=String(dep.table_name),column=String(dep.column_name);
      if(['drawing_intake','project_source_import','job_evidence'].includes(table))continue;
      const [found]=await tx.unsafe('SELECT EXISTS(SELECT 1 FROM public.'+identifier(table)+' WHERE '+identifier(column)+'::text=$1) AS present',[jobId]);
      if(found.present)throw new DrawingWorkflowError("This job has linked work or financial records. Nothing was removed.",409);
    }
    const [linked]=await tx`SELECT
      (SELECT count(*)::int FROM drawing_intake WHERE job_id=${jobId}) AS intakes,
      (SELECT count(*)::int FROM project_source_import WHERE job_id=${jobId}) AS imports,
      EXISTS(SELECT 1 FROM project_source_import WHERE id=${d.source_import_id} AND job_id=${jobId} AND status='RECEIVED' AND review_status='UNRESOLVED') AS unresolved`;
    if(linked.intakes!==1||linked.imports!==1||!linked.unresolved)throw new DrawingWorkflowError("The job has other import history; nothing was removed.",409);
    const op=randomUUID();
    await archivePack(tx,op,jobId,id,d.source_import_id,actor);
    await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
      SELECT ${op},${jobId},${actor},'jobs',to_jsonb(j) FROM jobs j WHERE id=${jobId}`;
    await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
      SELECT ${op},${jobId},${actor},'job_evidence',to_jsonb(e) FROM job_evidence e WHERE job_id=${jobId}`;
    if(archiveTakeoffHash){
      // Retain the durable attempt ledger as-is, and store the exact result in
      // the private recovery archive. Keep the source receipt to prevent replay.
      await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
        SELECT ${op},${jobId},${actor},'automated_takeoff',to_jsonb(a) FROM automated_takeoff a WHERE intake_ref=${id}`;
      await tx`UPDATE drive_intake_receipt SET stage='Archived',detail='Approved test archived; original Drive files and estimation history retained.',updated_at=now() WHERE linked_intake=${id} AND processed_manifest=source_manifest`;
    }
    await tx`DELETE FROM job_evidence WHERE job_id=${jobId}`;
    await tx`DELETE FROM drawing_intake_file WHERE drawing_intake_id=${id}`;
    await tx`DELETE FROM drawing_intake WHERE id=${id} AND job_id=${jobId}`;
    await tx`DELETE FROM project_source_import WHERE id=${d.source_import_id} AND job_id=${jobId}`;
    const deleted=await tx`DELETE FROM jobs WHERE id=${jobId} RETURNING id`;
    if(deleted.length!==1)throw new DrawingWorkflowError("The draft changed. Nothing was removed.",409);
    return {removed:true,jobId};
  });
}
