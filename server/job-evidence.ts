import express, { type RequestHandler } from "express";
import multer from "multer";
import { createHash, randomUUID } from "node:crypto";
import type { Sql } from "postgres";
import { requireAdmin } from "./integration-review-route";

export const MAX_EVIDENCE_BYTES = 15 * 1024 * 1024;
const MAX_JOB_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 50;
export type EvidenceKind = "voice" | "finish";
export class EvidenceError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_EVIDENCE_BYTES, files: 1, fields: 2, fieldSize: 8000 } }).single("evidenceFile");

// Check headers and extension; downloads are attachments and never executed/rendered as HTML.
export function validateEvidence(kind: string, name: string, b: Buffer): {kind: EvidenceKind; filename: string; mime: string} {
  if (kind !== "voice" && kind !== "finish") throw new EvidenceError("Select voice note or client finishes.");
  if (!b.length || b.length > MAX_EVIDENCE_BYTES) throw new EvidenceError("Choose a file up to 15 MB.");
  const filename = name.replace(/^.*[\\/]/, "").replace(/[\x00-\x1f\x7f]/g, "_").trim();
  if (!filename || filename.length > 255) throw new EvidenceError("Invalid filename.");
  const ext = filename.toLowerCase().split(".").pop();
  const ascii = (start:number, end:number) => b.subarray(start,end).toString("ascii");
  let mime = "";
  if (kind === "voice") {
    if (ext === "wav" && ascii(0,4)==="RIFF" && ascii(8,12)==="WAVE") mime="audio/wav";
    if (ext === "mp3" && (ascii(0,3)==="ID3" || (b[0]===255 && (b[1]&224)===224))) mime="audio/mpeg";
    if (["ogg","oga","opus"].includes(ext||"") && ascii(0,4)==="OggS") mime="audio/ogg";
    if (ext === "webm" && b.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))) mime="audio/webm";
    if (["m4a","mp4"].includes(ext||"") && ascii(4,8)==="ftyp") mime="audio/mp4";
  } else {
    if (["jpg","jpeg"].includes(ext||"") && b.subarray(0,3).equals(Buffer.from([255,216,255]))) mime="image/jpeg";
    if (ext==="png" && b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) mime="image/png";
    if (ext==="webp" && ascii(0,4)==="RIFF" && ascii(8,12)==="WEBP") mime="image/webp";
    if (["heic","heif"].includes(ext||"") && ascii(4,8)==="ftyp" && ["heic","heix","hevc","hevx","mif1","msf1"].includes(ascii(8,12))) mime=ext==="heic"?"image/heic":"image/heif";
    if (ext==="pdf" && ascii(0,5)==="%PDF-") mime="application/pdf";
    if (["xlsx","docx"].includes(ext||"") && b.subarray(0,4).equals(Buffer.from([80,75,3,4]))) mime=ext==="xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    if (["csv","txt"].includes(ext||"") && !b.includes(0) && !b.toString("utf8").includes("\ufffd")) mime=ext==="csv"?"text/csv":"text/plain";
  }
  if (!mime) throw new EvidenceError("Unsupported file type or unrecognised file content.");
  return {kind, filename, mime};
}

type NewEvidence = {kind: EvidenceKind; filename: string; mime: string; bytes: Buffer; context: string; actor: string};
export class PostgresJobEvidence {
  constructor(private sql: Sql) {}
  async jobs() {
    return this.sql`SELECT id, title, location, client_name FROM jobs ORDER BY title, location, id`;
  }
  async list(jobId: string) {
    const [job] = await this.sql`SELECT id FROM jobs WHERE id=${jobId}`;
    if (!job) throw new EvidenceError("Job not found.",404);
    return this.sql`SELECT id, kind, original_filename, mime_type, file_size, context, created_at FROM job_evidence WHERE job_id=${jobId} ORDER BY created_at DESC, id`;
  }
  async save(jobId: string, f: NewEvidence) {
    const hash=createHash("sha256").update(f.bytes).digest("hex");
    return this.sql.begin(async tx=>{
      const [job]=await tx`SELECT id FROM jobs WHERE id=${jobId} FOR UPDATE`;
      if(!job) throw new EvidenceError("Job not found.",404);
      const [duplicate]=await tx`SELECT id,context FROM job_evidence WHERE job_id=${jobId} AND kind=${f.kind} AND source_hash=${hash}`;
      if(duplicate){if(duplicate.context!==f.context)throw new EvidenceError("This file is already saved with different notes. No duplicate was created.",409);return {id:duplicate.id,reused:true};}
      const [usage]=await tx`SELECT count(*)::int AS count, coalesce(sum(file_size),0)::bigint AS size FROM job_evidence WHERE job_id=${jobId}`;
      if(Number(usage.count)>=MAX_FILES||Number(usage.size)+f.bytes.length>MAX_JOB_BYTES)throw new EvidenceError("This job has reached its supporting-file limit (50 files or 100 MB).",413);
      const [row]=await tx`INSERT INTO job_evidence(job_id,kind,original_filename,mime_type,file_size,source_hash,original_file_base64,context,created_by) VALUES (${jobId},${f.kind},${f.filename},${f.mime},${f.bytes.length},${hash},${f.bytes.toString("base64")},${f.context},${f.actor}) RETURNING id`;
      return {id:row.id,reused:false};
    });
  }
  // Removal is scoped by the underlying job and exact file ID. Keep a private recovery copy.
  async remove(jobId:string,id:string,actor:string){
    return this.sql.begin(async tx=>{
      const [job]=await tx`SELECT id FROM jobs WHERE id=${jobId} FOR UPDATE`;
      if(!job)throw new EvidenceError("Job not found.",404);
      const operation=randomUUID();
      const archived=await tx`INSERT INTO job_intake_removal_archive(operation_id,job_id,actor,entity_kind,snapshot)
        SELECT ${operation},job_id,${actor},'job_evidence',to_jsonb(e) FROM job_evidence e WHERE e.job_id=${jobId} AND e.id::text=${id} RETURNING id`;
      if(archived.length!==1)throw new EvidenceError("Attachment not found.",404);
      const deleted=await tx`DELETE FROM job_evidence WHERE job_id=${jobId} AND id::text=${id} RETURNING id`;
      if(deleted.length!==1)throw new EvidenceError("Attachment changed; nothing was removed.",409);
      return {removed:true};
    });
  }
  async download(jobId:string,id:string){
    const [row]=await this.sql`SELECT original_filename, mime_type, file_size, source_hash, original_file_base64 FROM job_evidence WHERE job_id=${jobId} AND id::text=${id}`;
    if(!row)throw new EvidenceError("Attachment not found.",404);
    const buffer=Buffer.from(row.original_file_base64,"base64");
    if(buffer.length!==row.file_size||createHash("sha256").update(buffer).digest("hex")!==row.source_hash)throw new EvidenceError("Attachment integrity check failed.",503);
    return {filename:row.original_filename,buffer};
  }
}

