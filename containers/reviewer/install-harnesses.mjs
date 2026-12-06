import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const versions = JSON.parse(await readFile(new URL("versions.json", import.meta.url), "utf8"));
if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("Reviewer images support Linux amd64 and arm64.");
const directory = await mkdtemp(join(tmpdir(), "sideband-harness-build-"));
try {
  for (const [name, url] of [
    ["claude", `https://downloads.claude.ai/claude-code-releases/${versions.claude.version}/linux-${process.arch}/claude`],
    ["omp", `https://github.com/can1357/oh-my-pi/releases/download/v${versions.omp.version}/omp-linux-${process.arch}`],
  ]) {
    const expected = versions[name].sha256[process.arch];
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing checksum for ${name}/${process.arch}.`);
    const file = join(directory, name);
    execFileSync("curl", ["--fail", "--location", "--silent", "--show-error", "--retry", "3",
      "--connect-timeout", "60", "--max-time", "1200", "--proto", "=https", "--proto-redir", "=https", "--output", file, url], { stdio: "inherit" });
    const hash = createHash("sha256"); for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== expected) throw new Error(`Checksum mismatch for ${name}; refusing to install.`);
    const target = `/usr/local/bin/${name}`;
    await chmod(file, 0o755); await rename(file, target);
    const version = execFileSync(target, ["--version"], { encoding: "utf8", timeout: 120000 }).trim();
    if (!version.includes(versions[name].version)) throw new Error(`Unexpected ${name} version.`);
    console.log(version);
  }
} finally { await rm(directory, { recursive: true, force: true }); }
