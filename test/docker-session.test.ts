import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {resolve} from "node:path";
import {DockerReviewSession,boundedRoomToolResult} from "../src/docker-session.js";
import {dockerProfile} from "../src/docker-profiles.js";
import {dockerMemoryBudget} from "../src/docker-memory.js";
import {testTimeout} from "./waits.js";

const profile=dockerProfile({id:"test",image:"test:local",claudeTokenFile:resolve("fake-token"),ompAuthFile:resolve("fake-export"),idaInstallerFile:resolve("ida-pro_95_x64linux.run"),idaLicenseFile:resolve("fake.hexlic"),memoryMiB:2048});
const deferred=()=>{let finish!:()=>void;const promise=new Promise<void>(resolve=>{finish=resolve;});return{promise,finish};};
test("large room history retains complete recent messages within the container frame budget",()=>{
 const history=Array.from({length:50},(_,index)=>({id:String(index),text:"あ".repeat(8000),signature:`signature-${index}`}));
 const result=boundedRoomToolResult("sideband_room_history",history) as {messages:typeof history;omitted:number};
 assert.ok(Buffer.byteLength(JSON.stringify(result))<=192*1024);assert.ok(result.omitted>0);assert.deepEqual(result.messages,history.slice(result.omitted));assert.equal(result.messages.at(-1),history.at(-1));
 const small=[{text:"recent"}];assert.equal(boundedRoomToolResult("sideband_room_history",small),small);assert.throws(()=>boundedRoomToolResult("sideband_room_members",history),/transport limit/);
});
test("Docker memory budgeting reserves engine headroom and refuses undersized engines",()=>{
 assert.deepEqual(dockerMemoryBudget(2945458176),{totalMiB:2809,limitMiB:2240});
 assert.throws(()=>dockerMemoryBudget(2*1024**3),/require at least/);
});
test("stop during Docker preparation fences a late create before attach",{timeout:testTimeout(3000)},async()=>{
 const pair=randomUUID(),machine=randomUUID(),creating=deferred(),release=deferred();let attached=0;
 const session=new DockerReviewSession(pair,machine,profile,"https://github.com/example/repo.git",randomUUID(),"",async()=>{},undefined,{
  attach:()=>{attached++;throw new Error("Unexpected attach");},
  command:async args=>{
   if(args[0]==="info")return String(4*1024**3);
   if(args[0]==="image")return JSON.stringify([{Id:`sha256:${"a".repeat(64)}`,Os:"linux",Config:{Labels:{"io.sideband.reviewer.protocol":"2","io.sideband.reviewer.analysis":"ida-9.5"}}}]);
   if(args[0]==="volume")return JSON.stringify([{Labels:{"sideband.pair":pair,"sideband.machine":machine}}]);
   if(args[0]==="container")throw new Error("No container yet");
   if(args[0]==="create"){creating.finish();await release.promise;}
   return"";
  }
 });
 const failed=assert.rejects(session.start(),/cancelled/);await creating.promise;await session.stop();release.finish();await failed;assert.equal(attached,0);
});
test("another stop cancels a resume waiting for its previous shutdown",{timeout:testTimeout(3000)},async()=>{
 const stopping=deferred(),release=deferred();let images=0,attached=0;
 const session=new DockerReviewSession(randomUUID(),randomUUID(),profile,"https://github.com/example/repo.git",randomUUID(),"",async()=>{},undefined,{
  attach:()=>{attached++;throw new Error("Unexpected attach");},command:async args=>{if(args[0]==="stop"){stopping.finish();await release.promise;}else images++;return"";}
 });
 const before=session.stop();await stopping.promise;const failed=assert.rejects(session.start(),/cancelled/);const after=session.stop();release.finish();await Promise.all([before,after,failed]);assert.equal(images,0);assert.equal(attached,0);
});
