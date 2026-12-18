import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {RoomServer} from "../src/room-server.js";
import {RoomClient} from "../src/room-client.js";
import {browserPage,until} from "./browser-fixture.js";
import {testTimeout} from "./waits.js";

test("web form launches a Claude/OMP pair on a Docker-only machine using public profile labels",{timeout:testTimeout(30000)},async()=>{
 const server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),worker=new RoomClient({server:`127.0.0.1:${server.port}`,password:server.password}),machineId=randomUUID();let page:Awaited<ReturnType<typeof browserPage>>|undefined;
 const settings={id:"review",label:"Trusted reviewer image",version:1,editable:true,memoryMiB:4096,cpus:2,domains:["github.com"],idaInstallerConfigured:true,secrets:{claudeToken:true,ompAuth:true,idaLicense:true,primaryGithubToken:true,secondaryGithubToken:false}};
 const commands:any[]=[];worker.onEvent((event,command)=>{if(event==="control.command"){commands.push(command);if(command.method==="review_profile_settings"&&command.params.patch)settings.version++;const result=command.method==="review_profile_settings"?settings:command.method==="review_models"?{models:[{id:"openai-codex/gpt-daybreak-blue-latest",label:"Retired alias"},{id:"openai-codex/gpt-6-sol",label:"GPT-6 Sol"}],at:Date.now()}:command.method==="review_build"?{phase:"idle",log:""}:command.method==="review_workflow"?{text:"operator workflow",version:1,at:1}:{accepted:true};void worker.request("control.reply",{id:command.id,result});}});
 try{
  await worker.connect();await worker.request("control.worker",{machine:{id:machineId,name:"Docker VPS",platform:"win32",harnesses:[],online:true}});await worker.request("control.features",{reviewSetup:true,reviewProfileEdit:true,reviewWildcards:true,reviewMemoryMiB:8192,dockerReviews:[{id:"review",label:"Trusted reviewer image",ready:true}]});
  page=await browserPage(server);await page.login();await page.agents();page.click("#new-review-pair");await until(()=>!!page!.doc.querySelector("#review-launch-form"));
  assert.equal(page.get<HTMLSelectElement>("#review-machine").value,machineId);assert.equal(page.get<HTMLSelectElement>("#review-profile").value,"review");assert.match(page.get("#review-profile").textContent!,/Trusted reviewer image/);
  page.fill("#review-name","team");page.fill("#review-repository","https://github.com/example/repo.git");page.fill("#review-workflow","my curated workflow");page.fill("#review-room","__new__");await until(()=>!!page!.doc.querySelector(".room-picker-new"));page.fill(".room-picker-new","reviews");await until(()=>!page!.get<HTMLButtonElement>("#review-launch").disabled);page.submit("#review-launch-form");
  await until(()=>commands.some(command=>command.method==="launch_review"));await until(()=>page!.doc.querySelector("#agent-title")?.textContent==="team-primary"&&!page!.doc.querySelector("#new-review-dialog"));
  const launch=commands.find(command=>command.method==="launch_review");assert.deepEqual(launch.params.agents.map((agent:any)=>agent.spec.harness),["claude","omp"]);assert.equal(launch.params.profile,"review");assert.deepEqual(page.errors.map(error=>error.message),[]);
  assert.equal(launch.params.workflow,"my curated workflow");assert.deepEqual(launch.params.agents.map((agent:any)=>agent.spec.model),["opus","openai-codex/gpt-6-sol"]);
  page.click("#review-workflow-open");await until(()=>page!.doc.querySelector<HTMLTextAreaElement>("#review-workflow")?.value==="operator workflow");page.fill("#review-workflow","edited workflow");page.click("#workflow-save");await until(()=>commands.some(command=>command.method==="review_workflow"&&command.params.text==="edited workflow"));
  await until(()=>!page!.doc.querySelector("#review-workflow-dialog"));page.click('[aria-label="Agent actions"]');await until(()=>!!page!.doc.querySelector('[role="menuitem"]'));page.click(page.button("Edit review profile\u2026","menuitem"));await until(()=>!!page!.doc.querySelector("#review-profile-edit-form"));
  const upload=page.get<HTMLInputElement>("#profile-edit-ompAuth");let release!:(value:string)=>void;const pending=new Promise<string>(resolve=>{release=resolve;});
  const choose=(files:unknown[])=>{Object.defineProperty(upload,"files",{configurable:true,value:files});upload.dispatchEvent(new page!.dom.window.Event("change",{bubbles:true}));};
  choose([{size:10,text:()=>pending}]);await until(()=>page!.get<HTMLButtonElement>("#profile-edit-save").disabled);
  choose([{size:100000,text:async()=>"must-not-be-read"}]);release("stale-file-result");await new Promise(resolve=>setTimeout(resolve,0));assert.equal(page.get<HTMLButtonElement>("#profile-edit-save").disabled,true);
  choose([]);await until(()=>!page!.get<HTMLButtonElement>("#profile-edit-save").disabled);
  assert.equal(page.get<HTMLInputElement>("#profile-edit-primaryGithubToken").value,"");page.fill("#profile-edit-primaryGithubToken","fake-replacement-github");page.fill("#profile-edit-domains","github.com\n*.microsoft.com\n*.windows.net");page.click("#profile-edit-save");await until(()=>commands.some(command=>command.method==="review_profile_settings"&&command.params.patch));
  const edit=commands.find(command=>command.method==="review_profile_settings"&&command.params.patch);assert.equal(edit.params.patch.primaryGithubToken,"fake-replacement-github");assert.equal(edit.params.patch.claudeToken,undefined);assert.equal(edit.params.version,1);assert.deepEqual(edit.params.patch.domains,["github.com","*.microsoft.com","*.windows.net"]);

 }finally{await page?.close();await worker.close();await server.close();}
});

