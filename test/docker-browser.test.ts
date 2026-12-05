import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {RoomServer} from "../src/room-server.js";
import {RoomClient} from "../src/room-client.js";
import {browserPage,until} from "./browser-fixture.js";
import {testTimeout} from "./waits.js";

test("web form launches a Claude/OMP pair on a Docker-only machine using public profile labels",{timeout:testTimeout(30000)},async()=>{
 const server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),worker=new RoomClient({server:`127.0.0.1:${server.port}`,password:server.password}),machineId=randomUUID();let page:Awaited<ReturnType<typeof browserPage>>|undefined;
 const commands:any[]=[];worker.onEvent((event,command)=>{if(event==="control.command"){commands.push(command);void worker.request("control.reply",{id:command.id,result:{accepted:true}});}});
 try{
  await worker.connect();await worker.request("control.worker",{machine:{id:machineId,name:"Docker VPS",platform:"win32",harnesses:[],online:true}});await worker.request("control.features",{dockerReviews:[{id:"review",label:"Trusted reviewer image"}]});
  page=await browserPage(server);await page.login();await page.agents();page.click("#new-agent");await until(()=>!!page!.doc.querySelector("#agent-type"));page.fill("#agent-type","review");await until(()=>!!page!.doc.querySelector("#review-launch-form"));
  assert.equal(page.get<HTMLSelectElement>("#review-machine").value,machineId);assert.equal(page.get<HTMLSelectElement>("#review-profile").value,"review");assert.match(page.get("#review-profile").textContent!,/Trusted reviewer image/);
  page.fill("#review-name","team");page.fill("#review-repository","https://github.com/example/repo.git");page.fill("#review-room","__new__");await until(()=>!!page!.doc.querySelector(".room-picker-new"));page.fill(".room-picker-new","reviews");await until(()=>!page!.get<HTMLButtonElement>("#review-launch").disabled);page.submit("#review-launch-form");
  await until(()=>commands.some(command=>command.method==="launch_review"));await until(()=>page!.doc.querySelector("#agent-title")?.textContent==="team-primary"&&!page!.doc.querySelector("#new-review-dialog"));
  const launch=commands.find(command=>command.method==="launch_review");assert.deepEqual(launch.params.agents.map((agent:any)=>agent.spec.harness),["claude","omp"]);assert.equal(launch.params.profile,"review");assert.deepEqual(page.errors.map(error=>error.message),[]);
 }finally{await page?.close();await worker.close();await server.close();}
});
