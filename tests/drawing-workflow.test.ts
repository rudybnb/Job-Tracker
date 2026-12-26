import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { calculateBudgetQuoteTotals, createUnresolvedDrawingAnalysis, drawingAnalysisSchema, getDrawingApprovalIssues } from "../shared/drawing-workflow.ts";
import { createDrawingWorkflowRouter } from "../server/drawing-workflow-routes.ts";
import { PostgresDrawingWorkflowRepository, type CreateDrawingDraftInput, type DrawingWorkflowRepository } from "../server/drawing-workflow-repository.ts";

function approvedAnalysis() {
  return drawingAnalysisSchema.parse({
    extractionEngine: "manual-review-v1",
    scale: { value: "1:50", sourceEvidence: "Title block, sheet A-01", status: "CONFIRMED" },
    rooms: [{
      name: "Kitchen",
      level: "Ground floor",
      sourceEvidence: "Room label on sheet A-01",
      dimensions: { length: 4.2, width: 3.1, height: null, unit: "m", sourceEvidence: "Dimension strings on sheet A-01" },
    }],
    openingsAndSymbols: [{ roomName: "Kitchen", kind: "WINDOW", description: "Window W1", quantity: 1, dimensions: null, sourceEvidence: "W1 symbol on A-01" }],
    measuredQuantities: [{ roomName: "Kitchen", description: "Floor area", quantity: 13.02, unit: "m2", sourceEvidence: "4.2m x 3.1m dimensions" }],
    workItems: [{
      roomName: "Kitchen",
      stage: "FIRST_FIX",
      trade: "Electrical",
      description: "First-fix kitchen circuit",
      quantity: 1,
      unit: "item",
      sourceEvidence: "Electrical circuit annotation E1 on A-01",
      resources: [
        { category: "MATERIAL", description: "Construction cable allowance", quantity: 10, unit: "m", unitRate: 2.5, rateEvidence: "Admin rate book 2026-09" },
        { category: "LABOUR", description: "Electrician", quantity: 4, unit: "hour", unitRate: 35, rateEvidence: "Approved labour rate 2026-09" },
      ],
    }],
    assumptions: [{ description: "Existing consumer unit is serviceable", approved: true }],
    allowances: [{ description: "Testing allowance", amount: 50, approved: true }],
    unresolvedItems: [{ description: "Ceiling height not dimensioned", status: "ACCEPTED_AS_ASSUMPTION", resolution: "Not required for this measured scope" }],
    clientSelectedFinishes: [{ roomName: "Kitchen", description: "Decorative faceplates", selectionStatus: "NOT_SELECTED", notes: null }],
  });
}

test("new PDF analysis is truthful and cannot be approved before review", () => {
  const analysis = createUnresolvedDrawingAnalysis();
  assert.equal(analysis.extractionEngine, "none-connected");
  assert.deepEqual(analysis.rooms, []);
  assert.deepEqual(analysis.measuredQuantities, []);
  assert.deepEqual(analysis.workItems, []);
  assert.ok(getDrawingApprovalIssues(analysis).length >= 4);
});

test("approved budget totals include construction resources and allowances but exclude client finishes", () => {
  const analysis = approvedAnalysis();
  assert.deepEqual(getDrawingApprovalIssues(analysis), []);
  assert.deepEqual(calculateBudgetQuoteTotals(analysis), {
    MATERIAL: 25,
    LABOUR: 140,
    PLANT: 0,
    ALLOWANCE: 50,
    grandTotal: 215,
  });
});

test("approval gate rejects work assigned to a room not evidenced in the drawing", () => {
  const analysis = approvedAnalysis();
  analysis.workItems[0].roomName = "Invented room";
  assert.match(getDrawingApprovalIssues(analysis).join("\n"), /not in the reviewed room list/);
});

