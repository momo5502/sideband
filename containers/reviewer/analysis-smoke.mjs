import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, readlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const directory = "/workspace/analysis-smoke";
const token = "offline-smoke-not-a-real-credential";
const headers = { Authorization: `Bearer ${token}` };
const http = "http://127.0.0.1:8081";
const mcp = "http://127.0.0.1:8082";

async function request(path, options = {}) {
  return fetch(http + path, { ...options, headers: { ...headers, ...options.headers }, signal: AbortSignal.timeout(120000) });
}
function rows(envelope) {
  assert.equal(envelope.success, true, JSON.stringify(envelope));
  assert.equal(envelope.results.length, 1);
  const result = envelope.results[0];
  assert.equal(result.success, true, JSON.stringify(result));
  return result.rows;
}
async function query(sql) {
  const response = await request("/query", { method: "POST", body: sql });
  assert.equal(response.status, 200);
  return response.json();
}
async function start(args) {
  let log = "", exit;
  const child = spawn("ghidrasql", ["--project", `${directory}/projects`, "--project-name", "smoke",
    "--http", "--port", "8081", "--mcp", "8082", "--bind", "127.0.0.1", "--auth", token, "--max-runtime", "0", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GHIDRA_HEADLESS_MAXMEM: "1G", JAVA_TOOL_OPTIONS: "-XX:ActiveProcessorCount=2" },
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject); child.once("close", code => { exit = code; resolve(code); });
  });
  // Observe spawn errors immediately, including while readiness is polling.
  void closed.catch(() => {});
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-64000); });
  async function stop() {
    const kill = setTimeout(() => child.kill("SIGKILL"), 120000);
    try {
      try { await request("/shutdown", { method: "POST", body: "" }); } catch { /* use bounded termination above */ }
      assert.equal(await closed, 0, `GhidraSQL must shut down cleanly: ${log}`);
    } finally { clearTimeout(kill); }
  }
  try {
    const deadline = Date.now() + 10 * 60 * 1000;
    while (true) {
      if (exit !== undefined || child.pid === undefined) throw new Error(`GhidraSQL exited before readiness: ${log}`);
      try {
        const response = await fetch(http + "/health/deep", { headers, signal: AbortSignal.timeout(1000) });
        if (response.ok) break;
      } catch { /* wait for analysis and the actual ready signal */ }
      if (Date.now() >= deadline) throw new Error(`GhidraSQL readiness timed out: ${log}`);
      await delay(500);
    }
    return { stop, log: () => log };
  } catch (error) { await stop().catch(() => {}); throw error; }
}

// Exercise the upstream SSE transport, not a local mock or a new MCP adapter.
async function mcpQuery(sql) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("MCP smoke timed out")), 120000);
  const pending = new Map();
  let reader, pump;
  try {
    const response = await fetch(mcp + "/sse", { headers, signal: controller.signal });
    assert.equal(response.status, 200);
    reader = response.body.getReader();
    let endpoint;
    const connected = new Promise(resolve => { endpoint = resolve; });
    pump = (async () => {
      const decoder = new TextDecoder(); let buffer = "";
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const event = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const type = event.split("\n").find(line => line.startsWith("event:"))?.slice(6).trim();
          const data = event.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (type === "endpoint") endpoint(data);
          else if (data) {
            const packet = JSON.parse(data); const resolve = pending.get(packet.id);
            if (resolve) { pending.delete(packet.id); resolve(packet); }
          }
        }
      }
    })();
    const disconnected = error => {
      for (const resolve of pending.values()) resolve({ error: String(error) });
      controller.abort(error);
    };
    void pump.then(() => disconnected(new Error("MCP stream ended")), disconnected);
    const address = new URL(await Promise.race([connected, pump.then(() => { throw new Error("MCP stream ended before endpoint"); })]), mcp);
    assert.equal(address.origin, mcp, "MCP must not redirect requests outside loopback");
    let id = 0;
    async function rpc(method, params, notification = false) {
      const packet = { jsonrpc: "2.0", method, params, ...(notification ? {} : { id: ++id }) };
      const received = notification ? undefined : new Promise(resolve => pending.set(id, resolve));
      const posted = await fetch(address, { method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(packet), signal: controller.signal });
      assert.ok(posted.ok, `MCP POST returned ${posted.status}`);
      await posted.body?.cancel();
      if (notification) return;
      const response = await received;
      assert.equal(response.error, undefined, JSON.stringify(response));
      return response.result;
    }
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "sideband-image-smoke", version: "1" } });
    await rpc("notifications/initialized", {}, true);
    const tools = await rpc("tools/list", {});
    assert.ok(tools.tools.some(tool => tool.name === "ghidrasql_query"));
    const result = await rpc("tools/call", { name: "ghidrasql_query", arguments: { query: sql } });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content.filter(part => part.type === "text").map(part => part.text).join("\n"));
  } finally {
    clearTimeout(timer); controller.abort(); await reader?.cancel().catch(() => {}); await pump?.catch(() => {});
  }
}