test("Resume from the Claude reviewer offers to replace the saved OMP alias on the existing pair",{timeout:testTimeout(30000)},async()=>{
 const server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),worker=new RoomClient({server:`127.0.0.1:${server.port}`,password:server.password});
 const machineId=randomUUID(),pairId=randomUUID(),primaryId=randomUUID(),secondaryId=randomUUID();
 const legacy=new RoomClient({server:`127.0.0.1:${server.port}`,password:server.password},"team-primary");
 legacy.onEvent((event,command)=>{if(event==="control.command"&&command.method==="logs")void legacy.request("control.reply",{id:command.id,result:{events:[],first:1,next:1}});});
 const submitted:unknown[]=[];let page:Awaited<ReturnType<typeof browserPage>>|undefined;
 worker.onEvent((event,command)=>{if(event==="control.command"&&command.method==="resume_with_model"){submitted.push(command.params);void worker.request("control.reply",{id:command.id,result:{accepted:true}});}});
 try{
  await worker.connect();await worker.request("control.worker",{machine:{id:machineId,name:"Review VPS",platform:"linux",harnesses:[],online:true}});
  const base={machineId,machineName:"Review VPS",repository:"https://github.com/example/repo.git",room:"reviews",state:"stopped",canResume:true,persistent:true,online:false,createdAt:Date.now()};
  const primary={...base,id:primaryId,name:"team-primary",harness:"claude",model:"opus",review:{pairId,profile:"review",role:"primary",peerId:secondaryId}};
  await worker.request("control.inventory",{agents:[primary,
   {...base,id:secondaryId,name:"team-secondary",harness:"omp",model:"openai-codex/gpt-daybreak-red-latest",review:{pairId,profile:"review",role:"secondary",peerId:primaryId}},
  ]});
  await legacy.connect();await legacy.request("control.runner",{agent:{...primary,online:true}});
  page=await browserPage(server);await page.login();await page.agents();
  const card=`[data-agent-id="${primaryId}"]`;await until(()=>!!page!.doc.querySelector(card));page.click(card);await until(()=>!!page!.doc.querySelector("#agent-resume"));
  page.click("#agent-resume");await until(()=>!!page!.doc.querySelector("#resume-review-model"));
  assert.equal(page.get<HTMLInputElement>("#resume-review-model").value,"openai-codex/gpt-6-sol");
  page.fill("#resume-review-model","");assert.equal(page.get<HTMLButtonElement>("#review-model-resume").disabled,true);
  page.fill("#resume-review-model","gpt-daybreak-blue-latest");assert.equal(page.get<HTMLButtonElement>("#review-model-resume").disabled,true);
  page.fill("#resume-review-model","openai-codex/gpt-6-luna");page.click("#review-model-resume");
  await until(()=>page!.get("#review-model-dialog").textContent!.includes("Archive the pair"));
  await legacy.close();page.click("#review-model-resume");
  await until(()=>page!.get("#review-model-dialog").textContent!.includes("Update the review worker"));
  await worker.request("control.features",{reviewModel:true});page.click("#review-model-resume");
  await until(()=>!page!.doc.querySelector("#review-model-dialog"));
  assert.deepEqual(submitted,[{id:secondaryId,model:"openai-codex/gpt-6-luna"}]);
  assert.equal(page.get("#agent-title").textContent,"team-primary");
 }finally{await page?.close();await legacy.close();await worker.close();await server.close();}
});

