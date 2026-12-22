import { z } from "zod";
export const OFFICE_AGENT_CHECK_KIND = "CHECK_SAVED_ESTIMATE" as const;
export const estimateCheckRequestSchema = z.object({
  requestId: z.string().uuid(),
  intakeId: z.string().uuid(),
  revision: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  recipient: z.enum(["manager", "est"]),
  instruction: z.string().trim().min(1).max(1000),
}).strict();
export type EstimateCheckRequest = z.infer<typeof estimateCheckRequestSchema>;
export interface OfficeEstimateJob {
  intakeId: string; title: string; location: string | null; revision: string;
}
export interface OfficeCheckFinding { title: string; outcome: "verified" | "attention"; detail: string }
export interface OfficeCheckResult {
  summary: string; checks: OfficeCheckFinding[]; attention: string[];
  // An estimate check is never an approval, quote, order or trade assignment.
  revision: string; directPence?: number; exVatPence?: number; totalPence?: number | null;
}
export interface LiveOfficeTask {
  id: number; to: "est"; instruction: string; stage: "Queued" | "Working" | "Needs review" | "Done";
  stageSince: number; lastRunMs?: number;
  progressDone: number; progressTotal: number;
  intakeId: string; revision: string; jobTitle: string;
  result: OfficeCheckResult | null;
}
export interface LiveOfficeState {
  available: true; serverNow:number; jobs: OfficeEstimateJob[]; tasks: LiveOfficeTask[];
}
export function isSavedEstimateCheck(instruction: string): boolean {
  // A bounded capability rather than arbitrary natural-language execution.
  // Reject requests whose scope implies repricing, measuring or side effects.
  const q=instruction.toLowerCase();
  return /\b(check|verify|review|audit|reconcile|validate|test)\b/.test(q)
    && /\b(estimate|report|phase totals|drawing pack|buying schedule|pricing breakdown)\b/.test(q)
    && !/\b(send|email|text|contact|order|buy|purchase|approve|accept|issue|delete|cancel|change|update|calculate|measure|remeasure|reprice|quote|create|place|payment|pay|assign)\b/.test(q);
}
