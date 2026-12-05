import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {RoomServer} from "../src/room-server.js";
import {RoomClient} from "../src/room-client.js";
import {browserPage,until} from "./browser-fixture.js";
import {testTimeout} from "./waits.js";

test("web form launches a Claude/OMP pair on a Docker-only machine using public profile labels",{timeout:testTimeout(30000)},async()=>{
 const server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),worker=new RoomClient({server:`127.0.0.1:${server.port}`,password:server.password}),machineId=randomUUID();let page:Awaited<ReturnType<typeof browserPage>>|undefined;
 const commands:any[]=[];worker.onEvent((event,command)=>{if(event==="control.command"){commands.push(command);const result=command.method==="review_models"?{models:[{id:"openai-codex/gpt-daybreak-blue-latest",label:"Daybreak Blue"}],at:Date.now()}:command.method==="review_build"?{phase:"idle",log:""}:command.method==="review_workflow"?{text:"operator workflow",version:1,at:1}:{accepted:true};void worker.request("control.reply",{id:command.id,result});}});
 try{
  await worker.connect();await worker.request("control.worker",{machine:{id:machineId,name:"Docker VPS",platform:"win32",harnesses:[],online:true}});await worker.request("control.features",{reviewSetup:true,dockerReviews:[{id:"review",label:"Trusted reviewer image",ready:true}]});
  page=await browserPage(server);await page.login();await page.agents();page.click("#new-review-pair");await until(()=>!!page!.doc.querySelector("#review-launch-form"));
  assert.equal(page.get<HTMLSelectElement>("#review-machine").value,machineId);assert.equal(page.get<HTMLSelectElement>("#review-profile").value,"review");assert.match(page.get("#review-profile").textContent!,/Trusted reviewer image/);
  page.fill("#review-name","team");page.fill("#review-repository","https://github.com/example/repo.git");page.fill("#review-workflow","my curated workflow");page.fill("#review-room","__new__");await until(()=>!!page!.doc.querySelector(".room-picker-new"));page.fill(".room-picker-new","reviews");await until(()=>!page!.get<HTMLButtonElement>("#review-launch").disabled);page.submit("#review-launch-form");
  await until(()=>commands.some(command=>command.method==="launch_review"));await until(()=>page!.doc.querySelector("#agent-title")?.textContent==="team-primary"&&!page!.doc.querySelector("#new-review-dialog"));
  const launch=commands.find(command=>command.method==="launch_review");assert.deepEqual(launch.params.agents.map((agent:any)=>agent.spec.harness),["claude","omp"]);assert.equal(launch.params.profile,"review");assert.deepEqual(page.errors.map(error=>error.message),[]);
  assert.equal(launch.params.workflow,"my curated workflow");assert.deepEqual(launch.params.agents.map((agent:any)=>agent.spec.model),["opus","openai-codex/gpt-daybreak-blue-latest"]);
  page.click("#review-workflow-open");await until(()=>page!.doc.querySelector<HTMLTextAreaElement>("#review-workflow")?.value==="operator workflow");page.fill("#review-workflow","edited workflow");page.click("#workflow-save");await until(()=>commands.some(command=>command.method==="review_workflow"&&command.params.text==="edited workflow"));
 }finally{await page?.close();await worker.close();await server.close();}
});