class MemoryDrawingRepository implements DrawingWorkflowRepository {
  created: CreateDrawingDraftInput[] = [];
  accepted: Array<{ id: string; by: string }> = [];
  async createDraft(input: CreateDrawingDraftInput) { this.created.push(input); return { id: "intake-1", analysis: input.analysis }; }
  async list() { return []; }
  async get() { return null; }
  async getFile() { return null; }
  removed: Array<{id:string;jobId:string;position?:number;hash?:string;actor:string}>=[];
  async removeSheet(id:string,jobId:string,position:number,hash:string,actor:string){this.removed.push({id,jobId,position,hash,actor});return {removed:true};}
  async removeDraft(id:string,jobId:string,actor:string){this.removed.push({id,jobId,actor});return {removed:true};}
  attached: Array<{id: string; revision: string; filename: string; bytes: Buffer}> = [];
  async attachReportForCurrentRevision(id: string, revision: string, filename: string, bytes: Buffer) {
    if (revision !== "example-v1" || bytes.subarray(0, 5).toString() !== "%PDF-") throw new (await import("../server/drawing-workflow-repository.ts")).DrawingWorkflowError("Invalid or stale report", 409);
    this.attached.push({id, revision, filename, bytes});
    return { action: "attached", sha256: "test" };
  }
  async getWorkingEstimateReport(id: string, revision: string) {
    return id === "985ae36f-730a-4839-93c0-03451d7a37db" && revision === "example-v1"
      ? { filename: "Private estimate.pdf", buffer: Buffer.from("%PDF-1.4\nTest report") } : null;
  }
  async updateAnalysis() { return {}; }
  async approve() { return {}; }
  async acceptAndConvert(id: string, by: string) { this.accepted.push({ id, by }); return { status: "CONVERTED", contractorsAllocated: 0, messagesSent: 0, paymentsTriggered: 0 }; }
}

