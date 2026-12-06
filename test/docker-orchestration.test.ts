import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { RoomServer } from "../src/room-server.js";
import { RoomClient } from "../src/room-client.js";
import { BrowserRoomClient } from "../src/browser-protocol.js";
import type { ControlSnapshot } from "../src/orchestration-protocol.js";
import { AgentKeys } from "../src/room-protocol.js";
import { testTimeout } from "./waits.js";

test("web launch assigns a Docker pair without host harnesses and coordinates both archived/resumed assignments",{timeout:testTimeout(15000)},async()=>{
  const server=await RoomServer.start({host:"127.0.0.1",port:0,statusPort:0}),profile={server:`127.0.0.1:${server.port}`,password:server.password};
  const worker=new RoomClient(profile,"worker"),web=new BrowserRoomClient(`ws://127.0.0.1:${server.statusPort}/browser-ws`,server.password,"owner",undefined,url=>new WebSocket(url,{origin:`http://127.0.0.1:${server.statusPort}`}) as unknown as globalThis.WebSocket);
  const machineId=randomUUID(),commands:any[]=[];
  worker.onEvent((event,command)=>{if(event==="control.command"){commands.push(command);void worker.request("control.reply",{id:command.id,result:{accepted:true}});}});
  try{
    await worker.connect();await web.connect();
    await worker.request("control.worker",{machine:{id:machineId,name:"Docker only",platform:"win32",harnesses:[],online:true}});
    await worker.request("control.features",{reviewSetup:true,dockerReviews:[{id:"local",label:"Review pair"}]});
    await assert.rejects(worker.request("control.features",{dockerReviews:[{id:"bad",label:"bad",claudeToken:"never forwarded"}]}));
    await assert.rejects(worker.request("control.launch_review",{}),/authenticated web panel/);
    const launched=await web.request<{pairId:string;primaryId:string;secondaryId:string}>("control.launch_review",{machineId,profile:"local",name:"review",repository:"https://github.com/example/repo.git",room:"review"});
    const list=()=>web.request<ControlSnapshot>("control.list"),agents=(await list()).agents;
    assert.equal(agents.length,2);assert.equal(new Set(agents.map(agent=>agent.review!.pairId)).size,1);assert.deepEqual(agents.map(agent=>agent.harness).sort(),["claude","omp"]);
    assert.equal(commands[0].method,"launch_review");assert.equal(commands[0].params.ownerId,web.identity!.id);
    await assert.rejects(worker.request("control.review_workflow",{agentId:launched.primaryId}),/authenticated web panel/);
    await assert.rejects(worker.request("control.review_build",{machineId,action:"start",profile:"local"}),/authenticated web panel/);
    await assert.rejects(worker.request("control.review_profile",{machineId,profile:{}}),/authenticated web panel/);
    await assert.rejects(worker.request("control.review_profile_settings",{machineId,profileId:"local"}),/authenticated web panel/);
    await assert.rejects(web.request("control.review_profile_settings",{machineId,profileId:"local"}),/profile editing support/);
    await worker.request("control.features",{reviewProfileEdit:true});
    await assert.rejects(web.request("control.review_profile_settings",{machineId,profileId:"local",version:1,patch:{domains:["*.microsoft.com"]}}),/Update this worker/);
    await worker.request("control.features",{reviewWildcards:true});
    await assert.rejects(web.request("control.review_profile_settings",{machineId,profileId:"local",version:1,patch:{claudeTokenFile:"/private/key"}}),/Unexpected/);
    await assert.rejects(web.request("control.review_profile",{machineId,profile:{}}),/profile creation support/);
    await worker.request("control.features",{reviewProfiles:true});
    await assert.rejects(web.request("control.review_profile",{machineId,profile:{claudeTokenFile:"/private/key"}}),/Unexpected/);
    await assert.rejects(web.request("control.review_build",{machineId,action:"start",profile:"local",context:"/arbitrary"}),/Unexpected/);
    await web.request("control.review_workflow",{agentId:launched.primaryId,text:"operator revision",version:1});
    assert.equal(commands.at(-1).method,"review_workflow");assert.equal(commands.at(-1).params.pairId,launched.pairId);
    const keys=new AgentKeys("scoped"),issue=(id:string)=>worker.request("control.room_credential",{agentId:id,publicKey:keys.identity.publicKey});
    await issue(launched.primaryId);await issue(launched.secondaryId);
    // Fixture publishes completed workspace/session metadata through inventory.
    const inventory=await worker.request<{errors:unknown[]}>("control.inventory",{agents:agents.map(({canRename:_rename,...agent})=>({...agent,canResume:true,state:"stopped"}))});
    assert.deepEqual(inventory.errors,[]);
    await web.request("control.action",{agentId:launched.primaryId,action:"archive"});
    assert.ok((await list()).agents.every(agent=>agent.archived));
    await assert.rejects(issue(launched.primaryId));await assert.rejects(issue(launched.secondaryId));
    await web.request("control.action",{agentId:launched.secondaryId,action:"resume"});
    assert.ok((await list()).agents.every(agent=>!agent.archived));
    await issue(launched.primaryId);await issue(launched.secondaryId);
    await assert.rejects(web.request("control.action",{agentId:launched.primaryId,action:"room",room:"escape"}),/share their launch room/);
    await assert.rejects(web.request("control.launch_review",{machineId,profile:"absent",name:"no",repository:"https://github.com/example/repo.git",room:"review"}),/configured/);
  }finally{web.disconnect();await worker.close();await server.close();}
});