type Store=Pick<PostgresJobEvidence,"jobs"|"list"|"save"|"download"|"remove">;
export function createJobEvidenceRouter(store:Store){
 const router=express.Router();
 router.use("/api/job-evidence",requireAdmin as RequestHandler,(req,res,next)=>{
   res.setHeader("Cache-Control","private, no-store");
   const origin=req.get("Origin"),site=req.get("Sec-Fetch-Site");
   if((origin&&origin!==`${req.protocol}://${req.get("Host")}`)||site==="cross-site"||site==="same-site"){res.status(403).json({error:"Use your signed-in JobTracker office."});return;}
   next();
 });
 const reject=(res:express.Response,e:unknown)=>{
   if(e instanceof EvidenceError){res.status(e.status).json({error:e.message});return;}
   if(e instanceof multer.MulterError){res.status(400).json({error:"Choose one supporting file up to 15 MB."});return;}
   res.status(503).json({error:"Supporting files unavailable. No estimate or quote was changed."});
 };
 router.get("/api/job-evidence/jobs",async(_req,res)=>{try{res.json(await store.jobs());}catch(e){reject(res,e);}});
 router.get("/api/job-evidence/:jobId",async(req,res)=>{try{res.json(await store.list(req.params.jobId));}catch(e){reject(res,e);}});
 router.get("/api/job-evidence/:jobId/:id",async(req,res)=>{try{
   const f=await store.download(req.params.jobId,req.params.id);
   res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("Content-Security-Policy","default-src 'none'; sandbox");res.attachment(f.filename);res.type("application/octet-stream").send(f.buffer);
 }catch(e){reject(res,e);}});
 router.delete("/api/job-evidence/:jobId/:id",async(req,res)=>{
   if(req.get("Origin")!==`${req.protocol}://${req.get("Host")}`||req.get("Sec-Fetch-Site")!=="same-origin"){res.status(403).json({error:"Use your signed-in JobTracker office."});return;}
   try{const s=req.session as any;const actor=String(s?.username||s?.adminName||s?.userId||"admin").slice(0,160);
   res.json(await store.remove(req.params.jobId,req.params.id,actor));}catch(e){reject(res,e);}
 });
 router.post("/api/job-evidence/:jobId",(req,res)=>{
   if(req.get("Origin")!==`${req.protocol}://${req.get("Host")}`||req.get("Sec-Fetch-Site")!=="same-origin"){res.status(403).json({error:"Use your signed-in JobTracker office."});return;}
   upload(req,res,async e=>{try{
     if(e)throw e;if(!req.file)throw new EvidenceError("Choose a file.");
     const f=validateEvidence(req.body.kind,req.file.originalname,req.file.buffer);
     if(typeof req.body.context!=="string"||req.body.context.length>2000)throw new EvidenceError("Notes must be 2,000 characters or fewer.");
     const s=req.session as any;const actor=String(s?.username||s?.adminName||s?.userId||"admin").slice(0,160);
     const saved=await store.save(req.params.jobId,{...f,bytes:req.file.buffer,context:req.body.context,actor});
     res.status(saved.reused?200:201).json(saved);
   }catch(error){reject(res,error);}});
 });
 return router;
}
