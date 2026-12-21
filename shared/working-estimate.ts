import { z } from "zod";

export const phases = {
  shell: "Shell",
  closeUp: "Close-up and plaster",
  finishes: "Client finishes",
  handover: "Clean, snag and handover",
} as const;
export const drawingTypes = {
  planning: "Planning",
  existing: "Existing plans",
  proposed: "Proposed plans",
  structural: "Structural",
} as const;
export const drawingStatuses = {
  checked: "Checked",
  reference: "Reference only",
  partial: "Partly checked",
  pending: "Not checked",
  missing: "Missing",
  notRequired: "Not required",
} as const;
const money = z.number().int().min(0).max(100_000_000_000);
const label = z.string().trim().min(1).max(240);
export const drawingFileHash = z.string().regex(/^[a-f0-9]{64}$/);
const drawingCheck = z.object({
  status: z.enum(["checked", "reference", "partial", "pending", "missing", "notRequired"]),
  evidence: label,
});
export const workingEstimateSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  sourceTitle: label,
  sourceLibraryId: z.string().regex(/^libfile_[A-Za-z0-9_-]{6,240}$/).optional(),
  buildCost: money,
  markup: money,
  exVat: money,
  illustrativeVat: money.nullable(),
  totalWithIllustrativeVat: money.nullable(),
  phases: z.object({ shell: money, closeUp: money, finishes: money, handover: money }),
  options: z.array(z.object({ label, total: money, includesIllustrativeVat: z.boolean() })).max(30),
  drawingChecks: z.object({ planning: drawingCheck, existing: drawingCheck, proposed: drawingCheck, structural: drawingCheck }),
  nextCheck: label,
}).strict().superRefine((value, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (value.buildCost + value.markup !== value.exVat) issue("exVat", "Build cost plus markup must equal the ex-VAT total.");
  if (Object.values(value.phases).reduce((a, b) => a + b, 0) !== value.exVat) issue("phases", "Four ex-VAT phases must add to the base ex-VAT total.");
  if (value.totalWithIllustrativeVat !== (value.illustrativeVat === null ? null : value.exVat + value.illustrativeVat))
    issue("totalWithIllustrativeVat", "Illustrative VAT and the VAT-inclusive total must reconcile.");
});
export type WorkingEstimate = z.infer<typeof workingEstimateSchema>;

export const workingEstimateLinkSchema = z.object({
  intakeId: z.string().uuid(),
  fileHashes: z.array(drawingFileHash).min(1).max(10).refine(hashes => new Set(hashes).size === hashes.length),
  estimate: workingEstimateSchema,
}).strict();
export type WorkingEstimateLink = z.infer<typeof workingEstimateLinkSchema>;
