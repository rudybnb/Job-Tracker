import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { createJobEvidenceRouter, validateEvidence, EvidenceError, MAX_EVIDENCE_BYTES } from "../server/job-evidence";
const png=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
const audio=Buffer.from("RIFF\0\0\0\0WAVEfmt ");
test("evidence kinds, signatures and size limits are enforced",()=>{
 assert.equal(validateEvidence("finish","kitchen.png",png).mime,"image/png");
 assert.equal(validateEvidence("voice","note.wav",audio).mime,"audio/wav");
 assert.equal(validateEvidence("finish","specification.pdf",Buffer.from("%PDF-1.7")).mime,"application/pdf");
 assert.equal(validateEvidence("finish","supplier.csv",Buffer.from("item,price\ntap,120")).mime,"text/csv");
 for(const args of [["voice","kitchen.png",png],["finish","audio.wav",audio],["finish","bad.png",Buffer.from("<svg/>")],["finish","bad.svg",Buffer.from("<svg/>")],["finish","huge.png",Buffer.alloc(MAX_EVIDENCE_BYTES+1)] ] as const){assert.throws(()=>validateEvidence(...args),EvidenceError);}
});
test("migration is additive and evidence belongs to the underlying job rather than the estimate",()=>{
 const sql=readFileSync("migrations/0030_job_evidence.sql","utf8");assert.match(sql,/REFERENCES jobs\(id\)/);assert.match(sql,/UNIQUE\(job_id, kind, source_hash\)/);assert.doesNotMatch(sql,/ALTER TABLE|DELETE FROM|UPDATE jobs|DROP TABLE|TRUNCATE/i);
});
test("private upload and download, job separation, same-origin constraint and invalid input",async()=>{
 const rows:any[]=[];const store={jobs:async()=>[{id:"a"},{id:"b"}],list:async(j:string)=>rows.filter(r=>r.jobId===j).map(({bytes,...r})=>r),save:async(j:string,f:any)=>{const row={jobId:j,id:String(rows.length+1),...f};rows.push(row);return {id:row.id,reused:false};},download:async(j:string,id:string)=>{const r=rows.find(r=>r.jobId===j&&r.id===id);if(!r)throw new EvidenceError("Attachment not found.",404);return {filename:r.filename,buffer:r.bytes};}};
 const app=express();app.use((req,_res,next)=>{if(req.get("x-test-admin")==="yes")(req as any).session={role:"admin",username:"fixture"};next();});
 // Store fixture intentionally only implements public methods.
 app.use(createJobEvidenceRouter(store as any));const server=app.listen(0,"127.0.0.1");await new Promise<void>(r=>server.once("listening",()=>r()));const base="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 const valid={"x-test-admin":"yes",origin:base,"Sec-Fetch-Site":"same-origin"};
 const file=(kind:string,name:string,bytes:Buffer,headers=valid)=>{const body=new FormData();body.set("kind",kind);body.set("context","Kitchen, supplier preferred");body.set("evidenceFile",new Blob([Uint8Array.from(bytes)]),name);return fetch(base+"/api/job-evidence/a",{method:"POST",headers,body});};
 try{
  assert.equal((await fetch(base+"/api/job-evidence/jobs")).status,401);
  assert.equal((await file("finish","reference.png",png,{"x-test-admin":"yes",origin:"https://example.com","Sec-Fetch-Site":"cross-site"})).status,403);
  assert.equal((await file("finish","bad.png",audio)).status,400);
  assert.equal(rows.length,0);
  assert.equal((await file("finish","reference.png",png)).status,201);
  assert.equal((await file("voice","note.wav",audio)).status,201);
  assert.equal(rows.length,2);
  const list=await fetch(base+"/api/job-evidence/a",{headers:valid});assert.equal(list.status,200);assert.equal((await list.json()).length,2);assert.equal(list.headers.get("cache-control"),"private, no-store");
  const other=await fetch(base+"/api/job-evidence/b/1",{headers:valid});assert.equal(other.status,404);
  const download=await fetch(base+"/api/job-evidence/a/2",{headers:valid});assert.equal(download.status,200);assert.match(download.headers.get("content-disposition")||"",/attachment/);assert.deepEqual(Buffer.from(await download.arrayBuffer()),audio);
  assert.equal((await fetch(base+"/api/job-evidence/a/2")).status,401);
 }finally{await new Promise<void>(r=>server.close(()=>r()));}
});

test("supporting file removal requires same-origin administrator and exact job/file",async()=>{
 const called:any[]=[];
 const repo={remove:async(jobId:string,id:string,actor:string)=>{if(jobId!=="job-a"||id!=="file-a")throw new EvidenceError("Attachment not found.",404);called.push({jobId,id,actor});return {removed:true};}};
 const app=express();app.use((req,_res,next)=>{if(req.get("x-test-admin")==="yes")(req as any).session={role:"admin",username:"fixture"};next();});
 app.use(createJobEvidenceRouter(repo as any));const server=app.listen(0,"127.0.0.1");await new Promise<void>(r=>server.once("listening",()=>r()));const base="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 const path="/api/job-evidence/job-a/file-a",valid={"x-test-admin":"yes",origin:base,"Sec-Fetch-Site":"same-origin"};
 try{
  assert.equal((await fetch(base+path,{method:"DELETE"})).status,401);
  assert.equal((await fetch(base+path,{method:"DELETE",headers:{...valid,origin:"https://other.example"}})).status,403);
  assert.equal((await fetch(base+"/api/job-evidence/job-b/file-a",{method:"DELETE",headers:valid})).status,404);
  const ok=await fetch(base+path,{method:"DELETE",headers:valid});assert.equal(ok.status,200);assert.equal(ok.headers.get("cache-control"),"private, no-store");
  assert.deepEqual(called,[{jobId:"job-a",id:"file-a",actor:"fixture"}]);
 }finally{await new Promise<void>(r=>server.close(()=>r()));}
});
