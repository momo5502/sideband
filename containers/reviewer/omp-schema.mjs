// Capture schema only, from this image's pinned native OMP with synthetic auth.
import {spawn} from "node:child_process";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {DatabaseSync} from "node:sqlite";
const home=await mkdtemp("/tmp/sideband-omp-schema-");
const child=spawn("omp",["--mode","rpc","--no-ui","--no-title","--no-session","--no-extensions","--no-skills","--no-rules","--no-context-files","--no-lsp","--no-prewalk","--auto-approve","--approval-mode","yolo"],{
 cwd:home,env:{...process.env,HOME:home,PI_CODING_AGENT_DIR:`${home}/.omp/agent`,XDG_CONFIG_HOME:`${home}/config`,XDG_CACHE_HOME:`${home}/cache`,DISABLE_AUTOUPDATER:"1",DISABLE_UPDATES:"1",ANTHROPIC_API_KEY:"offline-schema-not-a-real-key",ANTHROPIC_BASE_URL:"http://127.0.0.1:1"},stdio:["pipe","pipe","pipe"]
});
const exited=new Promise(resolve=>child.once("exit",resolve));let buffer="",timer;
try{
 await new Promise((resolve,reject)=>{
  timer=setTimeout(()=>reject(new Error("Offline OMP schema initialization timed out.")),120000);
  child.once("error",reject);child.once("exit",()=>reject(new Error("OMP exited before schema initialization.")));child.stderr.resume();child.stdin.on("error",reject);
  child.stdout.on("data",chunk=>{buffer+=chunk;if(buffer.length>2*1024*1024){reject(new Error("OMP schema startup exceeded its output limit."));return;}let end;while((end=buffer.indexOf("\n"))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{const packet=JSON.parse(line);if(packet.type==="response"&&packet.id==="schema"){if(packet.success)resolve();else reject(new Error("OMP schema RPC failed."));}}catch{}}});
  child.stdin.write(JSON.stringify({type:"get_state",id:"schema"})+"\n");
 });
 const database=new DatabaseSync(`${home}/.omp/agent/agent.db`,{readOnly:true});
 try{
  const schema=database.prepare("SELECT type,name,sql FROM sqlite_master").all();
  await writeFile("/usr/local/share/sideband-reviewer/omp-schema.json",JSON.stringify(schema),{mode:0o644});
  console.log(`Captured ${schema.length} native OMP schema objects without model calls or real credentials.`);
 }finally{database.close();}
}finally{
 clearTimeout(timer);child.kill("SIGTERM");const kill=setTimeout(()=>child.kill("SIGKILL"),5000);await exited;clearTimeout(kill);child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();
 if(!home.startsWith("/tmp/sideband-omp-schema-"))throw new Error("Unsafe schema fixture cleanup.");await rm(home,{recursive:true,force:true});
}
