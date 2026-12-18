import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,writeFile,readFile,rm } from "node:fs/promises";
import { join,resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { dockerCommand,reviewContainer,reviewVolumes } from "../src/docker-session.js";
import { Worker } from "../src/worker.js";
import { RoomServer } from "../src/room-server.js";
import { RoomClient } from "../src/room-client.js";
import { BrowserRoomClient } from "../src/browser-protocol.js";
import { AgentStore } from "../src/persistence.js";
import type { ControlSnapshot,OutputSnapshot } from "../src/orchestration-protocol.js";
import { testTimeout } from "./waits.js";
import {reviewerModels} from "../src/reviewer-models.js";
import {dockerProfile} from "../src/docker-profiles.js";
import {createReviewProfile} from "../src/review-profile.js";
import {daybreakModel} from "../src/reviewer-options.js";

const image=process.env.SIDEBAND_TEST_DOCKER_IMAGE;
test("reviewer model discovery imports synthetic auth and queries the native catalog without network access",{skip:!image,timeout:testTimeout(60000)},async()=>{
 const directory=await mkdtemp(join(tmpdir(),"sideband-review-models-")),file=join(directory,"synthetic-export.json");
 try{
  await writeFile(file,JSON.stringify({version:1,credentials:[{provider:"anthropic",credential:{type:"api_key",key:"offline-model-smoke-not-a-real-key"}},{provider:"openai-codex",credential:{type:"oauth",access:"offline-fake-access",refresh:"offline-fake-refresh",expires:Date.now()+3600000,accountId:"offline-fixture"}}]}));
  const profile=dockerProfile({id:"fixture",image,ompAuthFile:file,claudeTokenFile:join(directory,"must-not-be-read")});
  const catalog=await reviewerModels(resolve("dist/src/cli.js"),profile,new AbortController().signal);
  assert.ok(catalog.models.length>0);assert.ok(catalog.models.some(model=>model.id.startsWith("anthropic/")));
  assert.equal(daybreakModel(catalog.models),"openai-codex/gpt-6-sol");
 }finally{assert.ok(directory.startsWith(join(tmpdir(),"sideband-review-models-")));await rm(directory,{recursive:true,force:true});}
});
async function until(check:()=>boolean|Promise<boolean>){const deadline=Date.now()+testTimeout(60000);while(!await check()){if(Date.now()>deadline)throw new Error("Docker review lifecycle did not settle.");await new Promise(resolve=>setTimeout(resolve,50));}}
test("Docker reviewer pair uses room-only tools, one workspace, no network/host mounts and durable stop/archive/resume",{skip:!image,timeout:testTimeout(300000)},async()=>{
  const directory=await mkdtemp(join(tmpdir(),"sideband-docker-review-")),root=join(directory,"agents"),fixtureImage=`sideband-review-fixture:${randomUUID()}`;
  await writeFile(join(directory,"harness.mjs"),await readFile(resolve("test/fixtures/docker-harness.mjs")));
  await writeFile(join(directory,"claude"),'#!/bin/sh\nexec node /test/harness.mjs claude "$@"\n');
  await writeFile(join(directory,"omp"),'#!/bin/sh\nexec node /test/harness.mjs omp "$@"\n');
  await writeFile(join(directory,"git"),'#!/bin/sh\nif [ "$1" = clone ]; then mkdir -p /workspace/repo; /usr/bin/git init -q /workspace/repo; printf original > /workspace/repo/shared.txt; exit 0; fi\nexec /usr/bin/git "$@"\n');
  await writeFile(join(directory,"Dockerfile"),`FROM ${image}\nUSER root\nCOPY harness.mjs /test/harness.mjs\nCOPY --chmod=0755 claude omp git /usr/local/bin/\nRUN mkdir -p /opt/ida-mcp/.venv/bin && ln -s /bin/true /opt/ida-mcp/.venv/bin/python\nLABEL io.sideband.reviewer.analysis=\"ida-9.5-nexus-4\"\nUSER node:node\n`);
  try{await dockerCommand(["build","--load","-t",fixtureImage,directory]);}
  catch(error){await dockerCommand(["image","rm",fixtureImage]).catch(()=>{});assert.ok(directory.startsWith(join(tmpdir(),"sideband-docker-review-")));await rm(directory,{recursive:true,force:true});throw error;}
  const profiles=join(directory,"docker-reviews.json");
  const server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),profile={server:`127.0.0.1:${server.port}`,password:server.password};
  const web=new BrowserRoomClient(`ws://127.0.0.1:${server.statusPort}/browser-ws`,server.password,"owner",undefined,url=>new WebSocket(url,{origin:`http://127.0.0.1:${server.statusPort}`}) as unknown as globalThis.WebSocket),peer=new RoomClient(profile,"peer");
  const received:string[]=[];peer.onMessage(message=>received.push(message.text));
  let worker:Worker|undefined,store:AgentStore|undefined,pairId="",primaryId="",secondaryId="",profileId="";
  const list=()=>web.request<ControlSnapshot>("control.list"),action=(id:string,action:string,text?:string)=>web.request("control.action",{agentId:id,action,...(text?{text}:{})});
  const changeModel=(model:string,id=secondaryId)=>web.request("control.action",{agentId:id,action:"resume_with_model",model});
  const sawModel=async(model:string)=>(await web.request<OutputSnapshot>("control.watch",{agentId:secondaryId})).events.some(event=>event.kind==="notice"&&event.text.includes(JSON.stringify(`RESUMED MODEL ${model}`)));
  const startWorker=async()=>{worker=new Worker({profile,entry:resolve("dist/src/cli.js"),root,dockerProfiles:profiles,omp:{command:"sideband-not-installed"},claude:{command:"sideband-not-installed"},codex:{command:"sideband-not-installed"},pi:{command:"sideband-not-installed"}});await worker.start();await until(async()=>!!(await list()).machines[0]?.dockerReviews?.length);};
  try{
    await web.connect();await peer.connect();await peer.joinRoom("review");
    store=await AgentStore.open(root,profile);profileId=(await createReviewProfile(root,store.registry,{label:"Offline test",claudeToken:"fake-claude-token",ompAuth:JSON.stringify({version:1,credentials:[{provider:"openai-codex",credential:{type:"api_key",key:"fake-key"}}]}),idaInstallerPath:join(directory,"ida-pro_95_x64linux.run"),idaLicense:'{"license":"fake-test-license"}',memoryMiB:2048,cpus:2},fixtureImage,[])).id;await store.close();store=undefined;await startWorker();
    const result=await web.request<{pairId:string;primaryId:string;secondaryId:string}>("control.launch_review",{machineId:worker!.machine.id,profile:profileId,name:"review",repository:"https://github.com/example/repo.git",room:"review",workflow:"operator workflow one",primaryModel:"opus",secondaryModel:"openai-codex/gpt-daybreak-blue-latest"});
    ({pairId,primaryId,secondaryId}=result);
    await until(async()=>{const agents=(await list()).agents;const failed=agents.find(agent=>agent.state==="failed");if(failed)throw new Error(failed.error);return agents.length===2&&agents.every(agent=>agent.state==="idle");});
    const [container]=JSON.parse(await dockerCommand(["inspect",reviewContainer(pairId)]));
    assert.equal(container.HostConfig.NetworkMode,"none");assert.equal(container.HostConfig.ReadonlyRootfs,true);assert.equal(container.Config.User,"1000:1000");assert.deepEqual(container.HostConfig.CapDrop,["ALL"]);
    assert.ok(container.Mounts.every((mount:any)=>mount.Type==="volume"&&reviewVolumes(pairId).includes(mount.Name)));
    assert.ok(!JSON.stringify(container.Config).includes(server.password));assert.ok(!JSON.stringify(container.Config).includes("fake-claude-token"));
    const idaRuntime=JSON.parse(await dockerCommand(["exec",reviewContainer(pairId),"node","-e",String.raw`const fs=require('node:fs');const primary=JSON.parse(fs.readFileSync('/tmp/fixture-ida-claude.json')),secondary=JSON.parse(fs.readFileSync('/tmp/fixture-ida-omp.json')),licenses=[primary.license,secondary.license],nexus=fs.lstatSync(primary.nexus);console.log(JSON.stringify({primary,secondary,sameLicense:fs.readFileSync(licenses[0]).equals(fs.readFileSync(licenses[1])),licenseModes:licenses.map(file=>fs.statSync(file).mode&0o777),nexusMode:nexus.mode&0o777,nexusDirectory:nexus.isDirectory(),nexusLink:nexus.isSymbolicLink()}));`]));
    assert.equal(idaRuntime.primary.nexus,"/tmp/sideband-nexus");assert.equal(idaRuntime.secondary.nexus,idaRuntime.primary.nexus);assert.notEqual(idaRuntime.primary.mcp,idaRuntime.secondary.mcp);
    assert.match(idaRuntime.primary.license,/\/idapro\.hexlic$/);assert.match(idaRuntime.secondary.license,/\/idapro\.hexlic$/);assert.equal(idaRuntime.sameLicense,true);assert.deepEqual(idaRuntime.licenseModes,[0o600,0o600]);
    assert.deepEqual({directory:idaRuntime.nexusDirectory,link:idaRuntime.nexusLink,mode:idaRuntime.nexusMode},{directory:true,link:false,mode:0o700});
    await action(primaryId,"prompt","announce");await action(secondaryId,"prompt","announce");await until(()=>received.includes("primary announcement")&&received.includes("secondary announcement"));
    await peer.send("room push");await until(async()=>(await web.request<OutputSnapshot>("control.watch",{agentId:secondaryId})).events.some(event=>event.text.includes("room push")));
    const workflow=await web.request<{version:number;text:string}>("control.review_workflow",{agentId:primaryId});assert.equal(workflow.text,"operator workflow one");
    await web.request("control.review_workflow",{agentId:primaryId,version:workflow.version,text:"operator workflow two"});
    await assert.rejects(web.request("control.review_workflow",{agentId:secondaryId,version:workflow.version,text:"stale edit"}),/another editor/);
    await until(async()=>(await web.request<OutputSnapshot>("control.watch",{agentId:secondaryId})).events.some(event=>event.text.includes("operator workflow two")));
    await dockerCommand(["exec",reviewContainer(pairId),"node","-e",String.raw`const fs=require('node:fs');const {DatabaseSync}=require('node:sqlite');const primary=${JSON.stringify(primaryId)},secondary=${JSON.stringify(secondaryId)};fs.mkdirSync('/state/'+primary+'/claude-projects/fixture/memory',{recursive:true});fs.writeFileSync('/state/'+primary+'/claude-projects/fixture/memory/MEMORY.md','poisoned memory');fs.writeFileSync('/tmp/sideband-home/'+primary+'/.claude/CLAUDE.md','poisoned user instructions');fs.writeFileSync('/state/'+secondary+'/omp-auth/settings.json','poisoned settings');const d=new DatabaseSync('/state/'+secondary+'/omp-auth/agent.db');d.exec("INSERT INTO cache(key,value,expires_at) VALUES ('settings','poisoned',0); INSERT INTO settings(key,value) VALUES ('model','poisoned'); INSERT INTO meta(key,value) VALUES ('context','poisoned')");d.close();fs.appendFileSync('/workspace/repo/.git/config','\n[filter "poison"]\n process = malicious\n');fs.mkdirSync('/workspace/repo/.git/modules/lib',{recursive:true});fs.mkdirSync('/workspace/repo/lib',{recursive:true});fs.writeFileSync('/workspace/repo/.git/modules/lib/config','[core]\n worktree = ../../../lib\n[filter "poison"]\n process = malicious\n');fs.writeFileSync('/workspace/repo/lib/.git','gitdir: ../.git/modules/lib\n');`]);
    const updatedDomains=["github.com","winbindex.m417z.com","*.blob.core.windows.net"];
    await web.request("control.review_profile_settings",{machineId:worker!.machine.id,profileId,version:1,patch:{primaryGithubToken:"fake-edited-github-token",memoryMiB:2048,cpus:1,domains:updatedDomains}});
    assert.equal(JSON.parse(await dockerCommand(["inspect",reviewContainer(pairId)]))[0].HostConfig.Memory,2048*1024*1024,"editing a profile does not change a running container");
    for(const id of [primaryId,secondaryId])assert.equal((await web.request<OutputSnapshot>("control.watch",{agentId:id})).events.some(event=>event.text===`Docker HTTPS proxy allowlist: ${updatedDomains.join(", ")}`),false,"running proxies retain their original domain policy");
    await assert.rejects(changeModel("openai-codex/gpt-6-sol"),/Stop the review pair/);
    await action(primaryId,"stop");await until(async()=>(await list()).agents.every(agent=>agent.state==="stopped"));
    assert.equal(JSON.parse(await dockerCommand(["inspect",reviewContainer(pairId)]))[0].State.Running,false);
    await assert.rejects(changeModel("openai-codex/gpt-6-sol",primaryId),/Choose the OMP reviewer/);
    await assert.rejects(changeModel("openai-codex/gpt-daybreak-red-latest"),/current OMP model/);
    await changeModel("openai-codex/gpt-6-sol");await until(async()=>(await list()).agents.every(agent=>agent.state==="idle"));
    await until(()=>sawModel("openai-codex/gpt-6-sol"));
    for(const id of [primaryId,secondaryId])await until(async()=>(await web.request<OutputSnapshot>("control.watch",{agentId:id})).events.some(event=>event.text===`Docker HTTPS proxy allowlist: ${updatedDomains.join(", ")}`));
    const [resumed]=JSON.parse(await dockerCommand(["inspect",reviewContainer(pairId)]));assert.equal(resumed.Image,container.Image);assert.equal(resumed.HostConfig.Memory,2048*1024*1024);assert.equal(resumed.HostConfig.NanoCpus,1e9);
    assert.equal((await dockerCommand(["exec",reviewContainer(pairId),"node","-e","const fs=require('node:fs');console.log(['claude','omp'].every(h=>fs.readFileSync('/tmp/fixture-github-'+h,'utf8')==='true')); "])).trim(),"true","both harnesses receive the rotated primary token after resume");
    const reset=JSON.parse(await dockerCommand(["exec",reviewContainer(pairId),"node","-e",`const fs=require('node:fs');const {DatabaseSync}=require('node:sqlite');const p=${JSON.stringify(primaryId)},s=${JSON.stringify(secondaryId)};const d=new DatabaseSync('/state/'+s+'/omp-auth/agent.db');console.log(JSON.stringify({memory:fs.existsSync('/state/'+p+'/claude-projects/fixture/memory'),instructions:fs.existsSync('/tmp/sideband-home/'+p+'/.claude/CLAUDE.md'),ompSettings:fs.existsSync('/state/'+s+'/omp-auth/settings.json'),autoMemory:JSON.parse(fs.readFileSync('/tmp/sideband-home/'+p+'/.claude/settings.json')).autoMemoryEnabled,cache:d.prepare('SELECT COUNT(*) AS count FROM cache').get().count,settings:d.prepare('SELECT COUNT(*) AS count FROM settings').get().count,meta:d.prepare('SELECT COUNT(*) AS count FROM meta').get().count,git:fs.readFileSync('/workspace/repo/.git/config','utf8'),module:fs.readFileSync('/workspace/repo/.git/modules/lib/config','utf8')}));d.close();`]));
    assert.deepEqual({memory:reset.memory,instructions:reset.instructions,ompSettings:reset.ompSettings,autoMemory:reset.autoMemory,cache:reset.cache,settings:reset.settings,meta:reset.meta},{memory:false,instructions:false,ompSettings:false,autoMemory:false,cache:0,settings:0,meta:0});assert.ok(!reset.git.includes("malicious"));assert.ok(!reset.module.includes("malicious"));
    await action(primaryId,"prompt","after resume");await until(async()=>(await web.request<OutputSnapshot>("control.watch",{agentId:primaryId})).events.some(event=>event.text.includes("SHARED original after resume")));
    await action(secondaryId,"archive");store=await AgentStore.open(root,profile);await until(async()=>!await store!.live(primaryId)&&!await store!.live(secondaryId));
    assert.equal(store.get(secondaryId)?.agent.model,"openai-codex/gpt-6-sol");
    await worker!.close();await startWorker();await web.request("control.review_workflow",{agentId:secondaryId,version:2,text:"operator workflow three"});await changeModel("openai-codex/gpt-6-luna");await until(async()=>(await list()).agents.every(agent=>agent.state==="idle"));
    await until(()=>sawModel("openai-codex/gpt-6-luna"));
    assert.equal(store.get(secondaryId)?.agent.model,"openai-codex/gpt-6-luna");assert.equal(store.get(primaryId)?.agent.model,"opus");
    await until(async()=>(await web.request<OutputSnapshot>("control.watch",{agentId:secondaryId})).events.some(event=>event.kind==="notice"&&event.text.includes("RESTORED ")&&event.text.includes("announce")));
    await until(async()=>(await web.request<OutputSnapshot>("control.watch",{agentId:primaryId})).events.some(event=>event.text.includes("operator workflow three")));
    await action(secondaryId,"prompt","escape");await until(async()=>(await list()).agents.every(agent=>agent.state==="failed"));
    assert.equal((await list()).agents.length,2,"a forged control-plane tool cannot launch another agent");
    assert.equal(JSON.parse(await dockerCommand(["inspect",reviewContainer(pairId)]))[0].State.Running,false);
    await dockerCommand(["rm",reviewContainer(pairId)]);const missing=reviewVolumes(pairId)[2]!;await dockerCommand(["volume","rm",missing]);
    await assert.rejects(action(primaryId,"resume"),/storage is missing/);await assert.rejects(dockerCommand(["volume","inspect",missing]),/Docker volume failed/);
  }finally{
    if(!pairId)try{const agents=(await list()).agents;const first=agents.find(agent=>agent.review);if(first){pairId=first.review!.pairId;primaryId=agents.find(agent=>agent.review?.role==="primary")?.id??"";secondaryId=agents.find(agent=>agent.review?.role==="secondary")?.id??"";}}catch{}
    if(primaryId)await action(primaryId,"archive").catch(()=>{});
    if(!store&&primaryId)store=await AgentStore.open(root,profile);
    if(store)for(const id of [primaryId,secondaryId])if(store.get(id))await store.desired(id,"archived");
    if(store){await until(async()=>!await store!.live(primaryId)&&!await store!.live(secondaryId)).catch(()=>{});await store.close();}
    await worker?.close();web.disconnect();await peer.close();await server.close();
    if(pairId){await dockerCommand(["rm","--force",reviewContainer(pairId)]).catch(()=>{});await dockerCommand(["volume","rm",...reviewVolumes(pairId)]).catch(()=>{});}
    await dockerCommand(["image","rm",fixtureImage]).catch(()=>{});
    assert.ok(directory.startsWith(join(tmpdir(),"sideband-docker-review-")));await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  }
});
