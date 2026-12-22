import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type {AddressInfo} from "node:net";
import { isSavedEstimateCheck } from "../shared/ai-office-live";
import { officeTaskNote } from "../shared/ai-office-task-note";
import { createOfficeAgentRouter } from "../server/ai-office-agent-route";
import { readFileSync } from "node:fs";
test("connected instruction scope does not authorize orders, repricing, approvals or measured take-off",()=>{
  assert.equal(isSavedEstimateCheck("Check the saved Charterhouse estimate"),true);
  assert.equal(isSavedEstimateCheck("Check the buying schedule"),true);
  for (const q of ["Send the estimate to the client","Check estimate and approve quote","Measure drawing dimensions","Order materials","Check estimate then reprice","Check and buy materials","Approve the quote"])assert.equal(isSavedEstimateCheck(q),false,q);
});
test("live progress counts real completed checks; clock does not invent progress",()=>{
  const task={id:1,to:"est",instruction:"Check saved estimate",stage:"Working" as const,stageSince:1000,progressDone:1,progressTotal:3};
  assert.equal(officeTaskNote(task,3000).percent,33);
  assert.equal(officeTaskNote(task,120000).percent,33);
  assert.equal(officeTaskNote({...task,progressDone:2},3000).percent,67);
  assert.equal(officeTaskNote({...task,stage:"Needs review",progressDone:3,lastRunMs:550},3000).duration,"Run <1s");
});
test("additive task migration only creates isolated task data and indexes",()=>{
  const sql=readFileSync("migrations/0029_ai_office_estimate_checks.sql","utf8");
  assert.match(sql,/CREATE TABLE ai_office_task/);
  assert.match(sql,/CREATE UNIQUE INDEX ai_office_one_active_estimate_check/);
  assert.doesNotMatch(sql,/ALTER TABLE|DELETE FROM|UPDATE jobs|DROP TABLE|TRUNCATE/i);
});
test("route only accepts admin same-origin read-only estimate tasks, kicks worker, and records seen only",async()=>{
  const created:any[]=[];let kicked=0;let seen=0;
  const store={ready:async()=>true,state:async()=>({available:true as const,serverNow:123,jobs:[],tasks:[]}),enqueue:async(body:any,actor:string)=>{created.push({body,actor});return {id:1,reused:false};},acknowledge:async(id:number)=>{seen=id;return {id};}};
  const app=express();app.use(express.json());app.use((req,_res,next)=>{if(req.get("x-test-admin")==="yes")(req as any).session={role:"admin",username:"fixture-admin"};next();});
  app.use(createOfficeAgentRouter(store,()=>{kicked++}));
  const server=app.listen(0,"127.0.0.1");
  await new Promise<void>(resolve=>server.once("listening",()=>resolve()));
  const base="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const body={requestId:"d3c68298-f462-43c6-aa68-a5294b1eecdf",intakeId:"985ae36f-730a-4839-93c0-03451d7a37db",revision:"test",recipient:"manager",instruction:"Check saved estimate"};
  const send=(input:any,headers:any={})=>fetch(base+"/api/ai-office/tasks",{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(input)});
  const valid={"x-test-admin":"yes",origin:base,"Sec-Fetch-Site":"same-origin"};
  try{
    assert.equal((await fetch(base+"/api/ai-office/tasks")).status,401);
    assert.equal((await send(body)).status,401);
    assert.equal((await send(body,{"x-test-admin":"yes",origin:"https://foreign.example","Sec-Fetch-Site":"cross-site"})).status,403);
    assert.equal((await send({...body,instruction:"Approve the estimate and send the quote"},valid)).status,400);
    assert.equal((await send({...body,recipient:"mat"},valid)).status,400);
    assert.equal(created.length,0);
    assert.equal((await send(body,valid)).status,201);assert.equal(kicked,1);assert.equal(created[0].actor,"fixture-admin");
    assert.equal((await fetch(base+"/api/ai-office/tasks/1/reviewed",{method:"POST",headers:valid})).status,200);assert.equal(seen,1);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