test("web creates the first reviewer profile with write-only IDA inputs and no worker restart",{timeout:testTimeout(30000)},async()=>{
 const server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),worker=new RoomClient({server:`127.0.0.1:${server.port}`,password:server.password}),machineId=randomUUID();let page:Awaited<ReturnType<typeof browserPage>>|undefined;
 const commands:any[]=[];worker.onEvent((event,command)=>{if(event!=="control.command")return;commands.push(command);const result=command.method==="review_profile"?{id:`review-${randomUUID()}`,label:command.params.label,ready:false}:{phase:"idle",log:""};void worker.request("control.reply",{id:command.id,result});});
 try{
  await worker.connect();await worker.request("control.worker",{machine:{id:machineId,name:"Empty Docker VPS",platform:"linux",harnesses:[],online:true}});await worker.request("control.features",{reviewSetup:true,reviewProfiles:true,reviewMemoryMiB:4096,dockerReviews:[]});
  page=await browserPage(server);await page.login();await page.agents();page.click("#reviewers-create");await until(()=>!!page!.doc.querySelector("#review-profile-create"));
  assert.equal(page.get<HTMLSelectElement>("#review-machine").value,machineId);page.fill("#review-name","keep-name");page.fill("#review-repository","https://github.com/example/keep.git");page.click("#review-profile-create");await until(()=>!!page!.doc.querySelector("#review-profile-form"));
  assert.equal(page.get<HTMLInputElement>("#review-profile-claude").type,"password");page.fill("#review-profile-label","New profile");page.fill("#review-profile-claude","fake-claude-token");page.fill("#review-profile-ida-installer","/home/reviewer/Downloads/ida-pro_95_x64linux.run");
  const file=page.get<HTMLInputElement>("#review-profile-auth");Object.defineProperty(file,"files",{value:[{size:100,text:async()=>JSON.stringify({version:1,credentials:[{provider:"openai-codex",credential:{type:"api_key",key:"fake-key"}}]})}]});file.dispatchEvent(new page.dom.window.Event("change",{bubbles:true}));
  const license=page.get<HTMLInputElement>("#review-profile-ida-license");Object.defineProperty(license,"files",{value:[{size:100,text:async()=>'{"license":"fake"}'}]});license.dispatchEvent(new page.dom.window.Event("change",{bubbles:true}));
  await until(()=>!page!.get<HTMLButtonElement>("#review-profile-save").disabled);page.submit("#review-profile-form");await until(()=>!!page!.doc.querySelector("#review-image-build"));
  assert.equal(page.get<HTMLInputElement>("#review-name").value,"keep-name");assert.equal(page.get<HTMLInputElement>("#review-repository").value,"https://github.com/example/keep.git");assert.match(page.get<HTMLSelectElement>("#review-profile").textContent!,/New profile/);assert.equal(!!page.doc.querySelector("#review-profile-claude"),false);assert.equal(page.get<HTMLButtonElement>("#review-image-build").disabled,false);
  const command=commands.find(row=>row.method==="review_profile");assert.equal(command.params.claudeToken,"fake-claude-token");assert.equal(command.params.idaInstallerPath,"/home/reviewer/Downloads/ida-pro_95_x64linux.run");assert.ok(!JSON.stringify(command.params).includes("File"));assert.deepEqual(page.errors.map(error=>error.message),[]);
 }finally{await page?.close();await worker.close();await server.close();}
});
