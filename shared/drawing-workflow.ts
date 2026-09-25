import { z } from "zod";

const evidenceText = z.string().trim().min(1);
const nonNegative = z.number().finite().nonnegative();

export const drawingAnalysisSchema = z.object({
  extractionEngine: z.string().trim().min(1),
  scale: z.object({
    value: z.string().trim().nullable(),
    sourceEvidence: z.string().trim(),
    status: z.enum(["UNRESOLVED", "CONFIRMED"]),
  }),
  rooms: z.array(z.object({
    name: evidenceText,
    level: z.string().trim().nullable().default(null),
    sourceEvidence: evidenceText,
    dimensions: z.object({
      length: nonNegative.nullable(),
      width: nonNegative.nullable(),
      height: nonNegative.nullable(),
      unit: z.string().trim().nullable(),
      sourceEvidence: z.string().trim(),
    }),
  })),
  openingsAndSymbols: z.array(z.object({
    roomName: z.string().trim().nullable(),
    kind: z.enum(["DOOR", "WINDOW", "SYMBOL", "OTHER"]),
    description: evidenceText,
    quantity: nonNegative.nullable(),
    dimensions: z.string().trim().nullable(),
    sourceEvidence: evidenceText,
  })),
  measuredQuantities: z.array(z.object({
    roomName: z.string().trim().nullable(),
    description: evidenceText,
    quantity: nonNegative,
    unit: evidenceText,
    sourceEvidence: evidenceText,
  })),
  workItems: z.array(z.object({
    roomName: evidenceText,
    stage: z.enum(["FIRST_FIX", "SECOND_FIX", "OTHER"]),
    trade: evidenceText,
    description: evidenceText,
    quantity: nonNegative,
    unit: evidenceText,
    sourceEvidence: evidenceText,
    resources: z.array(z.object({
      category: z.enum(["MATERIAL", "LABOUR", "PLANT"]),
      description: evidenceText,
      quantity: nonNegative,
      unit: evidenceText,
      unitRate: nonNegative,
      rateEvidence: evidenceText,
    })),
  })),
  assumptions: z.array(z.object({ description: evidenceText, approved: z.boolean() })),
  allowances: z.array(z.object({ description: evidenceText, amount: nonNegative, approved: z.boolean() })),
  unresolvedItems: z.array(z.object({
    description: evidenceText,
    status: z.enum(["OPEN", "RESOLVED", "ACCEPTED_AS_ASSUMPTION"]),
    resolution: z.string().trim().nullable(),
  })),
  clientSelectedFinishes: z.array(z.object({
    roomName: z.string().trim().nullable(),
    description: evidenceText,
    selectionStatus: z.enum(["NOT_SELECTED", "CLIENT_SELECTED"]),
    notes: z.string().trim().nullable(),
  })),
});

export type DrawingAnalysis = z.infer<typeof drawingAnalysisSchema>;

export function createUnresolvedDrawingAnalysis(): DrawingAnalysis {
  return {
    extractionEngine: "none-connected",
    scale: { value: null, sourceEvidence: "", status: "UNRESOLVED" },
    rooms: [],
    openingsAndSymbols: [],
    measuredQuantities: [],
    workItems: [],
    assumptions: [],
    allowances: [],
    unresolvedItems: [{
      description: "No drawing extraction engine is connected. An administrator must review the PDF and enter only drawing-supported information.",
      status: "OPEN",
      resolution: null,
    }],
    clientSelectedFinishes: [],
  };
}

export function getDrawingApprovalIssues(analysis: DrawingAnalysis): string[] {
  const issues: string[] = [];
  if (analysis.scale.status !== "CONFIRMED" || !analysis.scale.value || !analysis.scale.sourceEvidence) {
    issues.push("Drawing scale must be confirmed with source evidence.");
  }
  if (analysis.rooms.length === 0) issues.push("At least one drawing-supported room is required.");
  if (analysis.workItems.length === 0) issues.push("At least one reviewed work item is required.");

  const roomNames = new Set(analysis.rooms.map((room) => room.name.toLowerCase()));
  for (const room of analysis.rooms) {
    const values = [room.dimensions.length, room.dimensions.width, room.dimensions.height];
    if (values.some((value) => value !== null) && (!room.dimensions.unit || !room.dimensions.sourceEvidence)) {
      issues.push(`Dimensions for ${room.name} need a unit and source evidence.`);
    }
  }
  for (const item of analysis.workItems) {
    if (!roomNames.has(item.roomName.toLowerCase())) {
      issues.push(`Work item room "${item.roomName}" is not in the reviewed room list.`);
    }
  }
  if (analysis.assumptions.some((item) => !item.approved)) issues.push("All assumptions must be approved.");
  if (analysis.allowances.some((item) => !item.approved)) issues.push("All allowances must be approved.");
  if (analysis.unresolvedItems.some((item) => item.status === "OPEN")) issues.push("Open unresolved items must be resolved or explicitly accepted as assumptions.");
  return issues;
}

export function calculateBudgetQuoteTotals(analysis: DrawingAnalysis) {
  const totals = { MATERIAL: 0, LABOUR: 0, PLANT: 0, ALLOWANCE: 0, grandTotal: 0 };
  for (const item of analysis.workItems) {
    for (const resource of item.resources) totals[resource.category] += resource.quantity * resource.unitRate;
  }
  totals.ALLOWANCE = analysis.allowances.reduce((sum, allowance) => sum + allowance.amount, 0);
  totals.MATERIAL = roundMoney(totals.MATERIAL);
  totals.LABOUR = roundMoney(totals.LABOUR);
  totals.PLANT = roundMoney(totals.PLANT);
  totals.ALLOWANCE = roundMoney(totals.ALLOWANCE);
  totals.grandTotal = roundMoney(totals.MATERIAL + totals.LABOUR + totals.PLANT + totals.ALLOWANCE);
  return totals;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
