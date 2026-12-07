import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";

const versions=JSON.parse(await readFile(new URL("versions.json",import.meta.url),"utf8"));
await access("/opt/ida/idat");
await access("/opt/ida-mcp/extension/omp.ts");
const help=execFileSync("/opt/ida-mcp/.venv/bin/ida-mcp",["--help"],{encoding:"utf8",timeout:120000});
assert.match(help,/stdio/);
for(const path of ["/usr/local/bin/uv","/usr/local/bin/uv-real"]){
  const info=await stat(path);assert.equal(info.uid,0);assert.equal(info.gid,0);assert.equal(info.mode&0o022,0);
}
const version=execFileSync("uv",["--version"],{encoding:"utf8",timeout:120000});
assert.ok(version.includes(versions.uv.version));
const wrapped=execFileSync("uv",["run","--no-dev","ida-mcp","--help"],{cwd:"/opt/ida-mcp",env:{...process.env,HOME:"/tmp/sideband-ida-mcp-empty-home",XDG_CONFIG_HOME:"/tmp/sideband-ida-mcp-empty-home/config",XDG_CACHE_HOME:"/tmp/sideband-ida-mcp-empty-home/cache",UV_OFFLINE:"1"},encoding:"utf8",timeout:120000});
assert.match(wrapped,/stdio/);
execFileSync("/opt/ida-mcp/.venv/bin/python",["-c","import ida_mcp, ida_nexus"],{stdio:"inherit",timeout:120000});
console.log(`IDA ${versions.ida.version} and IDA MCP ${versions.idaMcp.version}: installed and importable; licensed database smoke runs at reviewer startup.`);
