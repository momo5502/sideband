import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { browseFolders, existingFolder } from "../src/worker-folders.js";
import { launchSpec, type ControlSnapshot, type GroupLaunchResult, type OutputSnapshot } from "../src/orchestration-protocol.js";
import { RoomServer } from "../src/room-server.js";
import { Worker } from "../src/worker.js";
import { BrowserRoomClient } from "../src/browser-protocol.js";
import { AgentStore } from "../src/persistence.js";
import { testTimeout } from "./waits.js";

async function until(check: () => boolean | Promise<boolean>) { const end = Date.now() + testTimeout(15000); while (!await check()) { if (Date.now() > end) throw new Error("Folder lifecycle did not settle"); await new Promise(r => setTimeout(r, 20)); } }
test("existing folders validate cross-machine input and browsing returns bounded directory-only pages", async () => {
  for (const folder of ["C:\\project", "\\\\server\\share\\project", "\\\\?\\C:\\project", "/home/user/project"]) assert.equal(launchSpec({ name: "a", harness: "omp", folder }).folder, folder);
  for (const folder of ["relative", "C:relative", "./project", "bad\0path"]) assert.throws(() => launchSpec({ name: "a", harness: "omp", folder }));
  assert.throws(() => launchSpec({ name: "a", harness: "omp", folder: "/project", repository: "https://example.com/repo.git" }), /either/);
  assert.throws(() => launchSpec({ name: "a", harness: "omp", folder: "/project", ref: "main" }), /repository is required/);
  const directory = await mkdtemp(join(tmpdir(), "sideband-folder-list-"));
  try {
    await Promise.all(Array.from({ length: 105 }, (_, i) => mkdir(join(directory, `folder-${String(i).padStart(3, "0")}`))));
    await writeFile(join(directory, "private-file.txt"), "contents never returned");
    const first = await browseFolders(directory), second = await browseFolders(directory, first.next);
    assert.equal(first.entries.length, 100); assert.equal(second.entries.length, 5); assert.equal(second.next, undefined);
    assert.equal(new Set([...first.entries, ...second.entries].map(entry => entry.path)).size, 105);
    assert.ok(!JSON.stringify(first).includes("private-file")); assert.equal(first.path, await realpath(directory));
    await assert.rejects(existingFolder(join(directory, "private-file.txt")), /not a folder/);
    await assert.rejects(existingFolder("relative"), /absolute/);
  } finally { assert.ok(directory.startsWith(join(tmpdir(), "sideband-folder-list-"))); await rm(directory, { recursive: true, force: true }); }
});

