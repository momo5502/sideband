// Capture the schema reached by the pinned OMP's real auth-import and RPC flow.
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {createServer} from "node:http";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {DatabaseSync} from "node:sqlite";
const home=await mkdtemp("/tmp/sideband-omp-schema-");
const server=createServer((request,response)=>{
 let body="";request.setEncoding("utf8");request.on("data",chunk=>body+=chunk);request.on("end",()=>{
  if(request.method!=="POST"||!request.url?.startsWith("/v1/messages")||!body){response.writeHead(404).end();return;}
  requests++;
  response.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache"});
  const events=[
   ["message_start",{type:"message_start",message:{id:"msg_sideband_schema",type:"message",role:"assistant",content:[],model:"claude-sonnet-4-5",stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}}],
   ["content_block_start",{type:"content_block_start",index:0,content_block:{type:"text",text:""}}],
   ["content_block_delta",{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"ok"}}],
   ["content_block_stop",{type:"content_block_stop",index:0}],
   ["message_delta",{type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:1}}],
   ["message_stop",{type:"message_stop"}]
  ];
  response.end(events.map(([event,data])=>`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""));
 });
});
let requests=0,child,timer;
const closed=new Promise(resolve=>server.once("close",resolve));
try{
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 const address=server.address();assert.ok(address&&typeof address!=="string");
 const env={...process.env,HOME:home,PI_CODING_AGENT_DIR:`${home}/.omp/agent`,XDG_CONFIG_HOME:`${home}/config`,XDG_CACHE_HOME:`${home}/cache`,DISABLE_AUTOUPDATER:"1",DISABLE_UPDATES:"1",ANTHROPIC_API_KEY:"offline-schema-not-a-real-key",ANTHROPIC_BASE_URL:`http://127.0.0.1:${address.port}`};
 const auth=JSON.stringify({version:1,credentials:[
  {provider:"anthropic",credential:{type:"api_key",key:"offline-schema-not-a-real-key"}},
  {provider:"openai-codex",credential:{type:"oauth",access:"offline-schema-access",refresh:"offline-schema-refresh",expires:4102444800000,accountId:"offline-schema-account"}}
 ]});
 const imported=spawnSync("omp",["auth","import","-"],{cwd:home,env,input:auth,stdio:["pipe","ignore","pipe"],timeout:120000});
 if(imported.status!==0)throw new Error("Offline OMP schema auth import failed.");
 const capture=()=>{
  const database=new DatabaseSync(`${home}/.omp/agent/agent.db`,{readOnly:true});
  try{return database.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();}finally{database.close();}
 };
 child=spawn("omp",["--mode","rpc","--no-ui","--no-title","--no-session","--no-extensions","--no-skills","--no-rules","--no-context-files","--no-lsp","--no-prewalk","--auto-approve","--approval-mode","yolo","--model","anthropic/claude-sonnet-4-5"],{cwd:home,env,stdio:["pipe","pipe","pipe"]});
 const first=await new Promise((resolve,reject)=>{
  let buffer="",errors="",before,sawText=false;
  timer=setTimeout(()=>reject(new Error(`Offline OMP schema turn timed out: ${errors}`)),120000);
  child.once("error",reject);child.once("exit",()=>reject(new Error(`OMP exited before schema turn settled: ${errors}`)));
  child.stderr.on("data",chunk=>errors=(errors+chunk.toString()).slice(-16000));child.stdin.on("error",reject);
  child.stdout.on("data",chunk=>{buffer+=chunk;if(buffer.length>2*1024*1024){reject(new Error("OMP schema startup exceeded its output limit."));return;}let end;while((end=buffer.indexOf("\n"))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{
   const packet=JSON.parse(line);
   if(packet.type==="response"&&packet.id==="schema"){if(packet.success===false){reject(new Error("OMP schema RPC failed."));continue;}before=capture();child.stdin.write(JSON.stringify({type:"prompt",id:"turn",message:"Reply with exactly ok.",streamingBehavior:"steer"})+"\n");}
   else if(packet.type==="response"&&packet.id==="turn"&&packet.success===false)reject(new Error("OMP schema prompt failed."));
   else if(packet.type==="message_update"&&packet.assistantMessageEvent?.type==="text_delta"&&String(packet.assistantMessageEvent.delta).includes("ok"))sawText=true;
   else if(packet.type==="agent_end"&&packet.isTerminal!==false&&!packet.awaitingAsyncWork){try{assert.ok(before);assert.equal(requests,1);assert.ok(sawText);assert.deepEqual(capture(),before);resolve(before);}catch(error){reject(error);}}
  }catch{}}});
  child.stdin.write(JSON.stringify({type:"get_state",id:"schema"})+"\n");
 });
 const names=new Set(first.map(row=>`${row.type}:${row.name}`));
 assert.ok(names.has("table:auth_broker_local_providers"));
 const database=new DatabaseSync(`${home}/.omp/agent/agent.db`,{readOnly:true});
 try{
  const columns=table=>new Set(database.prepare(`PRAGMA table_info("${table}")`).all().map(row=>row.name));
  assert.ok(columns("auth_credentials").has("salt"));assert.ok(columns("clients").has("version"));
  for(const table of ["command_usage","hint_usage"])for(const column of ["frecency","frecency_at","frecency_count"])assert.ok(columns(table).has(column));
 }finally{database.close();}
 const stopped=new Promise(resolve=>child.once("exit",resolve));child.kill("SIGTERM");const kill=setTimeout(()=>child.kill("SIGKILL"),5000);await stopped;clearTimeout(kill);child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();child=undefined;
 assert.deepEqual(capture(),first);
 const migrated=new DatabaseSync(`${home}/.omp/agent/agent.db`);
 let alternate;
 try{
  migrated.exec("ALTER TABLE clients DROP COLUMN version;ALTER TABLE clients ADD COLUMN version TEXT;ALTER TABLE auth_credentials DROP COLUMN salt;ALTER TABLE auth_credentials ADD COLUMN salt TEXT DEFAULT NULL");
  alternate=new Map(migrated.prepare("SELECT name,sql FROM sqlite_master WHERE name IN (?,?)").all("clients","auth_credentials").map(row=>[row.name,row.sql]));
 }finally{migrated.close();}
 const trusted=first.map(row=>alternate.has(row.name)?{...row,alternateSql:[alternate.get(row.name)]}:row);
 for(const name of ["clients","auth_credentials"]){const row=trusted.find(item=>item.name===name);assert.ok(row?.alternateSql?.[0]);assert.notEqual(row.sql,row.alternateSql[0]);}
 await writeFile("/usr/local/share/sideband-reviewer/omp-schema.json",JSON.stringify(trusted),{mode:0o644});
 console.log(`Captured ${first.length} steady-state native OMP schema objects after an offline synthetic prompt.`);
}finally{
 clearTimeout(timer);if(child){child.kill("SIGTERM");const done=new Promise(resolve=>child.once("exit",resolve)),kill=setTimeout(()=>child.kill("SIGKILL"),5000);await done;clearTimeout(kill);child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();}
 server.close();await closed;
 if(!home.startsWith("/tmp/sideband-omp-schema-"))throw new Error("Unsafe schema fixture cleanup.");await rm(home,{recursive:true,force:true});
}
