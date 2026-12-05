// Disposable, offline container. stdin holds synthetic provider credentials, never real tokens.
import {spawn,spawnSync} from "node:child_process";
import {mkdir,writeFile} from "node:fs/promises";
let input="";for await(const chunk of process.stdin){input+=chunk;if(Buffer.byteLength(input)>128*1024)throw new Error("Auth export exceeded its limit.");}
const home="/tmp/sideband-model-catalog";await mkdir(home,{recursive:true});
const env={...process.env,HOME:home,PI_CODING_AGENT_DIR:`${home}/.omp/agent`,XDG_CONFIG_HOME:`${home}/config`,XDG_CACHE_HOME:`${home}/cache`,DISABLE_AUTOUPDATER:"1",DISABLE_UPDATES:"1"};
const imported=spawnSync("omp",["auth","import","-"],{cwd:home,env,input,stdio:["pipe","ignore","ignore"],timeout:90000});input="";
if(imported.status!==0)throw new Error("OMP auth import failed.");
const probe=`export default function(api){api.on('session_start',(_e,ctx)=>{try{const models=ctx.modelRegistry.getAvailable().slice(0,1000).map(m=>({selector:m.provider+'/'+m.id,name:m.name,thinking:m.thinking?(m.reasoning&&!m.thinking.unverified?m.thinking.efforts??[]:[]):undefined}));process.stderr.write('\\nSIDEBAND_CATALOG '+JSON.stringify({models})+'\\n');}catch{process.stderr.write('\\nSIDEBAND_CATALOG {"error":true}\\n');}});}`;
await writeFile(`${home}/probe.mjs`,probe);
const child=spawn("omp",["--mode","rpc","--no-ui","--no-title","--no-session","--no-extensions","--no-skills","--no-rules","--no-context-files","--no-lsp","--no-prewalk","-e",`${home}/probe.mjs`],{cwd:home,env,stdio:["pipe","ignore","pipe"]});
let buffer="",timer;
try{
 const result=await new Promise((resolve,reject)=>{
  timer=setTimeout(()=>reject(new Error("OMP catalog query timed out.")),90000);child.once("error",()=>reject(new Error("OMP could not start.")));child.once("exit",()=>reject(new Error("OMP exited before returning its catalog.")));
  child.stderr.on("data",chunk=>{buffer+=chunk;if(buffer.length>1024*1024){reject(new Error("OMP catalog exceeded its limit."));return;}let end;while((end=buffer.indexOf("\n"))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(line.startsWith("SIDEBAND_CATALOG "))try{const result=JSON.parse(line.slice(17));if(!Array.isArray(result.models))throw 0;resolve(result);}catch{reject(new Error("OMP returned an invalid catalog."));}}});
 });process.stdout.write(JSON.stringify(result));
}finally{clearTimeout(timer);child.kill("SIGKILL");}
