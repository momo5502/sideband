import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { claudeShellSmoke } from "./claude-shell-smoke.mjs";

assert.notEqual(process.getuid(), 0, "reviewers must not run as root");
const versions = JSON.parse(await readFile(new URL("versions.json", import.meta.url), "utf8"));
for (const name of ["claude", "omp", "sideband", "node", "npm", "python", "pip3", "git", "gh", "rg", "fd", "gcc", "g++", "make", "cmake", "pkg-config", "bwrap", "socat"]) {
  const output = execFileSync(name, name === "socat" ? ["-V"] : ["--version"], { encoding: "utf8", timeout: 120000 });
  if (versions[name]) assert.ok(output.includes(versions[name].version), `${name} version must match the lock`);
  console.log(output.split("\n")[0]);
}
assert.equal(typeof createRequire(import.meta.url)("/opt/sideband/dist/sideband-omp.cjs"), "function");
async function rpcStartup(command, args, frame, accepts) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env,
    // Synthetic credentials, unreachable endpoint: initialization must need no model call.
    ANTHROPIC_API_KEY: "sideband-image-smoke-not-a-real-key", ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } });
  let buffer = "", errors = "", finished = false;
  const exited = new Promise(resolve => child.once("close", resolve));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${command} RPC initialization timed out: ${errors}`)), 120000);
      const finish = error => { if (finished) return; finished = true; clearTimeout(timer); error ? reject(error) : resolve(); };
      child.once("error", finish); child.once("exit", code => finish(new Error(`${command} exited (${code}) before RPC initialization: ${errors}`)));
      child.stderr.on("data", chunk => { errors = (errors + chunk.toString()).slice(-16000); });
      child.stdout.on("data", chunk => {
        buffer += chunk.toString(); if (buffer.length > 1024 * 1024) { finish(new Error(`${command} startup output exceeded its limit.`)); return; }
        let newline; while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          let packet; try { packet = JSON.parse(line); } catch { continue; }
          if (packet.type === "response" && packet.id === frame.id && packet.success === false || packet.type === "control_response" && packet.response?.request_id === frame.request_id && packet.response.subtype === "error") finish(new Error(`${command} rejected RPC initialization.`));
          else if (accepts(packet)) finish();
        }
      });
      child.stdin.on("error", finish); child.stdin.write(JSON.stringify(frame) + "\n");
    });
    console.log(`${command}: offline RPC initialization passed`);
  } finally {
    child.kill("SIGTERM"); const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited; clearTimeout(kill);
  }
}
await rpcStartup("claude", ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'],
  { type: "control_request", request_id: "smoke", request: { subtype: "initialize" } }, packet => packet.type === "control_response" && packet.response?.request_id === "smoke" && packet.response.subtype === "success");
const ompArgs=["--mode", "rpc", "--no-ui", "--no-title", "--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-prewalk", "--auto-approve", "--approval-mode", "yolo"];
const {DatabaseSync}=await import("node:sqlite");
const expected=JSON.parse(await readFile('/usr/local/share/sideband-reviewer/omp-schema.json','utf8'));
const schema=new Map(expected.map(row=>[JSON.stringify([row.type,row.name]),new Set([row.sql,...(row.alternateSql??[])])]));
const schemaError=objects=>objects.length<expected.length?"missing trusted objects":objects.length>expected.length||objects.some(row=>!schema.get(JSON.stringify([row.type,row.name]))?.has(row.sql))?"differs from trusted schema":undefined;
assert.equal(schemaError(expected.slice(0,50)),"missing trusted objects");
const ompAuth=JSON.stringify({version:1,credentials:[
  {provider:"anthropic",credential:{type:"api_key",key:"sideband-image-smoke-not-a-real-key"}},
  {provider:"openai-codex",credential:{type:"oauth",access:"sideband-image-smoke-access",refresh:"sideband-image-smoke-refresh",expires:4102444800000,accountId:"sideband-image-smoke"}}
]});
execFileSync("omp",["auth","import","-"],{input:ompAuth,stdio:["pipe","ignore","pipe"],timeout:120000});
await rpcStartup("omp",ompArgs,{type:"get_state",id:"smoke"},packet=>packet.type==="response"&&packet.id==="smoke"&&packet.success===true);
const authDatabase=new DatabaseSync(`${process.env.HOME}/.omp/agent/agent.db`,{readOnly:true});
try{
  assert.equal(schemaError(authDatabase.prepare('SELECT type,name,sql FROM sqlite_master').all()),undefined,'native schema including triggers/views matches the trusted build-time snapshot');
  const tables=authDatabase.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name);
  assert.ok(tables.includes("auth_credentials"));
  assert.ok(tables.every(name=>name.startsWith("auth_")||["cache","settings","meta","model_perf","model_usage","command_usage","hint_usage","notice_claims","schema_version","usage_history","sqlite_sequence","clients","client_usage"].includes(name)),"native OMP startup schema must match the launcher's credential/config reset policy");
  assert.ok(tables.includes("settings"),"full native startup includes settings that the launcher must reset");
  assert.equal(authDatabase.prepare('SELECT COUNT(*) AS count FROM meta').get().count,0,'fresh meta has no schema marker; migration tables remain separate');
  console.log("omp: native database schema verified; launcher resets settings/cache/metadata and retains auth/usage");
}finally{authDatabase.close();}
const namespaces = spawnSync("bwrap", ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "--", "/bin/true"], { encoding: "utf8", timeout: 30000 });
console.log(namespaces.status === 0 ? "bubblewrap: namespace probe passed (Claude sandbox still requires launcher configuration)" : "bubblewrap: namespace probe blocked; Claude shell sandbox is not verified under these Docker flags");
const shell = await claudeShellSmoke(true);
console.log(shell.shell && shell.scrubbed ? "Claude subprocess scrub: shell and environment probe passed" : "Claude subprocess scrub: unavailable with these Docker flags; not enabled by default");
const ordinaryShell = await claudeShellSmoke(false);
assert.ok(ordinaryShell.shell, `Claude Bash must work under the default configuration: ${ordinaryShell.result}`);
console.log("claude: Bash executed successfully against the local API fixture");
assert.ok((await stat("/usr/local/bin/claude")).mode & 0o111);
await assert.rejects(access("/var/run/docker.sock"));
await assert.rejects(writeFile("/usr/local/bin/sideband-smoke-write", "must fail"));
await writeFile("/workspace/hello.c", '#include <stdio.h>\nint main(void) { puts("C works"); return 0; }\n');
execFileSync("gcc", ["/workspace/hello.c", "-o", "/workspace/hello-c"]);
assert.equal(execFileSync("/workspace/hello-c", { encoding: "utf8" }).trim(), "C works");
await writeFile("/workspace/hello.cpp", '#include <iostream>\nint main() { std::cout << "C++ works"; }\n');
execFileSync("g++", ["/workspace/hello.cpp", "-o", "/workspace/hello-cpp"]);
assert.equal(execFileSync("/workspace/hello-cpp", { encoding: "utf8" }), "C++ works");
assert.equal(execFileSync("python", ["-c", "print('Python works')"], { encoding: "utf8" }).trim(), "Python works");
execFileSync("python", ["-m", "venv", "/workspace/venv"]);
console.log("Reviewer smoke configuration: non-root, read-only system, both harnesses, Sideband and build tools passed without external network or real credentials.");
