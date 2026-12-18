import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readdir,readFile,rename,symlink} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {ReviewerBuild,reviewerContext,reviewerPackage} from "../src/reviewer-build.js";
import {daybreakModel} from "../src/reviewer-options.js";
import {discoveryAuth} from "../src/reviewer-models.js";
const profile=(id="fixture")=>({id,label:id,image:"sideband-reviewer:test",claudeTokenFile:resolve("claude"),ompAuthFile:resolve("omp"),idaInstallerFile:resolve("ida-pro_95_x64linux.run"),memoryMiB:2048,cpus:2,domains:["github.com"]});

test("reviewer build context contains only shipped assets and cancel before preparation never invokes Docker",async()=>{
 const parent=await mkdtemp(join(tmpdir(),"sideband-build-test-"));
 try{
  const {root}=await reviewerPackage(resolve("dist/src/cli.js")),context=await reviewerContext(root,parent);
  assert.deepEqual((await readdir(context)).sort(),["containers","dist","package.json"]);assert.match(await readFile(join(context,"containers/reviewer/Dockerfile"),"utf8"),/sha256:/);assert.equal((await readdir(join(context,"dist"))).length,4);
  const outside=join(parent,"outside-dist");await rename(join(context,"dist"),outside);await symlink(outside,join(context,"dist"),process.platform==="win32"?"junction":"dir");await assert.rejects(reviewerContext(context,parent),/Invalid installed reviewer build asset/);
  let release!:()=>void;const safe=new Promise<void>(resolve=>{release=resolve;});const build=new ReviewerBuild(resolve("dist/src/cli.js"),"fixture",parent,()=>safe,async()=>assert.fail("cancelled build must not publish an image"));
  build.start(profile());assert.throws(()=>build.start(profile("another")),/already running/);const stopped=build.cancel();release();await stopped;assert.equal(build.state.phase,"cancelled");
 }finally{assert.ok(parent.startsWith(join(tmpdir(),"sideband-build-test-")));await rm(parent,{recursive:true,force:true});}
});
test("Daybreak defaults use an available specific model, not a retired alias or a newer non-Daybreak model",()=>{
 const other=[{id:"openai-codex/gpt-daybreak-blue-latest",label:"Retired alias"},{id:"openai-codex/gpt-6.2-sol",label:"GPT-6.2 Sol"}];
 assert.equal(daybreakModel(other),undefined);
 assert.equal(daybreakModel([...other,{id:"openai-codex/gpt-6-sol",label:"GPT-6 Sol"}]),"openai-codex/gpt-6-sol");
});
test("offline discovery forwards only provider/type metadata and refresh-independent placeholders",()=>{
 const original={version:1,credentials:[{provider:"openai-codex",credential:{type:"oauth",access:"must-not-forward-access",refresh:"must-not-forward-refresh",expires:0,accountId:"must-not-forward-account"}},{provider:"anthropic",credential:{type:"api_key",key:"must-not-forward-key"}}]};
 const projected=discoveryAuth(original);assert.ok(!projected.includes("must-not-forward"));const parsed=JSON.parse(projected);assert.equal(parsed.credentials.length,2);assert.ok(parsed.credentials[0].credential.expires>Date.now());assert.throws(()=>discoveryAuth({version:1,credentials:[]}),/no supported/);
});

test("Windows engine fails before build preparation or BuildKit and leaves a useful error",async()=>{
 const parent=await mkdtemp(join(tmpdir(),"sideband-build-test-")),calls:string[][]=[];let settled=0;
 class Fixture extends ReviewerBuild{
  protected override async command(args:string[]){calls.push(args);return "windows\n";}
  protected override async run(){assert.fail("Windows engine must not invoke buildx");return "";}
 }
 try{
  const build=new Fixture(resolve("dist/src/cli.js"),"fixture",parent,async()=>{},async()=>assert.fail("must not publish"),async()=>{settled++;});
  build.start(profile());await build.idle();assert.equal(build.state.phase,"failed");assert.match(build.state.error!,/Switch to Linux containers/);assert.match(build.state.log,/Linux container engine/);
  assert.deepEqual(calls,[["info","--format","{{.OSType}}"]]);assert.deepEqual(await readdir(parent),[]);assert.equal(settled,1);
 }finally{assert.ok(parent.startsWith(join(tmpdir(),"sideband-build-test-")));await rm(parent,{recursive:true,force:true});}
});

for(const initiallyExists of [false,true])test(`failed ${initiallyExists?"existing":"new"} builder bootstrap preserves cache, removes its registration and allows retry`,async()=>{
 const parent=await mkdtemp(join(tmpdir(),"sideband-build-test-")),calls:string[][]=[];let exists=initiallyExists,fail=true,published=0;
 class Fixture extends ReviewerBuild{
  protected override async command(args:string[]){
   calls.push(args);
   if(args[0]==="info"&&args[2]==="{{.OSType}}")return "linux\n";
   if(args[0]==="info"&&args[2]==="{{.MemTotal}}")return String(8*1024**3);
   if(args[0]==="buildx"&&args[1]==="inspect"){if(!exists)throw new Error("absent");return "Driver: docker-container\n";}
   if(args[0]==="buildx"&&args[1]==="rm"){exists=false;return "";}
   if(args[0]==="container")return JSON.stringify([{HostConfig:{Memory:4*1024**3,CpuQuota:200000}}]);
   if(args[0]==="image")return JSON.stringify([{Os:"linux",Id:`sha256:${"a".repeat(64)}`,Config:{Labels:{"io.sideband.reviewer.protocol":"2","io.sideband.reviewer.analysis":"ida-9.5-nexus-4"}}}]);
   return "";
  }
  protected override async run(args:string[]){calls.push(args);if(args[1]==="create")exists=true;if(args.includes("--bootstrap")&&fail)throw new Error("synthetic bootstrap failure");return "";}
 }
 try{
  const build=new Fixture(resolve("dist/src/cli.js"),"fixture",parent,async()=>{},async()=>{published++;},async()=>{},async path=>path,async()=>join(parent,"ida-installer-fixture"));build.start(profile());await build.idle();
  assert.equal(build.state.phase,"failed");assert.equal(published,0);assert.ok(calls.some(args=>JSON.stringify(args)===JSON.stringify(["buildx","rm","--keep-state","--force",build.name])));assert.equal(exists,false);assert.ok(!(await readdir(parent)).some(file=>file.startsWith("context-")));
  fail=false;build.start(profile());await build.idle();assert.equal(build.state.phase,"done");assert.equal(published,1);assert.equal(exists,true);assert.ok(calls.some(args=>args[1]==="build"));
  assert.ok(calls.every(args=>args[1]!=="prune"&&!(args[0]==="image"&&args[1]==="rm")&&!(args[0]==="volume"&&args[1]==="rm")));
 }finally{assert.ok(parent.startsWith(join(tmpdir(),"sideband-build-test-")));await rm(parent,{recursive:true,force:true});}
});
