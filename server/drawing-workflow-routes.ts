import express, { type RequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { createUnresolvedDrawingAnalysis, drawingAnalysisSchema } from "@shared/drawing-workflow";
import { requireAdmin } from "./integration-review-route.ts";
import { DrawingWorkflowError, type DrawingWorkflowRepository } from "./drawing-workflow-repository.ts";

const MAX_PDF_BYTES = 15 * 1024 * 1024;
const pdfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PDF_BYTES, files: 1 } });

function actorName(request: express.Request): string {
  const session = request.session as any;
  return String(session?.adminName || session?.username || session?.user?.username || session?.userId || "admin").trim();
}

function sendError(response: express.Response, error: unknown): void {
  if (error instanceof DrawingWorkflowError) {
    response.status(error.statusCode).json({ error: error.message, details: error.details });
    return;
  }
  if (error instanceof z.ZodError) {
    response.status(400).json({ error: "Invalid drawing review data.", details: error.issues });
    return;
  }
  if (error instanceof multer.MulterError) {
    response.status(400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "PDF exceeds the 15 MB limit." : error.message });
    return;
  }
  console.error("Drawing workflow error:", error);
  response.status(500).json({ error: "Drawing workflow request failed." });
}

export function createDrawingWorkflowRouter(repository: DrawingWorkflowRepository) {
  const router = express.Router();
  router.get("/api/drawing-intakes/capabilities", (_request, response) => {
    response.json({ pdf: true, dwg: false, extractionEngineConnected: false, maxPdfBytes: MAX_PDF_BYTES });
  });
  router.use("/api/drawing-intakes", requireAdmin as RequestHandler);

  router.get("/api/drawing-intakes", async (_request, response) => {
    try { response.json(await repository.list()); } catch (error) { sendError(response, error); }
  });

  router.post("/api/drawing-intakes", pdfUpload.single("drawingFile"), async (request, response) => {
    try {
      if (!request.file) throw new DrawingWorkflowError("A PDF drawing is required.");
      const isPdf = request.file.originalname.toLowerCase().endsWith(".pdf")
        && request.file.buffer.subarray(0, 5).toString("ascii") === "%PDF-";
      if (!isPdf) throw new DrawingWorkflowError("Only a valid PDF drawing is supported. DWG support is not connected.");
      const metadata = z.object({
        projectTitle: z.string().trim().min(1),
        location: z.string().trim().min(1),
        clientName: z.string().trim().optional(),
      }).parse(request.body);
      const result = await repository.createDraft({
        ...metadata,
        clientName: metadata.clientName || null,
        filename: request.file.originalname,
        mimeType: "application/pdf",
        buffer: request.file.buffer,
        analysis: createUnresolvedDrawingAnalysis(),
      });
      response.status(201).json(result);
    } catch (error) { sendError(response, error); }
  });

  router.get("/api/drawing-intakes/:id", async (request, response) => {
    try {
      const result = await repository.get(request.params.id);
      if (!result) return response.status(404).json({ error: "Drawing review not found." });
      response.json(result);
    } catch (error) { sendError(response, error); }
  });

  router.get("/api/drawing-intakes/:id/file", async (request, response) => {
    try {
      const result = await repository.getFile(request.params.id);
      if (!result) return response.status(404).json({ error: "Drawing file not found." });
      response.setHeader("Content-Type", result.mimeType);
      response.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(result.filename)}`);
      response.send(result.buffer);
    } catch (error) { sendError(response, error); }
  });

  router.put("/api/drawing-intakes/:id/review", express.json({ limit: "2mb" }), async (request, response) => {
    try {
      const analysis = drawingAnalysisSchema.parse(request.body);
      response.json(await repository.updateAnalysis(request.params.id, analysis));
    } catch (error) { sendError(response, error); }
  });

  router.post("/api/drawing-intakes/:id/approve", async (request, response) => {
    try { response.json(await repository.approve(request.params.id, actorName(request))); }
    catch (error) { sendError(response, error); }
  });

  router.post("/api/drawing-intakes/:id/accept", async (request, response) => {
    try {
      const body = z.object({ acceptedBy: z.string().trim().min(1), acceptanceReference: z.string().trim().nullable().optional() }).parse(request.body);
      response.json(await repository.acceptAndConvert(request.params.id, body.acceptedBy, body.acceptanceReference || null));
    } catch (error) { sendError(response, error); }
  });
  return router;
}
