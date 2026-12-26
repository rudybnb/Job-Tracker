import { uploadPricing } from "./upload-pricing";
import type { analysePack } from "./upload-engine";
import { workingEstimateLinkSchema, type WorkingEstimateLink } from "@shared/working-estimate";
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import type { DrawingAnalysis } from "@shared/drawing-workflow";
import { locationKey } from './drive-intake-core';
import { removeDrawingSheet, removeUnusedDrawingDraft } from "./drawing-intake-removal";
import { calculateBudgetQuoteTotals, createUnresolvedDrawingAnalysis, drawingAnalysisSchema, getDrawingApprovalIssues } from "@shared/drawing-workflow";

export class DrawingWorkflowError extends Error {
  constructor(message: string, readonly statusCode = 400, readonly details?: unknown) {
    super(message);
  }
}

export interface DrawingPdf {
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

export interface CreateDrawingDraftInput extends DrawingPdf {
  projectTitle: string;
  location: string;
  clientName?: string | null;
  additionalFiles?: DrawingPdf[];
  analysis: DrawingAnalysis;
  automation?: boolean;
  extraction?: ReturnType<typeof analysePack>["raw"];
}

export interface DrawingWorkflowRepository {
  createDraft(input: CreateDrawingDraftInput): Promise<unknown>;
  list(): Promise<unknown[]>;
  listOffice?(): Promise<unknown[]>;
  get(id: string): Promise<any | null>;
  attachReportForCurrentRevision?(id: string, revision: string, filename: string, pdf: Buffer): Promise<{ action: string; sha256: string }>;
  getWorkingEstimateReport?(id: string, revision: string): Promise<{ filename: string; buffer: Buffer } | null>;
  removeSheet?(id: string, jobId: string, position: number, hash: string, actor: string): Promise<unknown>;
  removeDraft?(id: string, jobId: string, actor: string): Promise<unknown>;
  getFile(id: string, position?: number): Promise<{ filename: string; mimeType: string; buffer: Buffer } | null>;
  updateAnalysis(id: string, analysis: DrawingAnalysis): Promise<unknown>;
  approve(id: string, approvedBy: string): Promise<unknown>;
  acceptAndConvert(id: string, acceptedBy: string, acceptanceReference: string | null): Promise<unknown>;
}

export class PostgresDrawingWorkflowRepository implements DrawingWorkflowRepository {
  constructor(private readonly sql: Sql) {}

