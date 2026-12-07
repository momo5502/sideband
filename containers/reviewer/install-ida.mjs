import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const versions = JSON.parse(await readFile(new URL("versions.json", import.meta.url), "utf8"));
if (process.platform !== "linux" || process.arch !== "x64") throw new Error("IDA reviewer images require Linux amd64.");
const temporary = await mkdtemp(join(tmpdir(), "sideband-ida-build-"));
async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function download(name, url, expected) {
  if (!/^https:\/\//.test(url) || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing pinned download for ${name}.`);
  const file = join(temporary, name);
  execFileSync("curl", ["--fail", "--location", "--silent", "--show-error", "--retry", "3",
    "--connect-timeout", "60", "--max-time", "1200", "--proto", "=https", "--proto-redir", "=https", "--output", file, url], { stdio: "inherit" });
  if (await sha256(file) !== expected) throw new Error(`Checksum mismatch for ${name}; refusing to install.`);
  return file;
}
try {
  const installerSource = "/run/ida-installer";
  if (await sha256(installerSource) !== versions.ida.installerSha256) throw new Error("The configured IDA installer does not match the pinned IDA 9.5 checksum.");
  const installer = join(temporary, "ida.run");
  await copyFile(installerSource, installer); await chmod(installer, 0o700);
  execFileSync(installer, ["--mode", "unattended", "--unattendedmodeui", "none", "--prefix", "/opt/ida", "--activate_idalib", "1"], { stdio: "inherit", timeout: 20 * 60 * 1000 });

  const uv = await download("uv.tar.gz", versions.uv.url, versions.uv.sha256);
  execFileSync("tar", ["-xzf", uv, "-C", temporary], { stdio: "inherit" });
  await copyFile(join(temporary, `uv-${process.arch === "x64" ? "x86_64" : process.arch}-unknown-linux-gnu`, "uv"), "/usr/local/bin/uv-real");
  await chmod("/usr/local/bin/uv-real", 0o755);

  const source = await download("ida-mcp.tar.gz", versions.idaMcp.sourceUrl, versions.idaMcp.sourceSha256);
  await mkdir("/opt/ida-mcp", { recursive: true });
  execFileSync("tar", ["-xzf", source, "--strip-components=1", "-C", "/opt/ida-mcp"], { stdio: "inherit" });
  execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts"], { cwd: "/opt/ida-mcp", stdio: "inherit", timeout: 10 * 60 * 1000 });
  execFileSync("/usr/local/bin/uv-real", ["sync", "--frozen", "--no-dev"], { cwd: "/opt/ida-mcp", stdio: "inherit", timeout: 10 * 60 * 1000 });
  execFileSync("/opt/ida-mcp/.venv/bin/ida-mcp", ["--help"], { stdio: "inherit", timeout: 120000 });
  await copyFile("/usr/local/share/sideband-reviewer/reviewer-uv", "/usr/local/bin/uv");
  await chmod("/usr/local/bin/uv", 0o755);
  execFileSync("/usr/local/bin/uv", ["run", "--no-dev", "ida-mcp", "--help"], { cwd: "/opt/ida-mcp", stdio: "inherit", timeout: 120000 });
} finally { await rm(temporary, { recursive: true, force: true }); }
