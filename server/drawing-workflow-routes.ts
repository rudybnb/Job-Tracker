import express, { type RequestHandler } from "express";
import multer from "multer";
import { createHash } from "node:crypto";
import { MAX_DRAWING_PDFS, MAX_DRAWING_PACK_BYTES, MAX_PDF_BYTES } from "@shared/drawing-pack-limits";
import { z } from "zod";
import { uploadPricing } from "./upload-pricing";
import { extractUpload } from "./upload-engine";
import { drawingAnalysisSchema } from "@shared/drawing-workflow";
import { requireAdmin } from "./integration-review-route.ts";
import { DrawingWorkflowError, type DrawingWorkflowRepository } from "./drawing-workflow-repository.ts";

// Enforce the combined limit while reading, not after all PDFs are buffered.
const requestBytes = new WeakMap<express.Request, number>();
const storage: multer.StorageEngine = {
  _handleFile(request, file, done) {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      const total = (requestBytes.get(request) ?? 0) + chunk.length;
      if (total > MAX_DRAWING_PACK_BYTES) {
        cleanup();
        done(new DrawingWorkflowError("Together the PDFs exceed the 50 MB drawing-pack limit."));
        return;
      }
      requestBytes.set(request, total);
      chunks.push(chunk);
      size += chunk.length;
    };
    const cleanup = () => {
      file.stream.off("data", onData);
      file.stream.off("end", onEnd);
    };
    const onEnd = () => { cleanup(); done(null, { buffer: Buffer.concat(chunks, size), size }); };
    file.stream.on("data", onData);
    file.stream.once("end", onEnd);
  },
  _removeFile(_request, file, done) {
    delete (file as Partial<Express.Multer.File>).buffer;
    done(null);
  },
};
const pdfUpload = multer({ storage, limits: { fileSize: MAX_PDF_BYTES, files: MAX_DRAWING_PDFS, fields: 3, fieldSize: 4096 } })
  .array("drawingFile", MAX_DRAWING_PDFS);

const reportUpload = multer({ storage, limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 0 } }).single("reportFile");

function actorName(request: express.Request): string {
  const session = request.session as any;
  return String(session?.adminName || session?.username || session?.user?.username || session?.userId || "admin").trim();
}

function sendError(response: express.Response, error: unknown): void {
  if (error instanceof Error && error.message==="DRAWING_READER_BUSY") {
    response.status(503).json({error:"Another pack is being read. Keep the selection and try again shortly."}); return;
  }
  if (error instanceof DrawingWorkflowError) {
    response.status(error.statusCode).json({ error: error.message, details: error.details });
    return;
  }
  if (error instanceof z.ZodError) {
    response.status(400).json({ error: "Invalid drawing review data.", details: error.issues.map((issue) => issue.message) });
    return;
  }
  if (error instanceof multer.MulterError) {
    response.status(400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "A PDF exceeds the 15 MB per-file limit."
      : error.code === "LIMIT_FILE_COUNT" ? "Choose at most 10 PDFs per pack." : error.message });
    return;
  }
  console.error("Drawing workflow error:", error);
  response.status(500).json({ error: "Drawing workflow request failed." });
}