async function withServer(admin: boolean, run: (base: string, repository: MemoryDrawingRepository) => Promise<void>) {
  const app = express();
  const repository = new MemoryDrawingRepository();
  app.use((request, _response, next) => {
    if (admin) (request as any).session = { role: "admin", username: "drawing-reviewer" };
    next();
  });
  app.use(express.json());
  app.use(createDrawingWorkflowRouter(repository));
  app.get(["/", "/login"], (_request, response) => {
    response.type("html").send("<main>Job Tracker sign in</main>");
  });
  app.post("/api/simple-admin-login", (_request, response) => {
    response.json({ reachedLoginHandler: true });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  try { await run(`http://127.0.0.1:${address.port}`, repository); }
  finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test("PDF upload route retains the original bytes and creates unresolved analysis", async () => {
  await withServer(true, async (base, repository) => {
    const pdf = Buffer.from("%PDF-1.4\nminimal safe test drawing\n%%EOF");
    const form = new FormData();
    form.append("projectTitle", "Test drawing draft");
    form.append("location", "Test location, not a client job");
    form.append("drawingFile", new Blob([pdf], { type: "application/pdf" }), "test-plan.pdf");
    const response = await fetch(`${base}/api/drawing-intakes`, { method: "POST", body: form });
    assert.equal(response.status, 201);
    assert.equal(repository.created.length, 1);
    assert.deepEqual(repository.created[0].buffer, pdf);
    assert.equal(repository.created[0].analysis.extractionEngine, "pdf-text-quantity-v1");
    assert.ok(getDrawingApprovalIssues(repository.created[0].analysis).length);
    assert.equal(repository.created[0].analysis.workItems.length,0);
    assert.equal(repository.created[0].analysis.rooms.length, 0);
  });
});

test("drawing authentication preserves public sign-in routes and protects drawing records", async () => {
  await withServer(false, async (base) => {
    for (const path of ["/", "/login"]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      assert.match(await response.text(), /Job Tracker sign in/);
    }
    const login = await fetch(base + "/api/simple-admin-login", { method: "POST" });
    assert.deepEqual(await login.json(), { reachedLoginHandler: true });
    assert.equal((await fetch(base + "/api/drawing-intakes/capabilities")).status, 200);
    for (const path of ["/api/drawing-intakes", "/api/drawing-intakes/office", "/api/drawing-intakes/example/file"]) {
      assert.equal((await fetch(base + path)).status, 401, path);
    }
  });
});

test("drawing mutation routes require an administrator session", async () => {
  await withServer(false, async (base, repository) => {
    const form = new FormData();
    form.append("projectTitle", "Blocked draft");
    form.append("location", "Nowhere");
    form.append("drawingFile", new Blob([Buffer.from("%PDF-1.4\n%%EOF")], { type: "application/pdf" }), "blocked.pdf");
    const response = await fetch(`${base}/api/drawing-intakes`, { method: "POST", body: form });
    assert.equal(response.status, 401);
    assert.equal(repository.created.length, 0);
  });
});

test("non-PDF input is rejected without creating a draft", async () => {
  await withServer(true, async (base, repository) => {
    const form = new FormData();
    form.append("projectTitle", "Bad drawing");
    form.append("location", "Nowhere");
    form.append("drawingFile", new Blob([Buffer.from("not a pdf")], { type: "application/pdf" }), "fake.pdf");
    const response = await fetch(`${base}/api/drawing-intakes`, { method: "POST", body: form });
    assert.equal(response.status, 400);
    assert.equal(repository.created.length, 0);
  });
});

test("drawing workflow migration is additive, journaled, and preserves versioned quote scope", () => {
  const migration = readFileSync(resolve("migrations/0025_drawing_intake_budget_quotes.sql"), "utf8");
  const journal = readFileSync(resolve("migrations/meta/_journal.json"), "utf8");
  assert.match(migration, /CREATE TABLE drawing_intake/i);
  assert.match(migration, /original_file_base64 TEXT NOT NULL/i);
  assert.match(migration, /CREATE TABLE budget_quote_version/i);
  assert.match(migration, /scope_snapshot JSONB NOT NULL/i);
  assert.doesNotMatch(migration, /^\s*(DROP|TRUNCATE|DELETE)\b/im);
  assert.match(journal, /0025_drawing_intake_budget_quotes/);
});

test("drawing drafts are gated from every existing assignment creation route", () => {
  const routes = readFileSync(resolve("server/routes.ts"), "utf8");
  const gate = 'externalSource === "PDF_DRAWING"';
  assert.equal(routes.split(gate).length - 1, 3);
  assert.match(routes, /Drawing draft cannot be assigned before administrator approval and recorded client acceptance/);
});

test("acceptance conversion changes only scope records and explicitly reports no live side effects", () => {
  const repository = readFileSync(resolve("server/drawing-workflow-repository.ts"), "utf8");
  assert.match(repository, /INSERT INTO job_locations/);
  assert.match(repository, /INSERT INTO job_location_tasks/);
  assert.match(repository, /external_source = 'PDF_DRAWING_ACCEPTED'/);
  assert.match(repository, /contractorsAllocated: 0/);
  assert.match(repository, /messagesSent: 0/);
  assert.match(repository, /paymentsTriggered: 0/);
  assert.doesNotMatch(repository, /INSERT INTO (job_assignments|contractor_payments|contractor_messages)/i);
});

function packForm(pdfs: Array<{ name: string; bytes: Buffer }>) {
  const form = new FormData();
  form.append("projectTitle", "Three-sheet extension test");
  form.append("location", "Synthetic site");
  for (const { name, bytes } of pdfs) {
    form.append("drawingFile", new Blob([Uint8Array.from(bytes)], { type: "application/pdf" }), name);
  }
  return form;
}
const fixturePdf = (name: string) => ({ name: `${name}.pdf`, bytes: Buffer.from(`%PDF-1.4\n${name}\n%%EOF`) });

test("one upload captures all three original PDFs in exactly one unresolved draft", async () => {
  await withServer(true, async (base, repository) => {
    const sheets = ["Existing", "Proposed", "Roof"].map(fixturePdf);
    const response = await fetch(base + "/api/drawing-intakes", { method: "POST", body: packForm(sheets) });
    assert.equal(response.status, 201);
    assert.equal(repository.created.length, 1);
    const draft = repository.created[0];
    assert.deepEqual([draft, ...draft.additionalFiles!].map(file => [file.filename, file.buffer]),
      sheets.map(sheet => [sheet.name, sheet.bytes]));
    assert.deepEqual(draft.analysis.workItems, []);
  });
});

test("a mixed pack or a duplicate PDF creates no partial draft", async () => {
  await withServer(true, async (base, repository) => {
    const existing = fixturePdf("Existing");
    for (const sheets of [
      [existing, { name: "Unsupported.dwg", bytes: Buffer.from("not a PDF") }],
      [existing, { ...existing, name: "Renamed.pdf" }],
    ]) {
      const response = await fetch(base + "/api/drawing-intakes", { method: "POST", body: packForm(sheets) });
      assert.equal(response.status, 400);
    }
    assert.equal(repository.created.length, 0);
  });
});

test("pack count, per-file size, and combined size reject the entire upload", async () => {
  await withServer(true, async (base, repository) => {
    const fileOfSize = (size: number, id: number) => {
      const bytes = Buffer.alloc(size);
      bytes.write(`%PDF-1.4 ${id}`);
      return { name: `Scale-${id}.pdf`, bytes };
    };
    const mib = 1024 * 1024;
    for (const [sheets, error] of [
      [Array.from({ length: 11 }, (_, i) => fixturePdf(String(i))), /at most 10/],
      [[fileOfSize(16 * mib, 1)], /15 MB/],
      [Array.from({ length: 4 }, (_, i) => fileOfSize(13 * mib, i)), /50 MB/],
    ] as const) {
      const response = await fetch(base + "/api/drawing-intakes", { method: "POST", body: packForm(sheets) });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, error);
    }
    assert.equal(repository.created.length, 0);
  });
});

test("draft pack binds JSON as text for the Drizzle-shared PostgreSQL client", async () => {
  const parsed: unknown[] = [];
  const tx = async (query: TemplateStringsArray, ...values: unknown[]) => {
    const sql = query.join("$param");
    if (sql.includes("INSERT INTO project_source_import") || sql.includes("INSERT INTO drawing_intake (")) {
      const index = query.findIndex(part => part.startsWith("::text)::jsonb"));
      assert.ok(index > 0, sql);
      assert.equal(typeof values[index - 1], "string");
      parsed.push(JSON.parse(values[index - 1] as string));
    }
    assert.ok(values.every(v => v === null || ["string", "number", "boolean"].includes(typeof v)));
    if (sql.includes("SELECT id, job_id, status")) return [];
    return [{ id: "synthetic-id" }];
  };
  const sql = {
    json() { throw new Error("JSON object wrappers are incompatible with the shared client"); },
    async begin<T>(fn: (call: typeof tx) => Promise<T>) { return fn(tx); },
  };
  const repo = new PostgresDrawingWorkflowRepository(sql as unknown as ConstructorParameters<typeof PostgresDrawingWorkflowRepository>[0]);
  const analysis = createUnresolvedDrawingAnalysis();
  const result = await repo.createDraft({
    projectTitle: "Upload fixture", location: "Not a client site", clientName: null,
    filename: "Existing.pdf", mimeType: "application/pdf", buffer: fixturePdf("Existing").bytes,
    additionalFiles: [{ filename: "Roof.pdf", mimeType: "application/pdf", buffer: fixturePdf("Roof").bytes }],
    analysis,
  });
  assert.equal((result as { file_count: number }).file_count, 2);
  assert.deepEqual(parsed[1], analysis);
  assert.equal((parsed[0] as { fileCount: number }).fileCount, 2);
});


test("working estimate PDF is private, revision-specific and downloaded without redirect", async () => {
  const url = "/api/drawing-intakes/985ae36f-730a-4839-93c0-03451d7a37db/working-estimate/example-v1/report";
  await withServer(false, async base => {
    const response = await fetch(base + url, { redirect: "manual" });
    assert.equal(response.status, 401);
  });
  await withServer(true, async base => {
    const response = await fetch(base + url, { redirect: "manual" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.match(response.headers.get("content-disposition") ?? "", /attachment/);
    assert.equal(await response.text(), "%PDF-1.4\nTest report");
    assert.equal((await fetch(base + url.replace("example-v1", "old-revision"))).status, 404);
    assert.equal((await fetch(base + url.replace("985ae36f-730a-4839-93c0-03451d7a37db", "invalid"))).status, 404);
  });
});


test("private report upload requires administrator and same-origin browser, binds exact revision and passes exact bytes", async () => {
  const url = "/api/drawing-intakes/985ae36f-730a-4839-93c0-03451d7a37db/working-estimate/example-v1/report";
  const bytes = "%PDF-1.4\nExact test report";
  const form = () => { const data = new FormData(); data.append("reportFile", new Blob([bytes], {type: "application/pdf"}), "Private estimate.pdf"); return data; };
  await withServer(false, async (base, repo) => {
    assert.equal((await fetch(base + url, {method: "POST", headers: {Origin: base, "Sec-Fetch-Site": "same-origin"}, body: form()})).status, 401);
    assert.equal(repo.attached.length, 0);
  });
  await withServer(true, async (base, repo) => {
    assert.equal((await fetch(base + url, {method: "POST", headers: {Origin: "https://foreign.example", "Sec-Fetch-Site": "cross-site"}, body: form()})).status, 403);
    assert.equal((await fetch(base + url.replace("example-v1","old"), {method: "POST", headers: {Origin: base, "Sec-Fetch-Site": "same-origin"}, body: form()})).status, 409);
    const response = await fetch(base + url, {method: "POST", headers: {Origin: base, "Sec-Fetch-Site": "same-origin"}, body: form()});
    assert.equal(response.status, 201);
    assert.equal(repo.attached.length, 1);
    assert.equal(repo.attached[0].bytes.toString(), bytes);
    assert.equal(repo.attached[0].filename, "Private estimate.pdf");
  });
});

test("drawing draft and saved sheet removals require administrator, origin, and exact target",async()=>{
 const id="985ae36f-730a-4839-93c0-03451d7a37db",sourceHash="a".repeat(64);
 await withServer(false,async(base,repo)=>{
  assert.equal((await fetch(base+"/api/drawing-intakes/"+id,{method:"DELETE",headers:{Origin:base,"Sec-Fetch-Site":"same-origin","Content-Type":"application/json"},body:JSON.stringify({jobId:"draft"})})).status,401);
  assert.equal(repo.removed.length,0);
 });
 await withServer(true,async(base,repo)=>{
  const url=base+"/api/drawing-intakes/"+id;
  const valid={Origin:base,"Sec-Fetch-Site":"same-origin","Content-Type":"application/json"};
  const remove=(path:string,body:unknown,headers=valid)=>fetch(url+path,{method:"DELETE",headers,body:JSON.stringify(body)});
  assert.equal((await remove("",{jobId:"draft"},{...valid,Origin:"https://other.example"})).status,403);
  assert.equal((await remove("/file/2",{jobId:"draft",sourceHash:"invalid"})).status,400);
  assert.equal((await remove("/file/11",{jobId:"draft",sourceHash})).status,404);
  assert.equal(repo.removed.length,0);
  assert.equal((await remove("/file/2",{jobId:"draft",sourceHash})).status,200);
  assert.deepEqual(repo.removed[0],{id,jobId:"draft",position:2,hash:sourceHash,actor:"drawing-reviewer"});
  assert.equal((await remove("",{jobId:"draft"})).status,200);
  assert.deepEqual(repo.removed[1],{id,jobId:"draft",actor:"drawing-reviewer"});
 });
});

test("multipart replay requires admin, exercises the price hold and never creates a draft",async()=>{
  for(const admin of [true,false])await withServer(admin,async(base,repository)=>{
    const form=new FormData();
    form.append("drawingFile",new Blob(["%PDF-1.4\n%%EOF"]),"check.pdf");
    const result=await fetch(base+"/api/drawing-intakes/replay",{method:"POST",body:form});
    assert.equal(result.status,admin?200:401);
    if(admin){
      const data=await result.json();
      assert.equal(data.pricing.totals,null);
      assert.equal(data.saved,false);
      assert.ok(data.analysis.unresolvedItems.length);
    }
    assert.equal(repository.created.length,0);
  });
});