  async createDraft(input: CreateDrawingDraftInput): Promise<unknown> {
    const files = [input, ...(input.additionalFiles ?? [])].map((file) => ({
      ...file, hash: createHash("sha256").update(file.buffer).digest("hex"),
    }));
    const hashes = files.map((file) => file.hash).sort();
    if (new Set(hashes).size !== files.length) {
      throw new DrawingWorkflowError("The same PDF is in this pack more than once. Select each sheet once.");
    }
    const hash = files[0].hash;
    const packHash = createHash("sha256").update(JSON.stringify(hashes)).digest("hex");
    const packKey = createHash("sha256").update(JSON.stringify([
      input.projectTitle.trim().toLowerCase(), input.location.trim().toLowerCase(),
      (input.clientName ?? "").trim().toLowerCase(), packHash,
    ])).digest("hex");
    const dueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return this.sql.begin(async (tx) => {
      // Serialize retries for this exact set of PDF bytes and job metadata.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${packHash}, 0))`;
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${packKey}, 0))`;
      if(input.automation){
        const same=await tx`SELECT d.id,d.job_id,d.status,j.location FROM drawing_intake d JOIN jobs j ON j.id=d.job_id WHERE (SELECT array_agg(h.hash ORDER BY h.hash) FROM (SELECT d.source_hash::text AS hash UNION ALL SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id=d.id) h)=${tx.array(hashes)}::text[]`;
        if(same.length===1&&locationKey(same[0].location)===locationKey(input.location))return {...same[0],reused:true,file_count:files.length};
        if(same.length)throw new DrawingWorkflowError('An existing drawing pack requires job identity review.',409);
        const occupied=(await tx`SELECT id,location,address FROM jobs`).some(j=>[j.location,j.address].some(x=>locationKey(x)===locationKey(input.location)));
        if(occupied)throw new DrawingWorkflowError('A job at this location already exists. Review the destination.',409);
      }
      const [prior] = await tx`
        SELECT id, job_id, status FROM drawing_intake WHERE pack_key = ${packKey}
      `;
      if (prior) return { ...prior, reused: true, file_count: files.length };
      const [job] = await tx`
        INSERT INTO jobs (title, client_name, description, location, status, due_date, notes, external_source)
        VALUES (${input.projectTitle}, ${input.clientName || null}, 'Drawing-led draft pending administrator review', ${input.location}, 'pending', ${dueDate}, ${`Draft created from ${files.length} retained drawing PDF(s). No measurements or quote have been auto-approved.`}, 'PDF_DRAWING')
        RETURNING id, title, client_name, location, status, due_date
      `;
      // Drizzle changes JSON serialization on the shared postgres-js client.
      // Bind serialized text explicitly, then cast to JSONB in PostgreSQL.
      const [sourceImport] = await tx`
        INSERT INTO project_source_import (
          job_id, source_type, source_stream_key, original_filename, source_hash,
          revision_number, is_current_revision, parser_version, status, review_status,
          reason_code, review_reason, source_metadata
        ) VALUES (
          ${job.id}, 'PDF', 'drawing-pdf', ${input.filename}, ${files.length === 1 ? hash : packHash},
          1, false, ${input.extraction?.engine ?? "manual-review-v1"}, 'RECEIVED', 'UNRESOLVED',
          ${input.extraction ? "QUANTITY_REVIEW" : "NO_EXTRACTION_ENGINE"},
          ${input.extraction ? "PDF evidence extracted. Independent quantity review required." : "Manual PDF review required."},
          (${JSON.stringify({ retainedIn: "drawing_intake", mimeType: input.mimeType, fileSize: input.buffer.length, fileCount: files.length, extraction:input.extraction, initialAnalysis:input.extraction ? input.analysis : undefined })}::text)::jsonb
        ) RETURNING id
      `;
      const [intake] = await tx`
        INSERT INTO drawing_intake (
          job_id, source_import_id, original_filename, mime_type, file_size,
          source_hash, original_file_base64, analysis, pack_key
        ) VALUES (
          ${job.id}, ${sourceImport.id}, ${input.filename}, ${input.mimeType}, ${input.buffer.length},
          ${hash}, ${input.buffer.toString("base64")}, (${JSON.stringify(input.analysis)}::text)::jsonb, ${packKey}
        ) RETURNING id, job_id, source_import_id, original_filename, mime_type, file_size, source_hash, status, analysis, created_at, updated_at
      `;
      for (let index = 1; index < files.length; index++) {
        const file = files[index];
        await tx`
          INSERT INTO drawing_intake_file (
            drawing_intake_id, position, original_filename, mime_type, file_size, source_hash, original_file_base64
          ) VALUES (
            ${intake.id}, ${index + 1}, ${file.filename}, ${file.mimeType}, ${file.buffer.length},
            ${file.hash}, ${file.buffer.toString("base64")}
          )
        `;
      }
      return { ...intake, job, quoteVersions: [], reused: false, file_count: files.length };
    });
  }

  async list(): Promise<unknown[]> {
    const rows = await this.sql`
      SELECT d.id, d.job_id, d.original_filename, d.file_size, d.status, d.created_at, d.updated_at,
             j.title AS job_title, j.client_name, j.location,
             (1 + (SELECT count(*) FROM drawing_intake_file f WHERE f.drawing_intake_id = d.id))::int AS file_count,
             COALESCE((SELECT max(q.version_number) FROM budget_quote_version q WHERE q.drawing_intake_id = d.id), 0)::int AS latest_quote_version,
             CASE WHEN jsonb_typeof(current_quote.totals->'grandTotal') = 'number'
                  THEN (current_quote.totals->>'grandTotal')::double precision END AS current_build_cost
      FROM drawing_intake d
      JOIN jobs j ON j.id = d.job_id
      LEFT JOIN LATERAL (
        SELECT q.totals FROM budget_quote_version q
        WHERE q.drawing_intake_id = d.id
          AND ((d.status = 'APPROVED' AND q.status = 'APPROVED_FOR_CLIENT')
            OR (d.status = 'CONVERTED' AND q.status = 'ACCEPTED'))
        ORDER BY q.version_number DESC LIMIT 1
      ) current_quote ON true
      ORDER BY d.created_at DESC
    `;
    return Array.from(rows);
  }

  async listOffice(): Promise<unknown[]> {
    const jobs = await this.list() as Array<{ id: string; job_id: string }>;
    const evidence = await this.sql`SELECT job_id, count(*)::int AS count FROM job_evidence GROUP BY job_id`;
    const evidenceCounts = new Map(evidence.map(row => [row.job_id, row.count]));
    const snapshots = await this.sql`
      SELECT DISTINCT ON (w.drawing_intake_id) w.drawing_intake_id,
        CASE WHEN w.file_hashes = (
          SELECT array_agg(h.hash ORDER BY h.hash) FROM (
            SELECT d.source_hash::text AS hash
            UNION ALL
            SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id = d.id
          ) h
        ) THEN w.estimate END AS working_estimate,
        EXISTS (SELECT 1 FROM drawing_working_estimate_report r WHERE r.working_estimate_id = w.id) AS report_available
      FROM drawing_working_estimate w
      JOIN drawing_intake d ON d.id = w.drawing_intake_id
      ORDER BY w.drawing_intake_id, w.id DESC
    `;
    const byId = new Map(snapshots.map(row => [row.drawing_intake_id, row]));
    return jobs.map(job => {
      const snapshot = byId.get(job.id);
      return { ...job, supporting_evidence_count: evidenceCounts.get(job.job_id) ?? 0, working_estimate: snapshot?.working_estimate ?? null,
        working_estimate_report_available: !!snapshot?.working_estimate && snapshot.report_available === true,
        estimate_needs_recheck: !!snapshot && snapshot.working_estimate === null };
    });
  }

  async linkWorkingEstimate(input: WorkingEstimateLink, apply: boolean) {
    const { intakeId, fileHashes, estimate } = workingEstimateLinkSchema.parse(input);
    const expected = [...fileHashes].sort();
    return this.sql.begin(async tx => {
      if (!apply) await tx`SET TRANSACTION READ ONLY`;
      const [record] = apply
        ? await tx`SELECT source_hash FROM drawing_intake WHERE id = ${intakeId} FOR UPDATE`
        : await tx`SELECT source_hash FROM drawing_intake WHERE id = ${intakeId}`;
      if (!record) throw new DrawingWorkflowError("Drawing intake not found.", 404);
      const other = await tx`SELECT source_hash FROM drawing_intake_file WHERE drawing_intake_id = ${intakeId}`;
      const actual = [record.source_hash, ...other.map(file => file.source_hash)].sort();
      if (actual.length !== expected.length || actual.some((hash, i) => hash !== expected[i])) {
        throw new DrawingWorkflowError("The saved PDFs don’t match this estimate’s drawing pack.", 409);
      }
      const [prior] = await tx`
        SELECT id, file_hashes = ${tx.array(expected)}::text[]
          AND estimate = (${JSON.stringify(estimate)}::text)::jsonb AS matches
        FROM drawing_working_estimate
        WHERE drawing_intake_id = ${intakeId} AND revision = ${estimate.revision}
      `;
      if (prior && !prior.matches) throw new DrawingWorkflowError("That estimate revision already exists with different data.", 409);
      if (!apply || prior) return { action: prior ? "already-linked" : "ready-to-link", revision: estimate.revision };
      await tx`INSERT INTO drawing_working_estimate (drawing_intake_id, revision, file_hashes, estimate)
        VALUES (${intakeId}, ${estimate.revision}, ${tx.array(expected)}::text[], (${JSON.stringify(estimate)}::text)::jsonb)`;
      return { action: "linked", revision: estimate.revision };
    });
  }

  async getWorkingEstimateReport(id: string, revision: string) {
    const [row] = await this.sql`
      SELECT r.filename, r.pdf, r.sha256
      FROM drawing_working_estimate w
      JOIN drawing_intake d ON d.id = w.drawing_intake_id
      JOIN drawing_working_estimate_report r ON r.working_estimate_id = w.id
      WHERE d.id = ${id} AND w.revision = ${revision}
        AND w.id = (SELECT max(id) FROM drawing_working_estimate WHERE drawing_intake_id = d.id)
        AND w.file_hashes = (
          SELECT array_agg(h.hash ORDER BY h.hash) FROM (
            SELECT d.source_hash::text AS hash
            UNION ALL
            SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id = d.id
          ) h
        )
    `;
    if (!row) return null;
    const buffer = Buffer.from(row.pdf);
    if (createHash("sha256").update(buffer).digest("hex") !== row.sha256 ||
      buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new DrawingWorkflowError("The stored report could not be verified.", 409);
    }
    return { filename: row.filename, buffer };
  }

  async attachReportForCurrentRevision(id: string, revision: string, filename: string, pdf: Buffer) {
    const [row] = await this.sql`
      SELECT revision, file_hashes, estimate FROM drawing_working_estimate
      WHERE drawing_intake_id = ${id} ORDER BY id DESC LIMIT 1
    `;
    if (!row || row.revision !== revision) throw new DrawingWorkflowError("The selected working estimate is no longer current.", 409);
    // The normal attachment function revalidates the complete immutable snapshot and current PDF pack under the intake lock.
    return this.attachWorkingEstimateReport({ intakeId: id, fileHashes: row.file_hashes, estimate: row.estimate }, filename, pdf, true);
  }

  // The PDF is bound to an exact current estimate revision, not just a job name.
  async attachWorkingEstimateReport(input: WorkingEstimateLink, filename: string, pdf: Buffer, apply: boolean) {
    const { intakeId, estimate, fileHashes } = workingEstimateLinkSchema.parse(input);
    if (filename.length > 240 || filename.includes("/") || filename.includes("\\") || /[\x00-\x1f\x7f]/.test(filename) || !/\.pdf$/i.test(filename) || pdf.length < 5 ||
        pdf.length > 15 * 1024 * 1024 || pdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new DrawingWorkflowError("Expected a valid PDF report up to 15 MB.");
    }
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const expected = [...fileHashes].sort();
    return this.sql.begin(async tx => {
      if (!apply) await tx`SET TRANSACTION READ ONLY`;
      const [intake] = apply
        ? await tx`SELECT id FROM drawing_intake WHERE id = ${intakeId} FOR UPDATE`
        : await tx`SELECT id FROM drawing_intake WHERE id = ${intakeId}`;
      if (!intake) throw new DrawingWorkflowError("Drawing intake not found.", 404);
      const [row] = await tx`
        SELECT w.id, r.sha256, r.filename, (
          w.revision = ${estimate.revision}
          AND w.file_hashes = ${tx.array(expected)}::text[]
          AND w.estimate = (${JSON.stringify(estimate)}::text)::jsonb
          AND w.file_hashes = (
            SELECT array_agg(h.hash ORDER BY h.hash) FROM (
              SELECT d.source_hash::text AS hash
              UNION ALL
              SELECT f.source_hash::text FROM drawing_intake_file f WHERE f.drawing_intake_id = d.id
            ) h
          )
        ) AS matches
        FROM drawing_working_estimate w
        JOIN drawing_intake d ON d.id = w.drawing_intake_id
        LEFT JOIN drawing_working_estimate_report r ON r.working_estimate_id = w.id
        WHERE d.id = ${intakeId}
        ORDER BY w.id DESC LIMIT 1
      `;
      if (!row?.matches) throw new DrawingWorkflowError("The report does not match the current working estimate.", 409);
      if (row.sha256 && (row.sha256 !== sha256 || row.filename !== filename)) {
        throw new DrawingWorkflowError("A different report is already linked to this estimate revision.", 409);
      }
      if (!apply || row.sha256) return { action: row.sha256 ? "already-attached" : "ready-to-attach", sha256 };
      await tx`INSERT INTO drawing_working_estimate_report (working_estimate_id, filename, sha256, pdf)
        VALUES (${row.id}, ${filename}, ${sha256}, ${pdf})`;
      return { action: "attached", sha256 };
    });
  }

  async get(id: string): Promise<any | null> {
    const [intake] = await this.sql`
      SELECT (SELECT source_metadata->'extraction' FROM project_source_import WHERE id=d.source_import_id) AS extraction,
             d.id, d.job_id, d.source_import_id, d.original_filename, d.mime_type, d.file_size,
             d.source_hash, d.status, d.analysis, d.approved_by, d.approved_at,
             d.accepted_by, d.accepted_at, d.acceptance_reference, d.converted_at,
             d.created_at, d.updated_at, j.title AS job_title, j.client_name, j.location,
             (d.status='REVIEW_REQUIRED' AND j.status IN ('pending','assigned') AND j.contractor_id IS NULL AND j.client_id IS NULL AND j.external_source='PDF_DRAWING'
              AND NOT EXISTS (SELECT 1 FROM drawing_working_estimate w WHERE w.drawing_intake_id=d.id)
              AND NOT EXISTS (SELECT 1 FROM budget_quote_version q WHERE q.drawing_intake_id=d.id)
              AND NOT EXISTS (SELECT 1 FROM ai_office_task a WHERE a.drawing_intake_id=d.id)) AS removal_available,
             (j.status='pending' AND d.analysis=(${JSON.stringify(createUnresolvedDrawingAnalysis())}::text)::jsonb) AS sheet_removal_available
      FROM drawing_intake d JOIN jobs j ON j.id = d.job_id WHERE d.id = ${id}
    `;
    if (!intake) return null;
    const quoteVersions = await this.sql`
      SELECT id, version_number, status, currency_code, scope_snapshot, totals,
             approved_by, approved_at, accepted_by, accepted_at, acceptance_reference, created_at
      FROM budget_quote_version WHERE drawing_intake_id = ${id} ORDER BY version_number DESC
    `;
    const extras = await this.sql`
      SELECT position, original_filename, file_size, source_hash
      FROM drawing_intake_file WHERE drawing_intake_id = ${id} ORDER BY position
    `;
    const pricing = intake.extraction ? await this.priceReview(this.sql,intake,[intake.source_hash,...extras.map(f=>f.source_hash)]) : undefined;
    return { ...intake, pricing, quoteVersions, files: [
      { position: 1, original_filename: intake.original_filename, file_size: intake.file_size, source_hash: intake.source_hash },
      ...extras,
    ] };
  }

  private async priceReview(sql:Sql | import("postgres").TransactionSql, intake:any, hashes:string[]) {
    const support=await sql`SELECT kind,source_hash,context FROM job_evidence WHERE job_id=${intake.job_id} ORDER BY id`;
    return uploadPricing(intake.id,hashes,support.map(r=>JSON.stringify([r.kind,r.source_hash,r.context])),drawingAnalysisSchema.parse(intake.analysis));
  }

  async removeSheet(id: string, jobId: string, position: number, hash: string, actor: string) {
    return removeDrawingSheet(this.sql,id,jobId,position,hash,actor);
  }
  async removeDraft(id: string, jobId: string, actor: string) {
    return removeUnusedDrawingDraft(this.sql,id,jobId,actor);
  }

  async getFile(id: string, position = 1) {
    const [row] = position === 1
      ? await this.sql`SELECT original_filename, mime_type, original_file_base64 FROM drawing_intake WHERE id = ${id}`
      : await this.sql`SELECT original_filename, mime_type, original_file_base64
          FROM drawing_intake_file WHERE drawing_intake_id = ${id} AND position = ${position}`;
    if (!row) return null;
    return { filename: row.original_filename, mimeType: row.mime_type, buffer: Buffer.from(row.original_file_base64, "base64") };
  }

  async updateAnalysis(id: string, analysis: DrawingAnalysis): Promise<unknown> {
    const [updated] = await this.sql`
      UPDATE drawing_intake
      SET analysis = (${JSON.stringify(analysis)}::text)::jsonb, status = 'REVIEW_REQUIRED', updated_at = now()
      WHERE id = ${id} AND status IN ('REVIEW_REQUIRED', 'APPROVED')
      RETURNING id, job_id, status, analysis, updated_at
    `;
    if (!updated) throw new DrawingWorkflowError("Drawing review was not found or can no longer be edited.", 409);
    return updated;
  }

  async approve(id: string, approvedBy: string): Promise<unknown> {
    return this.sql.begin(async (tx) => {
      const [intake] = await tx`SELECT * FROM drawing_intake WHERE id = ${id} FOR UPDATE`;
      if (!intake) throw new DrawingWorkflowError("Drawing review not found.", 404);
      if (intake.status !== "REVIEW_REQUIRED") throw new DrawingWorkflowError("Only a review-required drawing can be approved.", 409);
      let analysis = drawingAnalysisSchema.parse(intake.analysis);
      const [source] = await tx`SELECT parser_version FROM project_source_import WHERE id=${intake.source_import_id} FOR UPDATE`;
      if (!source) throw new DrawingWorkflowError("Missing source import.",409);
      let checkedTotals;
      if (source.parser_version==="pdf-text-quantity-v1") {
        const extras=await tx`SELECT source_hash FROM drawing_intake_file WHERE drawing_intake_id=${id} ORDER BY position FOR UPDATE`;
        const priced=await this.priceReview(tx,intake,[intake.source_hash,...extras.map(r=>r.source_hash)]);
        if(!priced.analysis)throw new DrawingWorkflowError(priced.reason,422);
        analysis=priced.analysis;
        checkedTotals=priced.totals;
      }
      const issues = getDrawingApprovalIssues(analysis);
      if (issues.length > 0) throw new DrawingWorkflowError("Drawing review is not ready for approval.", 422, issues);

      const [versionRow] = await tx`
        SELECT COALESCE(max(version_number), 0)::int + 1 AS next_version
        FROM budget_quote_version WHERE drawing_intake_id = ${id}
      `;
      await tx`
        UPDATE budget_quote_version SET status = 'SUPERSEDED'
        WHERE drawing_intake_id = ${id} AND status = 'APPROVED_FOR_CLIENT'
      `;
      const totals = checkedTotals ?? calculateBudgetQuoteTotals(analysis);
      const [quote] = await tx`
        INSERT INTO budget_quote_version (
          drawing_intake_id, job_id, version_number, scope_snapshot, totals, approved_by, approved_at
        ) VALUES (${id}, ${intake.job_id}, ${versionRow.next_version}, (${JSON.stringify(analysis)}::text)::jsonb, (${JSON.stringify(totals)}::text)::jsonb, ${approvedBy}, now())
        RETURNING *
      `;
      await tx`
        UPDATE drawing_intake SET status = 'APPROVED', approved_by = ${approvedBy}, approved_at = now(), updated_at = now()
        WHERE id = ${id}
      `;
      await tx`
        UPDATE project_source_import
        SET status = 'IMPORTED', review_status = 'USER_CONFIRMED', is_current_revision = true,
            confirmed_by = ${approvedBy}, confirmed_at = now(), reason_code = null,
            review_reason = 'Administrator approved the evidence-backed drawing review.'
        WHERE id = ${intake.source_import_id}
      `;
      return { intakeId: id, jobId: intake.job_id, status: "APPROVED", quoteVersion: quote };
    });
  }

  async acceptAndConvert(id: string, acceptedBy: string, acceptanceReference: string | null): Promise<unknown> {
    return this.sql.begin(async (tx) => {
      const [intake] = await tx`SELECT * FROM drawing_intake WHERE id = ${id} FOR UPDATE`;
      if (!intake) throw new DrawingWorkflowError("Drawing review not found.", 404);
      if (intake.status === "CONVERTED") throw new DrawingWorkflowError("This accepted scope has already been converted.", 409);
      if (intake.status !== "APPROVED") throw new DrawingWorkflowError("An approved quote is required before acceptance.", 409);
      const [quote] = await tx`
        SELECT * FROM budget_quote_version
        WHERE drawing_intake_id = ${id} AND status = 'APPROVED_FOR_CLIENT'
        ORDER BY version_number DESC LIMIT 1 FOR UPDATE
      `;
      if (!quote) throw new DrawingWorkflowError("No approved quote version is available for acceptance.", 409);
      const analysis = drawingAnalysisSchema.parse(quote.scope_snapshot);

      for (const room of analysis.rooms) {
        const [location] = await tx`
          INSERT INTO job_locations (job_id, name, normalized_name, source, review_status, review_reason)
          VALUES (${intake.job_id}, ${room.name}, ${room.name.toLowerCase()}, 'DRAWING_PDF', 'CONFIRMED', ${room.sourceEvidence})
          RETURNING id
        `;
        const roomWork = analysis.workItems.filter((item) => item.roomName.toLowerCase() === room.name.toLowerCase());
        for (const item of roomWork) {
          const resourceSummary = item.resources.map((resource) => `${resource.category}: ${resource.description} - ${resource.quantity} ${resource.unit} @ GBP ${resource.unitRate}`).join("\n");
          const description = [`Measured quantity: ${item.quantity} ${item.unit}`, `Evidence: ${item.sourceEvidence}`, resourceSummary].filter(Boolean).join("\n");
          await tx`
            INSERT INTO job_location_tasks (job_id, location_id, work_category, task_name, task_description, source_reference, hbxl_build_phase, status)
            VALUES (${intake.job_id}, ${location.id}, ${item.trade}, ${item.description}, ${description}, 'DRAWING_PDF', ${item.stage}, 'pending')
          `;
          await tx`
            INSERT INTO measurable_work_item (
              job_id, work_area_id, trade_name, package_name, description, item_type,
              planned_quantity, canonical_unit_code, original_unit_text, quantity_source,
              reconciliation_status, confirmed_by, confirmed_at, source_metadata
            ) VALUES (
              ${intake.job_id}, null, ${item.trade}, ${room.name}, ${item.description}, ${item.stage},
              ${item.quantity}, ${item.unit}, ${item.unit}, 'USER_CONFIRMED',
              'USER_CONFIRMED', ${intake.approved_by}, ${intake.approved_at},
              ${this.sql.json({ drawingIntakeId: id, quoteVersionId: quote.id, sourceEvidence: item.sourceEvidence })}
            )
          `;
        }
      }

      await tx`
        UPDATE budget_quote_version
        SET status = 'ACCEPTED', accepted_by = ${acceptedBy}, accepted_at = now(), acceptance_reference = ${acceptanceReference}
        WHERE id = ${quote.id}
      `;
      await tx`
        UPDATE drawing_intake
        SET status = 'CONVERTED', accepted_by = ${acceptedBy}, accepted_at = now(),
            acceptance_reference = ${acceptanceReference}, converted_at = now(), updated_at = now()
        WHERE id = ${id}
      `;
      await tx`
        UPDATE jobs
        SET quoted_amount = ${(quote.totals as any).grandTotal.toFixed(2)}, external_source = 'PDF_DRAWING_ACCEPTED'
        WHERE id = ${intake.job_id}
      `;
      return {
        intakeId: id,
        jobId: intake.job_id,
        quoteVersionId: quote.id,
        status: "CONVERTED",
        roomsCreated: analysis.rooms.length,
        workItemsCreated: analysis.workItems.length,
        contractorsAllocated: 0,
        messagesSent: 0,
        paymentsTriggered: 0,
      };
    });
  }
}
