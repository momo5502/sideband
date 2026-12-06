import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";

const versions=JSON.parse(await readFile(new URL("versions.json",import.meta.url),"utf8"));
await access("/opt/ida/idat");
await access("/opt/ida-mcp/extension/omp.ts");
const help=execFileSync("/opt/ida-mcp/.venv/bin/ida-mcp",["--help"],{encoding:"utf8",timeout:120000});
assert.match(help,/stdio/);
const version=execFileSync("uv",["--version"],{encoding:"utf8",timeout:120000});
assert.ok(version.includes(versions.uv.version));
execFileSync("/opt/ida-mcp/.venv/bin/python",["-c","import ida_mcp, ida_nexus"],{stdio:"inherit",timeout:120000});
console.log(`IDA ${versions.ida.version} and IDA MCP ${versions.idaMcp.version}: installed and importable; licensed database smoke runs at reviewer startup.`);
