import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import WebSocket from "ws";
import {Worker} from "../src/worker.js";
import {RoomServer} from "../src/room-server.js";
import {BrowserRoomClient} from "../src/browser-protocol.js";
import type {ControlSnapshot,DockerReviewProfile} from "../src/orchestration-protocol.js";
import {testTimeout} from "./waits.js";

test("worker accepts a panel-created profile immediately and advertises it after restart",{timeout:testTimeout(60000)},async()=>{
 const root=await mkdtemp(join(tmpdir(),"sideband-profile-worker-")),server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),origin=`http://127.0.0.1:${server.statusPort}`;
 const web=new BrowserRoomClient(`ws://127.0.0.1:${server.statusPort}/browser-ws`,server.password,"operator",undefined,url=>new WebSocket(url,{origin}) as unknown as globalThis.WebSocket);
 let worker:Worker|undefined;
 const start=async()=>{const absent={command:"sideband-test-no-harness"};worker=new Worker({root,profile:{server:`127.0.0.1:${server.port}`,password:server.password},entry:resolve("dist/src/cli.js"),claude:absent,omp:absent,codex:absent,pi:absent});await worker.start();};
 const list=()=>web.request<ControlSnapshot>("control.list");
 const until=async(check:()=>Promise<boolean>)=>{const end=Date.now()+testTimeout(15000);while(!await check()){if(Date.now()>end)throw new Error("Profile inventory did not settle.");await new Promise(r=>setTimeout(r,20));}};
 try{
  await web.connect();await start();await until(async()=>(await list()).machines.some(row=>row.reviewWildcards===true));const machineId=worker!.machine.id;
  const profile=await web.request<DockerReviewProfile>("control.review_profile",{machineId,profile:{label:"Synthetic profile",claudeToken:"fake-claude-test-token",ompAuth:JSON.stringify({version:1,credentials:[{provider:"openai-codex",credential:{type:"oauth",access:"fake-access",refresh:"fake-refresh",expires:1}}]}),idaInstallerPath:join(root,"ida-pro_95_x64linux.run"),idaLicense:'{"license":"fake-ida"}'}});
  assert.deepEqual(Object.keys(profile).sort(),["id","label","ready"]);assert.equal(profile.label,"Synthetic profile");assert.equal(typeof profile.ready,"boolean");
  assert.ok((await list()).machines[0]!.dockerReviews?.some(row=>row.id===profile.id));
  const settings=await web.request<any>("control.review_profile_settings",{machineId,profileId:profile.id});assert.equal(settings.editable,true);assert.equal(settings.secrets.primaryGithubToken,false);
  const edits=await Promise.allSettled(["first","second"].map(label=>web.request<any>("control.review_profile_settings",{machineId,profileId:profile.id,version:1,patch:{label,primaryGithubToken:`fake-${label}-github`,domains:["github.com","*.microsoft.com","*.windows.net"]}})));
  assert.equal(edits.filter(result=>result.status==="fulfilled").length,1);assert.equal(edits.filter(result=>result.status==="rejected").length,1);
  const edited=await web.request<any>("control.review_profile_settings",{machineId,profileId:profile.id});assert.equal(edited.version,2);assert.equal(edited.secrets.primaryGithubToken,true);assert.ok(!JSON.stringify(edited).includes("fake-"));
  assert.deepEqual(edited.domains,["github.com","*.microsoft.com","*.windows.net"]);
  await worker!.close();await start();await until(async()=>(await list()).machines.some(row=>row.online&&row.reviewProfiles&&row.dockerReviews?.some(p=>p.id===profile.id)));
  const snapshot=JSON.stringify(await list());for(const secret of ["fake-claude","fake-access","fake-refresh","review-profile-secrets","claudeTokenFile"])assert.ok(!snapshot.includes(secret));
  const status=await web.request<{phase:string}>("control.review_build",{machineId,profile:profile.id,action:"status"});assert.equal(status.phase,"idle");
 }finally{web.disconnect();await worker?.close();await server.close();assert.ok(root.startsWith(join(tmpdir(),"sideband-profile-worker-")));await rm(root,{recursive:true,force:true});}
});
