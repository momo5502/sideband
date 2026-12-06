import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,stat,symlink,mkdir,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,relative,isAbsolute} from "node:path";
import {Registry} from "../src/persistence.js";
import {createReviewProfile,reviewProfileInput,storedReviewProfiles,profileTransportSafe,editReviewProfile,reviewProfileSettings,reviewProfilePatch,parseReviewProfileSettings} from "../src/review-profile.js";
import {reviewLicense,reviewSecrets} from "../src/docker-profiles.js";

const input={label:"Synthetic reviewers",claudeToken:"fake-claude-test-token",ompAuth:JSON.stringify({version:1,credentials:[{provider:"openai-codex",credential:{type:"oauth",access:"fake-access",refresh:"fake-refresh",expires:1}}]}),idaInstallerPath:join(tmpdir(),"ida-pro_95_x64linux.run"),idaLicense:'{"license":"fake-ida-license"}',primaryGithubToken:"fake-github-write"};
test("credential transfer requires TLS or an actual loopback peer",()=>{
 for(const remoteAddress of ["127.0.0.1","::1","::ffff:127.0.0.1"])assert.equal(profileTransportSafe({remoteAddress}),true);
 for(const remoteAddress of ["192.168.1.1","203.0.113.1","127.0.0.1.attacker.test",undefined]){assert.equal(profileTransportSafe({remoteAddress}),false);assert.equal(profileTransportSafe({remoteAddress,encrypted:true}),true);}
 assert.equal(profileTransportSafe(),false);
});
test("web profiles validate bounded write-only values and one explicit worker installer path",()=>{
 assert.equal(reviewProfileInput(input).label,input.label);
 for(const change of [{claudeTokenFile:"/private/key"},{image:"attacker/image"},{id:"chosen"},{claudeToken:"two tokens"},{ompAuth:"fake-secret-invalid-json"},{ompAuth:'{"version":1,"credentials":[]}'},{idaInstallerPath:"relative"},{idaLicense:""},{memoryMiB:1},{cpus:99},{domains:["localhost"]},{ompAuth:"x".repeat(100000)}]){
  assert.throws(()=>reviewProfileInput({...input,...change}),error=>error instanceof Error&&!error.message.includes("fake-secret")&&!error.message.includes("fake-access"));
 }
});
test("worker stores profile secrets privately and metadata survives restart without secret values",async()=>{
 const root=await mkdtemp(join(tmpdir(),"sideband-web-profile-")),file=join(root,"profiles.sqlite");let registry=await Registry.open(file,"worker");
 try{
  const profile=await createReviewProfile(root,registry,input,"sideband-reviewer:test",[]);
  const path=relative(await realpath(root),profile.claudeTokenFile);assert.ok(path&&!path.startsWith("..")&&!isAbsolute(path));
  assert.equal(await readFile(profile.claudeTokenFile,"utf8"),input.claudeToken);
  assert.equal(await readFile(profile.ompAuthFile,"utf8"),input.ompAuth);assert.equal(await reviewLicense(profile),input.idaLicense);
  const saved=JSON.stringify(registry.all("docker-profile"));for(const value of ["fake-claude-test-token","fake-refresh","fake-access","fake-github-write","fake-ida-license"])assert.ok(!saved.includes(value));
  if(process.platform!=="win32"){assert.equal((await stat(profile.claudeTokenFile)).mode&0o777,0o600);assert.equal((await stat(join(root,"review-profile-secrets"))).mode&0o777,0o700);}
  await registry.close();registry=await Registry.open(file,"worker");assert.equal(storedReviewProfiles(registry)[0]!.id,profile.id);
  const existing=Array.from({length:7},(_,i)=>({...profile,id:`existing-${i}`}));
  await assert.rejects(createReviewProfile(root,registry,input,"sideband-reviewer:test",existing),/eight-profile/);
 }finally{await registry.close();assert.ok(root.startsWith(join(tmpdir(),"sideband-web-profile-")));await rm(root,{recursive:true,force:true});}
});
test("profile storage refuses a linked secret directory",async()=>{
 const root=await mkdtemp(join(tmpdir(),"sideband-web-profile-")),outside=join(root,"outside");await mkdir(outside);const registry=await Registry.open(join(root,"profiles.sqlite"),"worker");
 try{
  await symlink(outside,join(root,"review-profile-secrets"),process.platform==="win32"?"junction":"dir");
  await assert.rejects(createReviewProfile(root,registry,input,"sideband-reviewer:test",[]),/Could not save/);assert.equal(storedReviewProfiles(registry).length,0);
 }finally{await registry.close();assert.ok(root.startsWith(join(tmpdir(),"sideband-web-profile-")));await rm(root,{recursive:true,force:true});}
});

