import test from "node:test";
import assert from "node:assert/strict";
import {Registry} from "../src/persistence.js";
import {ReviewWorkflows,WorkflowRefresh,WORKFLOW_INTERVAL} from "../src/review-workflow.js";

test("workflow edits are versioned, race checked, deferred while busy, periodic and restored on resume",async()=>{
 const registry=await Registry.open(":memory:","test"),documents=new ReviewWorkflows(registry);let now=1000,busy=true,epoch=1;const inputs:string[]=[];
 try{
  await documents.initialize("pair","original workflow");
  const targets=()=>[{id:"a",epoch,inject:async(text:string)=>{if(busy)return false;inputs.push(text);return true;}}];
  const refresh=new WorkflowRefresh(registry,"pair",()=>documents.get("pair")!,targets,()=>now);
  await refresh.tick();assert.equal(inputs.length,0);busy=false;await refresh.tick();assert.match(inputs[0]!,/original workflow/);await refresh.tick();assert.equal(inputs.length,1);
  await documents.save("pair","edited workflow",1);await assert.rejects(documents.save("pair","lost update",1),/another editor/);
  busy=true;await refresh.tick();assert.equal(inputs.length,1);busy=false;await refresh.tick();assert.match(inputs[1]!,/v2.*\n[\s\S]*edited workflow/);
  now+=WORKFLOW_INTERVAL-1;await refresh.tick();assert.equal(inputs.length,2);now++;await refresh.tick();assert.equal(inputs.length,3);
  epoch++;await refresh.tick();assert.equal(inputs.length,4);
  const restarted=new WorkflowRefresh(registry,"pair",()=>documents.get("pair")!,targets,()=>now);await restarted.tick();assert.equal(inputs.length,5);
  assert.equal(registry.get<{text:string}>("review-workflow-version","pair:1")?.text,"original workflow");
  await assert.rejects(documents.save("pair","x".repeat(61441),2),/60 KiB/);
  for(let version=2;version<23;version++)await documents.save("pair",`revision ${version+1}`,version);
  assert.equal(registry.get("review-workflow-version","pair:1"),undefined);assert.equal(registry.all("review-workflow-version").length,20);
  await documents.initialize("new","startup instructions");let initial=0;
  const first=new WorkflowRefresh(registry,"new",()=>documents.get("new")!,()=>[{id:"b",epoch:1,inject:async()=>{initial++;return true;}}],()=>now,true);
  await first.tick();assert.equal(initial,0,"first launch already received v1 in system instructions");now+=WORKFLOW_INTERVAL;await first.tick();assert.equal(initial,1);
  await documents.initialize("busy-start","startup instructions");let busyAtStart=true,overdue=0;
  const delayed=new WorkflowRefresh(registry,"busy-start",()=>documents.get("busy-start")!,()=>busyAtStart?[]:[{id:"c",epoch:1,inject:async()=>{overdue++;return true;}}],()=>now,true);
  await delayed.tick();now+=WORKFLOW_INTERVAL;busyAtStart=false;await delayed.tick();assert.equal(overdue,1,"a long first review must not postpone an already-overdue reminder by another four hours");
 }finally{await registry.close();}
});