export async function analysisSmoke() {
  const versions = JSON.parse(await readFile(new URL("versions.json", import.meta.url), "utf8"));
  await mkdir(directory, { recursive: true });
  for (const name of ["fixture.exe", "fixture.pdb"]) await copyFile(`/usr/local/share/sideband-reviewer/fixtures/${name}`, `${directory}/${name}`);
  let server = await start(["--binary", `${directory}/fixture.exe`, "--shutdown", "save"]);
  try {
    const javaArgs = await Promise.all((await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(async pid => {
      try {
        if (!(await readlink(`/proc/${pid}/exe`)).endsWith("/bin/java")) return [];
        return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
      } catch { return []; } // a short-lived process may have exited
    }));
    assert.ok(javaArgs.some(args => args.includes("ghidra.app.util.headless.AnalyzeHeadless") && args.some(arg => /^-Xmx1[gG]$/.test(arg))),
      "Ghidra's actual JVM must honor GHIDRA_HEADLESS_MAXMEM=1G");
    assert.equal((await fetch(http + "/health/deep")).status, 401, "SQL server must require its token");
    const unauthorized = await fetch(mcp + "/sse", { signal: AbortSignal.timeout(5000) });
    await unauthorized.body?.cancel(); assert.equal(unauthorized.status, 401, "MCP must require its token");
    const functions = rows(await query("SELECT name,addr FROM funcs WHERE name = 'review_add';"));
    assert.equal(functions.length, 1, "matching Windows PDB must supply review_add");
    const address = functions[0][1];
    const code = rows(await query(`SELECT text FROM pseudocode WHERE func_addr = ${address} AND completed = 1 AND is_fallback = 0;`));
    assert.equal(code.length, 1); assert.match(code[0][0], /review_add/);
    const layout = rows(await query("SELECT member_name,offset FROM type_members WHERE parent_type_id = (SELECT type_id FROM types WHERE name = 'ReviewRecord' AND kind = 'struct') ORDER BY offset;"));
    assert.deepEqual(layout.map(([name, offset]) => [name, Number(offset)]), [["tag", 0], ["value", 8], ["flags", 16]], "PDB struct layout must match the source fixture");
    const callers = rows(await query(`SELECT COUNT(*) FROM callers WHERE func_addr = ${address};`));
    assert.ok(Number(callers[0][0]) > 0, "caller xrefs must be available");
    const fromMcp = rows(await mcpQuery("SELECT name FROM funcs WHERE name = 'review_add';"));
    assert.deepEqual(fromMcp, [["review_add"]]);
  } catch (error) { console.error(server.log()); throw error; }
  finally { await server.stop(); }
  server = await start(["--program", "/fixture.exe", "--no-analyze", "--readonly"]);
  try {
    assert.deepEqual(rows(await query("SELECT name FROM funcs WHERE name = 'review_add';")), [["review_add"]], "analysis must survive restart without re-import");
    await query("UPDATE funcs SET name = 'tampered' WHERE name = 'review_add';");
    const observed = rows(await query("SELECT name FROM funcs WHERE name IN ('review_add','tampered');"));
    assert.ok(observed.length === 1 && ["review_add", "tampered"].includes(observed[0][0]));
    assert.deepEqual(rows(await mcpQuery("SELECT name FROM funcs WHERE name IN ('review_add','tampered');")), observed,
      "both reviewers must see the same live analysis");
    if (observed[0][0] === "tampered") console.log("GhidraSQL limitation: --readonly permits live annotations visible to other clients; changes must be discarded on shutdown");
  } catch (error) { console.error(server.log()); throw error; }
  finally { await server.stop(); }
  server = await start(["--program", "/fixture.exe", "--no-analyze", "--readonly"]);
  try {
    assert.deepEqual(rows(await query("SELECT name FROM funcs WHERE name IN ('review_add','tampered');")), [["review_add"]],
      "--readonly must discard annotations instead of poisoning the saved analysis");
  } catch (error) { console.error(server.log()); throw error; }
  finally { await server.stop(); }
  console.log(`Ghidra ${versions.ghidra.version}/GhidraSQL ${versions.ghidrasql.version}: offline Windows/PDB analysis, decompiler, types, xrefs, SQL/MCP auth, project reuse and discarded annotations passed`);
}
