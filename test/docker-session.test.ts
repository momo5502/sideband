import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {resolve} from "node:path";
import {DockerReviewSession,boundedRoomToolResult,REVIEW_ANALYSIS} from "../src/docker-session.js";
import {dockerProfile} from "../src/docker-profiles.js";
import {dockerMemoryBudget} from "../src/docker-memory.js";
import {testTimeout} from "./waits.js";

const profile=dockerProfile({id:"test",image:"test:local",claudeTokenFile:resolve("fake-token"),ompAuthFile:resolve("fake-export"),idaInstallerFile:resolve("ida-pro_95_x64linux.run"),idaLicenseFile:resolve("fake.hexlic"),memoryMiB:2048});
const savedContainer=(pair:string,machine:string,image:string,volumes:string[],running=false)=>({Image:image,Config:{User:"1000:1000",Labels:{"sideband.pair":pair,"sideband.machine":machine}},State:{Running:running},HostConfig:{NetworkMode:"none",Privileged:false,ReadonlyRootfs:true,CapDrop:["ALL"],CapAdd:[],SecurityOpt:["no-new-privileges"],PidMode:"",UTSMode:"",IpcMode:"private",Devices:[],DeviceRequests:[],Binds:[],PortBindings:{},Memory:profile.memoryMiB*1024**2,NanoCpus:profile.cpus*1e9},Mounts:volumes.map((Name,index)=>({Name,Type:"volume",Driver:"local",Destination:["/workspace","/state","/analysis"][index]}))});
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
   if(args[0]==="image")return JSON.stringify([{Id:`sha256:${"a".repeat(64)}`,Os:"linux",Config:{Labels:{"io.sideband.reviewer.protocol":"2","io.sideband.reviewer.analysis":REVIEW_ANALYSIS}}}]);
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

test("saved incompatible pairs replace only the container image and leave the old pin on startup failure",async()=>{
 const pair=randomUUID(),machine=randomUUID(),oldId=`sha256:${"b".repeat(64)}`,currentId=`sha256:${"a".repeat(64)}`,volumes=["work","state","analysis"].map(kind=>`sideband-review-${pair}-${kind}`);
 const calls:string[][]=[];let remembered="",migrated=false;
 const session=new DockerReviewSession(pair,machine,profile,"https://github.com/example/repo.git",randomUUID(),"",async(image,isMigration)=>{remembered=image;migrated=!!isMigration;},oldId,{
  attach:()=>{throw new Error("migration complete");},
  command:async args=>{
   calls.push(args);
   if(args[0]==="info")return String(4*1024**3);
   if(args[0]==="image"){const id=args[2]===oldId?oldId:currentId,analysis=id===oldId?"ida-9.5":REVIEW_ANALYSIS;return JSON.stringify([{Id:id,Os:"linux",Config:{Labels:{"io.sideband.reviewer.protocol":"2","io.sideband.reviewer.analysis":analysis}}}]);}
   if(args[0]==="volume")return JSON.stringify([{Labels:{"sideband.pair":pair,"sideband.machine":machine}}]);
   if(args[0]==="container")return JSON.stringify([savedContainer(pair,machine,oldId,volumes)]);
   return"";
  }
 });
 await assert.rejects(session.start(),/migration complete/);
 assert.equal(remembered,"");
 assert.ok(calls.some(args=>args[0]==="rm"&&args[1]===`sideband-review-${pair}`));
 assert.ok(calls.some(args=>args[0]==="create"&&args.includes(currentId)));
 assert.ok(!calls.some(args=>args[0]==="volume"&&args[1]==="rm"));
 assert.equal(migrated,false);
});

test("incompatible image migration refuses to remove a running saved container",async()=>{
 const pair=randomUUID(),machine=randomUUID(),oldId=`sha256:${"b".repeat(64)}`,currentId=`sha256:${"a".repeat(64)}`,volumes=["work","state","analysis"].map(kind=>`sideband-review-${pair}-${kind}`),calls:string[][]=[];
 const session=new DockerReviewSession(pair,machine,profile,"https://github.com/example/repo.git",randomUUID(),"",async()=>{throw new Error("must not repin");},oldId,{
  attach:()=>{throw new Error("must not attach");},
  command:async args=>{
   calls.push(args);
   if(args[0]==="info")return String(4*1024**3);
   if(args[0]==="image"){const id=args[2]===oldId?oldId:currentId,analysis=id===oldId?"ida-9.5":REVIEW_ANALYSIS;return JSON.stringify([{Id:id,Os:"linux",Config:{Labels:{"io.sideband.reviewer.protocol":"2","io.sideband.reviewer.analysis":analysis}}}]);}
   if(args[0]==="volume")return JSON.stringify([{Labels:{"sideband.pair":pair,"sideband.machine":machine}}]);
   if(args[0]==="container")return JSON.stringify([savedContainer(pair,machine,oldId,volumes,true)]);
   return"";
  }
 });
 await assert.rejects(session.start(),/stopped saved pair/);
 assert.ok(!calls.some(args=>args[0]==="rm"||args[0]==="create"));
});

test("legacy image migration rethrows transient image inspection failures",async()=>{
 const pair=randomUUID(),machine=randomUUID(),oldId=`sha256:${"b".repeat(64)}`,calls:string[][]=[];
 const session=new DockerReviewSession(pair,machine,profile,"https://github.com/example/repo.git",randomUUID(),"",async()=>{throw new Error("must not repin");},oldId,{
  attach:()=>{throw new Error("must not attach");},
  command:async args=>{calls.push(args);if(args[0]==="info")return String(4*1024**3);if(args[0]==="image")throw new Error("Docker image failed: context deadline exceeded");return"";}
 });
 await assert.rejects(session.start(),/context deadline exceeded/);
 assert.equal(calls.filter(args=>args[0]==="image").length,1);
 assert.ok(!calls.some(args=>args[0]==="rm"||args[0]==="create"));
});
