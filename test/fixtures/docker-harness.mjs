import { createInterface } from "node:readline";
import { mkdir,readFile,writeFile,appendFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname,join } from "node:path";
const harness=process.argv[2],args=process.argv.slice(3),out=value=>console.log(JSON.stringify(value));
const option=name=>{const index=args.indexOf(name);return index<0?undefined:args[index+1];};
if(args[0]==="auth"&&args[1]==="import"){
 let input="";for await(const chunk of process.stdin)input+=chunk;await mkdir(process.env.PI_CODING_AGENT_DIR,{recursive:true});await writeFile(join(process.env.PI_CODING_AGENT_DIR,"fixture-auth.json"),input);
 const {DatabaseSync}=await import('node:sqlite'),d=new DatabaseSync(join(process.env.PI_CODING_AGENT_DIR,'agent.db'));
 const schema=JSON.parse(await readFile('/usr/local/share/sideband-reviewer/omp-schema.json','utf8'));
 for(const row of schema.filter(row=>row.type==='table'&&row.name!=='sqlite_sequence'&&row.sql))d.exec(row.sql);
 for(const row of schema.filter(row=>row.type!=='table'&&row.sql))d.exec(row.sql);
 d.close();process.exit(0);
}
if(args.includes("--version")){console.log("fixture 1");process.exit(0);}
const sessions=harness==="claude"?dirname(JSON.parse(option("--mcp-config")).mcpServers.sideband_managed.args.at(-1)):option("--session-dir");await mkdir(sessions,{recursive:true});
await writeFile(`/tmp/fixture-github-${harness}`,String(process.env.GH_TOKEN==="fake-edited-github-token"));
await writeFile(`/tmp/fixture-ida-${harness}.json`,JSON.stringify({home:process.env.HOME,license:process.env.IDA_LICENSE,nexus:process.env.IDA_NEXUS_STATE_DIR,mcp:process.env.IDA_MCP_STATE_DIR}));
const history=join(sessions,"fixture-history");
let session=option("--resume")??option("--session-id")??history;
if(harness==="claude"){
  const project=join(process.env.CLAUDE_CONFIG_DIR,"projects",process.cwd().replace(/[^a-zA-Z0-9]/g,"-"));await mkdir(project,{recursive:true});await writeFile(join(project,session+".jsonl"),JSON.stringify({sessionId:session,type:"user",message:{content:"fixture"}})+"\n");
}
if(args.includes("--resume"))out(harness==="omp"?{type:"notice",message:"RESTORED "+await readFile(history,"utf8").catch(()=>"")}:{type:"assistant",message:{content:[{type:"text",text:"RESTORED "+await readFile(history,"utf8").catch(()=>"")}]}});
if(harness==="omp"){
  if(args.includes("--resume"))out({type:"notice",message:`RESUMED MODEL ${option("--model")}`});
  out({type:"ready"});
}
async function roomSend(text){
  const mcp=JSON.parse(option("--mcp-config")),path=mcp.mcpServers.sideband_managed.args.at(-1),config=JSON.parse(await readFile(path,"utf8"));
  await new Promise((resolve,reject)=>{
    const socket=connect(config.port,"127.0.0.1"),reader=createInterface({input:socket});socket.on("error",reject);socket.once("connect",()=>socket.write(JSON.stringify({v:1,type:"hello",token:config.token})+"\n"));
    reader.on("line",line=>{const frame=JSON.parse(line);if(frame.type==="ready")socket.write(JSON.stringify({v:1,type:"tool",id:"fixture",name:"sideband_room_send",args:{text}})+"\n");else if(frame.type==="result"){socket.end();frame.error?reject(new Error(frame.error)):resolve();}});
  });
}
async function prompt(text){
  await appendFile(history,text+"\n");
  const content="SHARED "+await readFile("/workspace/repo/shared.txt","utf8");
  if(harness==="omp"){
    out({type:"agent_start"});out({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:content+" "+text}});
    if(text==="announce")out({type:"host_tool_call",id:"announce",toolName:"sideband_room_send",arguments:{text:"secondary announcement"}});
    else if(text==="escape")out({type:"host_tool_call",id:"escape",toolName:"control.list",arguments:{}});
    else out({type:"agent_end",isTerminal:true});
  }else{
    out({type:"assistant",message:{content:[{type:"text",text:content+" "+text}]}});
    if(text==="announce")await roomSend("primary announcement");out({type:"result",is_error:false});
  }
}
let queue=Promise.resolve();createInterface({input:process.stdin}).on("line",line=>{queue=queue.then(async()=>{
  const frame=JSON.parse(line);
  if(harness==="omp"){
    if(frame.type==="host_tool_result"){out({type:"agent_end",isTerminal:true});return;}
    out({type:"response",id:frame.id,success:true,data:frame.type==="get_state"?{sessionFile:history,isStreaming:false}:{}});
    if(frame.type==="prompt")await prompt(frame.message);
  }else if(frame.type==="control_request"){
    out({type:"control_response",response:{subtype:"success",request_id:frame.request_id,response:{}}});if(frame.request.subtype==="end_session")process.exit(0);
  }else if(frame.type==="user")await prompt(frame.message.content[0].text);
}).catch(()=>process.exit(1));}).on("close",()=>queue.finally(()=>process.exit(0)));
