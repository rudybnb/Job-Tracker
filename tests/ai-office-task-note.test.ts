import assert from "node:assert/strict";
import test from "node:test";
import {formatOfficeElapsed, officeTaskNote, selectOfficeTask, shortOfficeInstruction, transitionOfficeTask, type TimedOfficeWork} from "../shared/ai-office-task-note";
const task: TimedOfficeWork = {id:1,to:"est",instruction:"Check drawing dimensions",stage:"Queued",stageSince:1000};
test("notes show actual current task, not closed tasks or another department",()=>{
  const list=[task,{...task,id:2,stage:"Needs review" as const},{...task,id:3,stage:"Working" as const},{...task,id:4,stage:"Done" as const},{...task,id:5,to:"mat"}];
  assert.equal(selectOfficeTask(list,"est").task?.id,3);assert.equal(selectOfficeTask(list,"est").extra,2);
  assert.equal(selectOfficeTask(list,"mat").task?.id,5);assert.equal(selectOfficeTask(list,"fin").task,undefined);
});
test("timer begins on simulated start, freezes on review, and resets on return",()=>{
  assert.equal(officeTaskNote(task,6000).duration,"Wait 00:05");
  const working=transitionOfficeTask(task,"Working",6000);
  assert.equal(officeTaskNote(working,17000).duration,"Active 00:11");
  assert.equal(officeTaskNote(working,17000).step,2);
  const review=transitionOfficeTask(working,"Needs review",21000);
  assert.equal(officeTaskNote(review,99999).duration,"Run 00:15");assert.equal(officeTaskNote(review,99999).step,3);
  const again=transitionOfficeTask(review,"Queued",100000);assert.equal(officeTaskNote(again,103000).duration,"Wait 00:03");
  assert.equal(again.lastRunMs,undefined);
  assert.equal(selectOfficeTask([transitionOfficeTask(review,"Done",150000)],"est").task,undefined);
});
test("sample review with no recorded run never gets fabricated duration",()=>{
  const review={...task,stage:"Needs review" as const,stageSince:undefined};
  assert.equal(officeTaskNote(review,10000).duration,"No timed run");
  assert.equal(officeTaskNote({...task,stage:"Triage"},5000).step,0);
  assert.equal(formatOfficeElapsed(-2000),"00:00");assert.equal(formatOfficeElapsed(3725000),"01:02:05");
  assert.equal(shortOfficeInstruction("Sample: Check drawing dimensions"),"Check drawing dimensions");
  const note=shortOfficeInstruction("Check a long list of building materials and verify all the required dimensions in the uploaded drawings");
  assert.ok(note.endsWith("…"));assert.ok(note.length<=58);
});
