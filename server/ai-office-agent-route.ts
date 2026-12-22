import express, {type RequestHandler} from "express";
import { estimateCheckRequestSchema, isSavedEstimateCheck } from "../shared/ai-office-live";
import { requireAdmin } from "./integration-review-route";
import { OfficeAgentError, type PostgresOfficeAgent } from "./ai-office-agent";

type Store=Pick<PostgresOfficeAgent,"state"|"enqueue"|"acknowledge"|"ready">;
export function createOfficeAgentRouter(store:Store, kick:()=>void){
  const router=express.Router();
  router.use("/api/ai-office",requireAdmin as RequestHandler,(req,res,next)=>{
    res.setHeader("Cache-Control","private, no-store");
    const origin=req.get("Origin"),site=req.get("Sec-Fetch-Site");
    if((origin&&origin!==`${req.protocol}://${req.get("Host")}`)||site==="cross-site"||site==="same-site"){
      res.status(403).json({error:"Use your signed-in JobTracker office."});return;
    }
    next();
  });
  function actor(req:express.Request){
    const s=req.session as any;
    return String(s?.username||s?.adminName||s?.user?.username||s?.userId||s?.user?.id||"admin").slice(0,160);
  }
  function sameOrigin(req:express.Request){
    return req.get("Sec-Fetch-Site")==="same-origin"&&req.get("Origin")===`${req.protocol}://${req.get("Host")}`;
  }
  function error(res:express.Response,e:unknown){
    if(e instanceof OfficeAgentError){res.status(e.statusCode).json({error:e.message});return;}
    res.status(503).json({error:"Live estimating checks are unavailable. No business records were changed."});
  }
  router.get("/api/ai-office/tasks",async (_req,res)=>{
    try {if(!await store.ready()){res.status(503).json({error:"The real estimating agent is not connected."});return;}res.json(await store.state());}catch(e){error(res,e);}
  });
  router.post("/api/ai-office/tasks",async (req,res)=>{
    if(!sameOrigin(req)){res.status(403).json({error:"Use your signed-in JobTracker office."});return;}
    const body=estimateCheckRequestSchema.safeParse(req.body);
    if(!body.success||!isSavedEstimateCheck(body.data.instruction)){res.status(400).json({error:"Connected capability: check a saved estimate only. Select a job and ask to check its estimate or report; pricing, orders and other departments are not connected."});return;}
    try{
      if(!await store.ready()){res.status(503).json({error:"The real estimating agent is not connected."});return;}
      const task=await store.enqueue(body.data,actor(req));kick();res.status(task.reused?200:201).json(task);
    }catch(e){error(res,e);}
  });
  router.post("/api/ai-office/tasks/:id/reviewed",async (req,res)=>{
    if(!sameOrigin(req)){res.status(403).json({error:"Use your signed-in JobTracker office."});return;}
    const id=Number(req.params.id);
    if(!/^\d+$/.test(req.params.id)||!Number.isSafeInteger(id)||id<1){res.status(400).json({error:"Invalid task ID."});return;}
    try{res.json(await store.acknowledge(id,actor(req)));}catch(e){error(res,e);}
  });
  return router;
}
