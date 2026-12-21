import { readFile } from "node:fs/promises";
import { PostgresDrawingWorkflowRepository } from "../server/drawing-workflow-repository";
import { workingEstimateLinkSchema } from "../shared/working-estimate";
import { client } from "../server/db";

try {
  const [file, mode, ...extra] = process.argv.slice(2);
  if (!file || extra.length || (mode && mode !== "--apply")) {
    throw new Error("Usage: link-drawing-working-estimate.ts <private JSON> [--apply]");
  }
  const input = workingEstimateLinkSchema.parse(JSON.parse(await readFile(file, "utf8")));
  const result = await new PostgresDrawingWorkflowRepository(client).linkWorkingEstimate(input, mode === "--apply");
  console.log(result.action);
} catch (error) {
  // Avoid logging the private input, connection string or SQL parameters.
  if (error instanceof Error && error.name === "Error" &&
      ["Drawing intake not found.", "The saved PDFs don’t match this estimate’s drawing pack.",
        "That estimate revision already exists with different data."].includes(error.message)) {
    console.error(error.message);
  } else {
    console.error("Working estimate was not linked. Check the private input and database migration.");
  }
  process.exitCode = 1;
} finally {
  await client.end();
}
