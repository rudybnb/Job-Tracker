import assert from "node:assert/strict";
import test from "node:test";
import { officeJobStatus } from "../shared/ai-office-summary.ts";
import { workingEstimateLinkSchema, workingEstimateSchema, type WorkingEstimate } from "../shared/working-estimate.ts";

const example: WorkingEstimate = {
  schemaVersion: 1, revision: "example-v1", sourceTitle: "Detailed estimate",
  buildCost: 100_000, markup: 30_000, exVat: 130_000,
  illustrativeVat: 26_000, totalWithIllustrativeVat: 156_000,
  phases: { shell: 75_000, closeUp: 30_000, finishes: 20_000, handover: 5_000 },
  options: [{ label: "Extra option", total: 15_000, includesIllustrativeVat: true }],
  drawingChecks: {
    planning: { status: "reference", evidence: "Architectural pack" },
    existing: { status: "checked", evidence: "Sheet 1" },
    proposed: { status: "checked", evidence: "Sheet 2" },
    structural: { status: "partial", evidence: "Open steel length check" },
  },
  nextCheck: "Check steel lengths before fixing the price.",
};
test("working estimates reconcile in pence with options outside base", () => {
  assert.deepEqual(workingEstimateSchema.parse(example), example);
  for (const diff of [{ markup: 29_999 }, { exVat: 130_001 }, { illustrativeVat: null },
    { totalWithIllustrativeVat: 156_001 }, { phases: { ...example.phases, handover: 5_001 } }]) {
    assert.equal(workingEstimateSchema.safeParse({ ...example, ...diff }).success, false);
  }
});
test("binding requires an exact intake, unique file fingerprints and a constrained Library reference", () => {
  const input = { intakeId: "985ae36f-730a-4839-93c0-03451d7a37db", fileHashes: ["a".repeat(64)], estimate: example };
  assert.equal(workingEstimateLinkSchema.safeParse(input).success, true);
  assert.equal(workingEstimateLinkSchema.safeParse({ ...input, fileHashes: ["a".repeat(64), "a".repeat(64)] }).success, false);
  assert.equal(workingEstimateLinkSchema.safeParse({ ...input, estimate: { ...example, sourceLibraryId: "https://unrelated.example" } }).success, false);
});
test("a linked working estimate is not an approved quote and stale drawings cannot show it", () => {
  const row = { id: "test", job_title: "Example", client_name: null, location: null, status: "REVIEW_REQUIRED", file_count: 4, current_build_cost: null };
  assert.equal(officeJobStatus({ ...row, working_estimate: example }).buildCost, 1_000);
  assert.equal(officeJobStatus({ ...row, working_estimate: example }).status, "Working estimate · review required");
  const stale = officeJobStatus({ ...row, working_estimate: example, estimate_needs_recheck: true });
  assert.equal(stale.estimate, null);
  assert.equal(stale.buildCost, null);
  assert.equal(stale.status, "Estimate needs recheck");
});
