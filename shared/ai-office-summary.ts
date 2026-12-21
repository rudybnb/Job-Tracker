export type OfficeIntake = {
  id: string;
  job_title: string;
  client_name: string | null;
  location: string | null;
  status: string;
  file_count: number;
  current_build_cost: number | null;
};

export const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });

export function officeJobStatus(row: OfficeIntake) {
  const current = row.status === "APPROVED" || row.status === "CONVERTED";
  const buildCost = current && typeof row.current_build_cost === "number" &&
    Number.isFinite(row.current_build_cost) && row.current_build_cost >= 0 ? row.current_build_cost : null;
  return {
    buildCost,
    status: row.status === "REVIEW_REQUIRED" ? "Review required" :
      current && buildCost !== null ? "Build cost recorded" : "Price not recorded",
    action: row.status === "REVIEW_REQUIRED" ? "Review the drawing take-off before pricing." : null,
    reviewLink: "/upload?drawing=" + encodeURIComponent(row.id),
  };
}
