import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readdir,readFile,rename,symlink} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {ReviewerBuild,reviewerContext,reviewerPackage} from "../src/reviewer-build.js";
import {daybreakModel} from "../src/reviewer-options.js";
import {discoveryAuth} from "../src/reviewer-models.js";

test("reviewer build context contains only shipped assets and cancel before preparation never invokes Docker",async()=>{
 const parent=await mkdtemp(join(tmpdir(),"sideband-build-test-"));
 try{
  const {root}=await reviewerPackage(resolve("dist/src/cli.js")),context=await reviewerContext(root,parent);
  assert.deepEqual((await readdir(context)).sort(),["containers","dist","package.json"]);assert.match(await readFile(join(context,"containers/reviewer/Dockerfile"),"utf8"),/sha256:/);assert.equal((await readdir(join(context,"dist"))).length,4);
  const outside=join(parent,"outside-dist");await rename(join(context,"dist"),outside);await symlink(outside,join(context,"dist"),process.platform==="win32"?"junction":"dir");await assert.rejects(reviewerContext(context,parent),/Invalid installed reviewer build asset/);
  let release!:()=>void;const safe=new Promise<void>(resolve=>{release=resolve;});const build=new ReviewerBuild(resolve("dist/src/cli.js"),"fixture",parent,()=>safe,async()=>assert.fail("cancelled build must not publish an image"));
  build.start("fixture");assert.throws(()=>build.start("another"),/already running/);const stopped=build.cancel();release();await stopped;assert.equal(build.state.phase,"cancelled");
 }finally{assert.ok(parent.startsWith(join(tmpdir(),"sideband-build-test-")));await rm(parent,{recursive:true,force:true});}
});
test("Daybreak Blue defaults use an available selector and never invent a fallback",()=>{
 assert.equal(daybreakModel([{id:"provider/daybreak-full",label:"Daybreak"},{id:"openai-codex/gpt-daybreak-blue-latest",label:"Daybreak Blue"}]),"openai-codex/gpt-daybreak-blue-latest");assert.equal(daybreakModel([{id:"other",label:"other"}]),undefined);
});
test("offline discovery forwards only provider/type metadata and refresh-independent placeholders",()=>{
 const original={version:1,credentials:[{provider:"openai-codex",credential:{type:"oauth",access:"must-not-forward-access",refresh:"must-not-forward-refresh",expires:0,accountId:"must-not-forward-account"}},{provider:"anthropic",credential:{type:"api_key",key:"must-not-forward-key"}}]};
 const projected=discoveryAuth(original);assert.ok(!projected.includes("must-not-forward"));const parsed=JSON.parse(projected);assert.equal(parsed.credentials.length,2);assert.ok(parsed.credentials[0].credential.expires>Date.now());assert.throws(()=>discoveryAuth({version:1,credentials:[]}),/no supported/);
});