test("agents use external folders in place, share explicitly, recover sessions and preserve files on archive/failure", { timeout: testTimeout(60000) }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "sideband-existing-folder-")), root = join(directory, "agents"), folder = join(directory, "project & literal"), other = join(directory, "other"), fixture = join(directory, "omp.mjs");
  await mkdir(folder); await mkdir(other); await writeFile(join(folder, "keep.txt"), "original"); const mode = (await stat(folder)).mode;
  await writeFile(fixture, `import{createInterface}from'node:readline';import{mkdir,appendFile,readFile}from'node:fs/promises';import{existsSync}from'node:fs';import{join}from'node:path';
if(process.argv.includes('--version')){console.log('fixture');process.exit(0);}if(process.argv.includes('--no-session')){process.stderr.write('SIDEBAND_MODELS {"models":[{"provider":"openai-codex","id":"gpt-daybreak-blue-latest","isDefault":true}]}\\n');process.exit(0);}
const args=process.argv,sessions=args[args.indexOf('--session-dir')+1],file=join(sessions,'history');await mkdir(sessions,{recursive:true});
if(existsSync(join(process.cwd(),'require-model'))&&!args.includes('--model')){process.stderr.write('No default model selected.\\n');process.exit(1);}
const out=v=>console.log(JSON.stringify(v));if(args.includes('--resume'))out({type:'notice',message:'RESTORED '+await readFile(file,'utf8')});out({type:'ready'});
let q=Promise.resolve();createInterface({input:process.stdin}).on('line',line=>{q=q.then(async()=>{const v=JSON.parse(line);out({type:'response',id:v.id,success:true,data:v.type==='get_state'?{sessionFile:file,isStreaming:false}:{}});if(v.type==='prompt'){await appendFile(file,v.message+'\\n');out({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:process.cwd()+' '+v.message}});out({type:'agent_end',isTerminal:true});}});}).on('close',()=>{q.finally(()=>process.exit(0));});`);
  const server = await RoomServer.start({ host: "127.0.0.1", port: 0, statusPort: 0 }), profile = { server: `127.0.0.1:${server.port}`, password: server.password }, origin = `http://127.0.0.1:${server.statusPort}`;
  const web = new BrowserRoomClient(`ws://127.0.0.1:${server.statusPort}/browser-ws`, server.password, "human", undefined, url => new WebSocket(url, { origin }) as unknown as globalThis.WebSocket);
  let worker: Worker | undefined, store: AgentStore | undefined; const ids: string[] = [];
  const start = async () => { worker = new Worker({ profile, root, entry: resolve("dist/src/cli.js"), omp: { command: process.execPath, args: [fixture] }, codex: { command: "sideband-not-installed" }, claude: { command: "sideband-not-installed" } }); await worker.start(); };
  const list = () => web.request<ControlSnapshot>("control.list"), action = (id: string, action: string) => web.request("control.action", { agentId: id, action });
  try {
    await web.connect(); await start(); await until(async () => (await list()).machines[0]?.folders === true); const machineId = worker!.machine.id;
    const browsing = await web.request<{ entries: { name: string }[] }>("control.folders", { machineId, path: directory }); assert.ok(browsing.entries.some(entry => entry.name === "project & literal"));
    const canonical = await realpath(folder);
    for (const name of ["first"]) {
      const { id } = await web.request<{ id: string }>("control.launch", { machineId, name, harness: "omp", folder, prompt: "FIRST" }); ids.push(id);
      await until(async () => (await list()).agents.some(agent => agent.id === id && agent.state === "idle" && agent.canResume));
      await until(async () => (await web.request<OutputSnapshot>("control.watch", { agentId: id })).events.some(event => event.text.includes(`${canonical} FIRST`)));
      const output = await web.request<OutputSnapshot>("control.watch", { agentId: id }); assert.ok(!output.events.some(event => event.kind === "git"));
      assert.ok(output.events.some(event => event.text === `Starting on ${worker!.machine.name}`));
      assert.equal((await list()).agents.find(agent => agent.id === id)!.folder, await realpath(folder));
    }
    await writeFile(join(folder, "require-model"), "");
    const model = "openai-codex/gpt-daybreak-blue-latest";
    const onlineRepair = await web.request<{ id: string }>("control.launch", { machineId, name: "online-repair", harness: "omp", folder });
    ids.push(onlineRepair.id); await until(async () => (await list()).agents.find(agent => agent.id === onlineRepair.id)?.state === "failed");
    await action(onlineRepair.id, "resume"); await until(async () => (await list()).agents.find(agent => agent.id === onlineRepair.id)?.state === "idle");
    assert.equal((await list()).agents.find(agent => agent.id === onlineRepair.id)?.model, model);
    assert.ok((await web.request<OutputSnapshot>("control.watch", { agentId: onlineRepair.id })).events.some(event => event.text === `Resuming with OMP worker default model: ${model}`));
    const grouped = await web.request<GroupLaunchResult>("control.launch_group", { machineId, folder, agents: [{ name: "group-one", harness: "omp", model, prompt: "GROUP ONE" }, { name: "group-two", harness: "omp", model }, { name: "group-bad", harness: "omp" }] });
    assert.equal(grouped.failed.length, 1); assert.equal(grouped.launched.length, 2); ids.push(...grouped.launched.map(agent => agent.id));
    assert.match(grouped.failed[0]!.error, /Choose an explicit model.*worker account.*provider credentials/);
    const repaired = (await list()).agents.find(agent => agent.name === "group-bad")!; ids.push(repaired.id);
    await action(repaired.id, "resume"); await until(async () => (await list()).agents.find(agent => agent.id === repaired.id)?.state === "idle");
    assert.equal((await list()).agents.find(agent => agent.id === repaired.id)?.model, model);
    assert.ok((await web.request<OutputSnapshot>("control.watch", { agentId: repaired.id })).events.some(event => event.text === `Resuming with OMP worker default model: ${model}`));
    await rm(join(folder, "require-model"));
    try { await until(async () => { const snapshot = await list(); return grouped.launched.every(agent => snapshot.agents.some(value => value.id === agent.id && value.state === "idle" && value.canResume)); }); }
    catch (error) {
      const snapshot = await list(), states = snapshot.agents.filter(agent => grouped.launched.some(value => value.id === agent.id)).map(agent => ({ id: agent.id, state: agent.state, canResume: agent.canResume, error: agent.error }));
      throw new Error(`Grouped agents did not settle: ${JSON.stringify(states)}`, { cause: error });
    }
    const groupedAgents = (await list()).agents.filter(agent => grouped.launched.some(value => value.id === agent.id));
    assert.deepEqual(groupedAgents.map(agent => agent.folder), [canonical, canonical]);
    await action(grouped.launched[0]!.id, "stop"); await until(async () => (await list()).agents.find(agent => agent.id === grouped.launched[0]!.id)?.state === "stopped");
    assert.equal((await list()).agents.find(agent => agent.id === grouped.launched[1]!.id)?.state, "idle", "shared workspace does not couple agent lifecycle");
    await action(grouped.launched[0]!.id, "resume"); await until(async () => (await list()).agents.find(agent => agent.id === grouped.launched[0]!.id)?.state === "idle");
    assert.deepEqual(await readdir(folder), ["keep.txt"]); assert.equal((await stat(folder)).mode, mode);
    store = await AgentStore.open(root, profile);
    for (const id of ids) await action(id, "archive"); await until(async () => !(await Promise.all(ids.map(id => store!.live(id)))).some(Boolean));
    await worker!.close(); await start();
    await action(ids[0]!, "resume"); await until(async () => (await list()).agents.find(agent => agent.id === ids[0])?.state === "idle");
    await until(async () => (await web.request<OutputSnapshot>("control.watch", { agentId: ids[0] })).events.some(event => event.text.includes("RESTORED FIRST")));
    await action(ids[0]!, "archive"); await until(async () => !await store!.live(ids[0]!));
    const moved = `${folder}-retained`; await rename(folder, moved); await symlink(other, folder, process.platform === "win32" ? "junction" : "dir");
    await (worker as unknown as { syncInventory(): Promise<void> }).syncInventory();
    const missing = (await list()).agents.find(agent => agent.id === ids[0])!; assert.equal(missing.canResume, false); assert.match(missing.error!, /different location/);
    await assert.rejects(action(ids[0]!, "resume"), /different location/);
    assert.equal(await readFile(join(moved, "keep.txt"), "utf8"), "original"); assert.deepEqual(await readdir(other), []);
    await assert.rejects(web.request("control.launch", { machineId, name: "bad", harness: "omp", folder: join(moved, "keep.txt") }), /not a folder/);
  } finally {
    for (const id of ids) await action(id, "archive").catch(() => {});
    if (store) { await until(async () => !(await Promise.all(ids.map(id => store!.live(id)))).some(Boolean)).catch(() => {}); await store.close(); }
    await worker?.close(); web.disconnect(); await server.close(); assert.ok(directory.startsWith(join(tmpdir(), "sideband-existing-folder-"))); await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
