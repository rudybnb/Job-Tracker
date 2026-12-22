import { workingEstimateSchema } from "./working-estimate";

export type OfficeIntake = {
  id: string;
  job_id?: string;
  supporting_evidence_count?: number;
  job_title: string;
  client_name: string | null;
  location: string | null;
  status: string;
  file_count: number;
  current_build_cost: number | null;
  working_estimate?: unknown;
  estimate_needs_recheck?: boolean;
  working_estimate_report_available?: boolean;
};

export const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });

export function officeJobStatus(row: OfficeIntake) {
  const current = row.status === "APPROVED" || row.status === "CONVERTED";
  const buildCost = current && typeof row.current_build_cost === "number" &&
    Number.isFinite(row.current_build_cost) && row.current_build_cost >= 0 ? row.current_build_cost : null;
  const parsed = workingEstimateSchema.safeParse(row.working_estimate);
  const needsRecheck = row.estimate_needs_recheck === true;
  const estimate = !needsRecheck && parsed.success ? parsed.data : null;
  return {
    estimate,
    buildCost: needsRecheck ? null : estimate ? estimate.buildCost / 100 : buildCost,
    status: needsRecheck ? "Estimate needs recheck" : estimate ? "Working estimate · review required" : row.status === "REVIEW_REQUIRED" ? "Review required" :
      current && buildCost !== null ? "Build cost recorded" : "Price not recorded",
    action: needsRecheck ? "Recheck pricing against the revised drawings." : estimate ? estimate.nextCheck : row.status === "REVIEW_REQUIRED" ? "Review the drawing take-off before pricing." : null,
    reviewLink: "/upload?drawing=" + encodeURIComponent(row.id),
  };
}