test("write-only editing replaces, adds and removes credentials with version fencing",async()=>{
 const root=await mkdtemp(join(tmpdir(),"sideband-web-profile-")),registry=await Registry.open(join(root,"profiles.sqlite"),"worker");
 try{
  const original=await createReviewProfile(root,registry,input,"sideband-reviewer:test",[]),before=await reviewProfileSettings(registry,original);
  assert.equal(before.secrets.primaryGithubToken,true);assert.equal(before.secrets.secondaryGithubToken,false);assert.equal(before.secrets.idaLicense,true);assert.equal(before.idaInstallerConfigured,true);
  const edited=await editReviewProfile(root,registry,original.id,{primaryGithubToken:"fake-rotated-token",secondaryGithubToken:"fake-read-only",label:"Changed",memoryMiB:4096,cpus:2,domains:["github.com","api.github.com"]},1);
  assert.equal(edited.claudeTokenFile,original.claudeTokenFile);assert.equal(edited.image,original.image);assert.equal(edited.memoryMiB,4096);assert.equal((await reviewSecrets(edited,"primary")).githubToken,"fake-rotated-token");assert.equal((await reviewSecrets(edited,"secondary")).githubToken,"fake-read-only");
  const status=await reviewProfileSettings(registry,edited);assert.equal(status.version,2);assert.equal(status.secrets.secondaryGithubToken,true);assert.deepEqual(parseReviewProfileSettings(status),status);assert.ok(!JSON.stringify(status).includes("fake-"));
  await assert.rejects(editReviewProfile(root,registry,original.id,{primaryGithubToken:"stale-overwrite"},1),/changed/);assert.equal((await reviewSecrets(edited,"primary")).githubToken,"fake-rotated-token");
  const removed=await editReviewProfile(root,registry,original.id,{secondaryGithubToken:null},2);assert.equal((await reviewSecrets(removed,"secondary")).githubToken,"fake-rotated-token");assert.equal((await reviewProfileSettings(registry,removed)).secrets.secondaryGithubToken,false);
  const cleared=await editReviewProfile(root,registry,original.id,{primaryGithubToken:null},3);assert.deepEqual((await reviewProfileSettings(registry,cleared)).secrets,{primaryGithubToken:false,secondaryGithubToken:false,claudeToken:true,ompAuth:true,idaLicense:true});
  const restored=await editReviewProfile(root,registry,original.id,{claudeToken:input.claudeToken,ompAuth:input.ompAuth,idaLicense:input.idaLicense},4);assert.equal((await reviewSecrets(restored,"primary")).githubToken,undefined);assert.equal((await reviewSecrets(restored,"secondary")).githubToken,undefined);
  for(const patch of [{claudeToken:null},{ompAuth:null},{idaLicense:null},{primaryGithubTokenFile:"/other"},{image:"other"},{claudeToken:"two tokens"},{ompAuth:"invalid-json"},{idaInstallerPath:"relative"},{domains:["localhost"]},{label:null}])assert.throws(()=>reviewProfilePatch(patch));
  assert.throws(()=>parseReviewProfileSettings({...status,claudeToken:"must-not-return"}));
 }finally{await registry.close();assert.ok(root.startsWith(join(tmpdir(),"sideband-web-profile-")));await rm(root,{recursive:true,force:true});}
});
