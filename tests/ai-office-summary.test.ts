import assert from "node:assert/strict";
import test from "node:test";
import { officeJobStatus, pounds, type OfficeIntake } from "../shared/ai-office-summary";

const draft: OfficeIntake = {
  id: "review / 1", job_title: "Example extension", client_name: null,
  location: null, status: "REVIEW_REQUIRED", file_count: 4,
  current_build_cost: null,
};

test("a draft needing review never exposes an old cost", () => {
  const view = officeJobStatus({ ...draft, current_build_cost: 1250.45 });
  assert.equal(view.status, "Review required");
  assert.equal(view.buildCost, null);
  assert.ok(view.action);
  assert.equal(view.reviewLink, "/upload?drawing=review%20%2F%201");
});
test("a current approved cost is read only as build cost", () => {
  const view = officeJobStatus({ ...draft, status: "APPROVED", current_build_cost: 1250.45 });
  assert.equal(view.status, "Build cost recorded");
  assert.equal(pounds.format(view.buildCost!), "£1,250.45");
  assert.equal(view.action, null);
});
test("an invalid cost never appears, but an explicit zero is preserved", () => {
  assert.equal(officeJobStatus({ ...draft, status: "CONVERTED", current_build_cost: NaN }).buildCost, null);
  assert.equal(officeJobStatus({ ...draft, status: "CONVERTED", current_build_cost: 0 }).buildCost, 0);
  assert.equal(officeJobStatus({ ...draft, status: "UNKNOWN", current_build_cost: 1 }).buildCost, null);
});
