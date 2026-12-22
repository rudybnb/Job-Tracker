export type OfficeStage = "Triage" | "Queued" | "Working" | "Needs review" | "Done";
export type TimedOfficeWork<R extends string = string> = {
  id: number;
  to: R;
  instruction: string;
  stage: OfficeStage;
  /** Client-side demo stage timestamp, not a production agent clock. */
  stageSince?: number;
  /** Measured simulated run, frozen on moving to review. */
  lastRunMs?: number;
  /** Present only for server-recorded, completed check units. */
  progressDone?: number;
  progressTotal?: number;
};

const priority: Record<OfficeStage, number> = {
  Working: 0, "Needs review": 1, Queued: 2, Triage: 3, Done: 4,
};

/** At most one note per desk: an actually running task takes precedence.
 * The explicit task ID and count prevent overlapping notes or hidden extra work. */
export function selectOfficeTask<R extends string>(work: readonly TimedOfficeWork<R>[], recipient: R) {
  const open = work.filter(task => task.to === recipient && task.stage !== "Done");
  open.sort((a,b) => priority[a.stage] - priority[b.stage] || a.id - b.id);
  return { task: open[0], extra: Math.max(0,open.length - 1) };
}

export function transitionOfficeTask<R extends string>(task: TimedOfficeWork<R>, stage: OfficeStage, now: number): TimedOfficeWork<R> {
  if (task.stage === stage) return task;
  // Only measure a run after "Simulate start". Do not invent timing for a sample
  // that started life in review or continue a clock after it finishes.
  const measured = stage === "Needs review" && task.stage === "Working" && task.stageSince !== undefined
    ? Math.max(0, now - task.stageSince) : stage === "Done" ? task.lastRunMs : undefined;
  return { ...task, stage, stageSince: now, lastRunMs: measured };
}

export function formatOfficeElapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000);
  const pad = (value: number) => String(value).padStart(2,"0");
  return seconds >= 3600
    ? pad(Math.floor(seconds/3600))+":"+pad(Math.floor(seconds/60)%60)+":"+pad(seconds%60)
    : pad(Math.floor(seconds/60))+":"+pad(seconds%60);
}

export function shortOfficeInstruction(instruction: string, length = 58): string {
  const cleaned = instruction.replace(/^Sample:\s*/i,"").replace(/\s+/g," ").trim();
  const chars = Array.from(cleaned);
  if (chars.length <= length) return cleaned;
  const prefix = chars.slice(0,length-1).join("");
  const ending = prefix.lastIndexOf(" ");
  return (ending >= length*0.60 ? prefix.slice(0,ending) : prefix).trimEnd()+"…";
}

export function officeTaskNote(task: TimedOfficeWork, now: number) {
  const timed = task.stageSince === undefined ? undefined : formatOfficeElapsed(now-task.stageSince);
  const live=Number.isInteger(task.progressDone)&&task.progressTotal===3;
  const step=live?Math.max(0,Math.min(3,task.progressDone!)):task.stage==="Triage"?0:task.stage==="Queued"?1:task.stage==="Working"?2:3;
  const duration = task.stage === "Needs review" || task.stage === "Done"
    ? task.lastRunMs === undefined ? "No timed run" : "Run "+(live&&task.lastRunMs<1000?"<1s":formatOfficeElapsed(task.lastRunMs))
    : (task.stage === "Working" ? "Active " : "Wait ") + (timed ?? "—");
  return {
    text: shortOfficeInstruction(task.instruction), duration, step,
    label: live ? "Saved-record checks completed "+step+" of 3" : task.stage === "Triage" ? "Awaiting assignment" : "Workflow stage "+step+" of 3",
    percent:live?Math.round(step/3*100):undefined,
    // Step counts indicate demo workflow state, never a real completion percentage.
  };
}
