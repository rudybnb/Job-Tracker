import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import type { DrawingAnalysis } from "@shared/drawing-workflow";
import { calculateBudgetQuoteTotals, drawingAnalysisSchema, getDrawingApprovalIssues } from "@shared/drawing-workflow";

export class DrawingWorkflowError extends Error {
  constructor(message: string, readonly statusCode = 400, readonly details?: unknown) {
    super(message);
  }
}

export interface CreateDrawingDraftInput {
  projectTitle: string;
  location: string;
  clientName?: string | null;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  analysis: DrawingAnalysis;
}

export interface DrawingWorkflowRepository {
  createDraft(input: CreateDrawingDraftInput): Promise<unknown>;
  list(): Promise<unknown[]>;
  get(id: string): Promise<any | null>;
  getFile(id: string): Promise<{ filename: string; mimeType: string; buffer: Buffer } | null>;
  updateAnalysis(id: string, analysis: DrawingAnalysis): Promise<unknown>;
  approve(id: string, approvedBy: string): Promise<unknown>;
  acceptAndConvert(id: string, acceptedBy: string, acceptanceReference: string | null): Promise<unknown>;
}

export class PostgresDrawingWorkflowRepository implements DrawingWorkflowRepository {
  constructor(private readonly sql: Sql) {}

  async createDraft(input: CreateDrawingDraftInput): Promise<unknown> {
    const hash = createHash("sha256").update(input.buffer).digest("hex");
    const dueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return this.sql.begin(async (tx) => {
      const [job] = await tx`
        INSERT INTO jobs (title, client_name, description, location, status, due_date, notes, external_source)
        VALUES (${input.projectTitle}, ${input.clientName || null}, 'Drawing-led draft pending administrator review', ${input.location}, 'pending', ${dueDate}, ${`Draft created from retained PDF drawing: ${input.filename}. No measurements or quote have been auto-approved.`}, 'PDF_DRAWING')
        RETURNING id, title, client_name, location, status, due_date
      `;
      const [sourceImport] = await tx`
        INSERT INTO project_source_import (
          job_id, source_type, source_stream_key, original_filename, source_hash,
          revision_number, is_current_revision, parser_version, status, review_status,
          reason_code, review_reason, source_metadata
        ) VALUES (
          ${job.id}, 'PDF', 'drawing-pdf', ${input.filename}, ${hash},
          1, false, 'manual-review-v1', 'RECEIVED', 'UNRESOLVED',
          'NO_EXTRACTION_ENGINE',
          'No PDF drawing extraction engine is connected; administrator review is required.',
          ${this.sql.json({ retainedIn: "drawing_intake", mimeType: input.mimeType, fileSize: input.buffer.length })}
        ) RETURNING id
      `;
      const [intake] = await tx`
        INSERT INTO drawing_intake (
          job_id, source_import_id, original_filename, mime_type, file_size,
          source_hash, original_file_base64, analysis
        ) VALUES (
          ${job.id}, ${sourceImport.id}, ${input.filename}, ${input.mimeType}, ${input.buffer.length},
          ${hash}, ${input.buffer.toString("base64")}, ${this.sql.json(input.analysis)}
        ) RETURNING id, job_id, source_import_id, original_filename, mime_type, file_size, source_hash, status, analysis, created_at, updated_at
      `;
      return { ...intake, job, quoteVersions: [] };
    });
  }

  async list(): Promise<unknown[]> {
    const rows = await this.sql`
      SELECT d.id, d.job_id, d.original_filename, d.file_size, d.status, d.created_at, d.updated_at,
             j.title AS job_title, j.client_name, j.location,
             COALESCE((SELECT max(q.version_number) FROM budget_quote_version q WHERE q.drawing_intake_id = d.id), 0)::int AS latest_quote_version
      FROM drawing_intake d
      JOIN jobs j ON j.id = d.job_id
      ORDER BY d.created_at DESC
    `;
    return Array.from(rows);
  }

  async get(id: string): Promise<any | null> {
    const [intake] = await this.sql`
      SELECT d.id, d.job_id, d.source_import_id, d.original_filename, d.mime_type, d.file_size,
             d.source_hash, d.status, d.analysis, d.approved_by, d.approved_at,
             d.accepted_by, d.accepted_at, d.acceptance_reference, d.converted_at,
             d.created_at, d.updated_at, j.title AS job_title, j.client_name, j.location
      FROM drawing_intake d JOIN jobs j ON j.id = d.job_id WHERE d.id = ${id}
    `;
    if (!intake) return null;
    const quoteVersions = await this.sql`
      SELECT id, version_number, status, currency_code, scope_snapshot, totals,
             approved_by, approved_at, accepted_by, accepted_at, acceptance_reference, created_at
      FROM budget_quote_version WHERE drawing_intake_id = ${id} ORDER BY version_number DESC
    `;
    return { ...intake, quoteVersions };
  }

  async getFile(id: string) {
    const [row] = await this.sql`
      SELECT original_filename, mime_type, original_file_base64 FROM drawing_intake WHERE id = ${id}
    `;
    if (!row) return null;
    return { filename: row.original_filename, mimeType: row.mime_type, buffer: Buffer.from(row.original_file_base64, "base64") };
  }

  async updateAnalysis(id: string, analysis: DrawingAnalysis): Promise<unknown> {
    const [updated] = await this.sql`
      UPDATE drawing_intake
      SET analysis = ${this.sql.json(analysis)}, status = 'REVIEW_REQUIRED', updated_at = now()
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
      const analysis = drawingAnalysisSchema.parse(intake.analysis);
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
      const totals = calculateBudgetQuoteTotals(analysis);
      const [quote] = await tx`
        INSERT INTO budget_quote_version (
          drawing_intake_id, job_id, version_number, scope_snapshot, totals, approved_by, approved_at
        ) VALUES (${id}, ${intake.job_id}, ${versionRow.next_version}, ${this.sql.json(analysis)}, ${this.sql.json(totals)}, ${approvedBy}, now())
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