export function createDrawingWorkflowRouter(repository: DrawingWorkflowRepository) {
  const router = express.Router();
  router.get("/api/drawing-intakes/capabilities", (_request, response) => {
    response.json({ pdf: true, dwg: false, extractionEngineConnected: true, extractionMode: "local-pdf-text", automaticQuote: false, maxPdfBytes: MAX_PDF_BYTES, maxPdfFiles: MAX_DRAWING_PDFS, maxPackBytes: MAX_DRAWING_PACK_BYTES });
  });
  router.use("/api/drawing-intakes", requireAdmin as RequestHandler, (_req, res, next) => { res.set("Cache-Control","private, no-store"); next(); });

  router.get("/api/drawing-intakes", async (_request, response) => {
    try { response.json(await repository.list()); } catch (error) { sendError(response, error); }
  });

  router.get("/api/drawing-intakes/office", async (_request, response) => {
    response.set("Cache-Control", "no-store");
    try {
      if (!repository.listOffice) { response.sendStatus(503); return; }
      response.json(await repository.listOffice());
    } catch (error) { sendError(response, error); }
  });

  router.post(["/api/drawing-intakes","/api/drawing-intakes/replay"], (request, response) => {
    const replay = request.path.replace(/\/$/,"").toLowerCase().endsWith("/replay");
    if(request.get("Sec-Fetch-Site")==="cross-site")return response.sendStatus(403);
    pdfUpload(request, response, async (uploadError) => {
      try {
        if (uploadError) throw uploadError;
        const files = request.files as Express.Multer.File[] | undefined;
        if (!files?.length) throw new DrawingWorkflowError("Choose at least one PDF drawing.");
        const hashes = new Set<string>();
        const drawings = files.map((file) => {
          const isPdf = file.originalname.toLowerCase().endsWith(".pdf")
            && file.buffer.subarray(0, 5).toString("ascii") === "%PDF-";
          if (!isPdf) throw new DrawingWorkflowError(`"${file.originalname}" is not a supported PDF drawing.`);
          const hash = createHash("sha256").update(file.buffer).digest("hex");
          if (hashes.has(hash)) throw new DrawingWorkflowError(`"${file.originalname}" duplicates another PDF in this pack.`);
          hashes.add(hash);
          // Multer's default header decoding is Latin-1; browser file uploads send UTF-8.
          const decoded = Buffer.from(file.originalname, "latin1").toString("utf8");
          return {
            filename: decoded.includes("�") ? file.originalname : decoded,
            mimeType: "application/pdf", buffer: file.buffer,
          };
        });
        if(replay){
          // Exercise the real multipart reader without creating or changing a job.
          const scan=await extractUpload(drawings);
          const pricing=uploadPricing("preview",scan.raw.hashes,[],scan.analysis);
          response.json({...scan,pricing,saved:false});
          return;
        }
        const metadata = z.object({
          projectTitle: z.string().trim().min(1, "Enter a project title."),
          location: z.string().trim().min(1, "Enter a site or location."),
          clientName: z.string().trim().optional(),
        }).parse(request.body);
        const [first, ...additionalFiles] = drawings;
        const scan = await extractUpload(drawings);
        const result = await repository.createDraft({
          ...metadata, clientName: metadata.clientName || null,
          ...first, additionalFiles, analysis: scan.analysis, extraction: scan.raw,
        });
        response.status((result as { reused?: boolean }).reused ? 200 : 201).json(result);
      } catch (error) { sendError(response, error); }
    });
  });

  router.get("/api/drawing-intakes/:id", async (request, response) => {
    try {
      const result = await repository.get(request.params.id);
      if (!result) return response.status(404).json({ error: "Drawing review not found." });
      response.json(result);
    } catch (error) { sendError(response, error); }
  });

  router.post("/api/drawing-intakes/:id/working-estimate/:revision/report", (request, response) => {
    response.setHeader("Cache-Control", "private, no-store");
    // Do not permit cross-origin browser uploads, even with an admin session.
    if (request.get("Sec-Fetch-Site") !== "same-origin" || request.get("Origin") !== `${request.protocol}://${request.get("Host")}`) {
      return response.status(403).json({ error: "Attach the report from your signed-in JobTracker office." });
    }
    if (!z.string().uuid().safeParse(request.params.id).success ||
        !/^[A-Za-z0-9._-]{1,64}$/.test(request.params.revision)) {
      return response.status(404).json({ error: "Working estimate report not found." });
    }
    reportUpload(request, response, async error => {
      try {
        if (error) throw error;
        if (!request.file || !repository.attachReportForCurrentRevision) {
          throw new DrawingWorkflowError("Choose the PDF for this working estimate.");
        }
        const file = request.file;
        const decoded = Buffer.from(file.originalname, "latin1").toString("utf8");
        const filename = decoded.includes("�") ? file.originalname : decoded;
        const result = await repository.attachReportForCurrentRevision(request.params.id, request.params.revision, filename, file.buffer);
        response.status(result.action === "attached" ? 201 : 200).json(result);
      } catch (error) { sendError(response, error); }
    });
  });

  router.get("/api/drawing-intakes/:id/working-estimate/:revision/report", async (request, response) => {
    response.setHeader("Cache-Control", "private, no-store");
    try {
      if (!z.string().uuid().safeParse(request.params.id).success ||
        !/^[A-Za-z0-9._-]{1,64}$/.test(request.params.revision)) {
        return response.status(404).json({ error: "Working estimate report not found." });
      }
      const result = await repository.getWorkingEstimateReport?.(request.params.id, request.params.revision);
      if (!result) return response.status(404).json({ error: "Current working estimate report not found." });
      response.setHeader("Content-Type", "application/pdf");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.attachment(result.filename);
      response.setHeader("Content-Type", "application/pdf");
      response.send(result.buffer);
    } catch (error) { sendError(response, error); }
  });

  router.get("/api/drawing-intakes/:id/file/:position?", async (request, response) => {
    try {
      const position = request.params.position ?? "1";
      if (!/^(?:[1-9]|10)$/.test(position)) return response.status(404).json({ error: "Drawing file not found." });
      const result = await repository.getFile(request.params.id, Number(position));
      if (!result) return response.status(404).json({ error: "Drawing file not found." });
      response.setHeader("Content-Type", result.mimeType);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(result.filename)}`);
      response.send(result.buffer);
    } catch (error) { sendError(response, error); }
  });

  // Accidental upload cleanup is admin-only and same-origin. Repository guards
  // exact target, old file hash and all protected project history.
  const allowRemoval: RequestHandler = (request, response, next) => {
    response.setHeader("Cache-Control", "private, no-store");
    if (request.get("Sec-Fetch-Site") !== "same-origin" || request.get("Origin") !== `${request.protocol}://${request.get("Host")}`) {
      response.status(403).json({ error: "Remove files from your signed-in JobTracker office." }); return;
    }
    next();
  };
  router.delete("/api/drawing-intakes/:id/file/:position", allowRemoval, express.json({limit:"4kb"}), async (request,response) => {
    try {
      if(!repository.removeSheet || !z.string().uuid().safeParse(request.params.id).success || !/^(?:[1-9]|10)$/.test(request.params.position)) {
        return response.status(404).json({error:"Drawing file not found."});
      }
      const body=z.object({jobId:z.string().min(1).max(128),sourceHash:z.string().regex(/^[a-f0-9]{64}$/)}).parse(request.body);
      response.json(await repository.removeSheet(request.params.id,body.jobId,Number(request.params.position),body.sourceHash,actorName(request).slice(0,160)));
    } catch(error){sendError(response,error);}
  });
  router.delete("/api/drawing-intakes/:id", allowRemoval, express.json({limit:"4kb"}), async (request,response) => {
    try {
      if(!repository.removeDraft || !z.string().uuid().safeParse(request.params.id).success)
        return response.status(404).json({error:"Drawing draft not found."});
      const body=z.object({jobId:z.string().min(1).max(128)}).parse(request.body);
      response.json(await repository.removeDraft(request.params.id,body.jobId,actorName(request).slice(0,160)));
    } catch(error){sendError(response,error);}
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
