import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { PostgresDrawingWorkflowRepository } from "../server/drawing-workflow-repository";
import { workingEstimateLinkSchema } from "../shared/working-estimate";
import { client } from "../server/db";

try {
  const [inputFile, pdfFile, mode, ...extra] = process.argv.slice(2);
  if (!inputFile || !pdfFile || extra.length || (mode && mode !== "--apply")) {
    throw new Error("Usage: attach-drawing-working-estimate-report.ts <private JSON> <private PDF> [--apply]");
  }
  if ((await stat(pdfFile)).size > 15 * 1024 * 1024) throw new Error("Report too large.");
  const input = workingEstimateLinkSchema.parse(JSON.parse(await readFile(inputFile, "utf8")));
  const result = await new PostgresDrawingWorkflowRepository(client).attachWorkingEstimateReport(
    input, basename(pdfFile), await readFile(pdfFile), mode === "--apply"
  );
  console.log(result.action, result.sha256);
} catch {
  console.error("Report not attached. Check the private input, current estimate and database migration.");
  process.exitCode = 1;
} finally {
  await client.end();
}
