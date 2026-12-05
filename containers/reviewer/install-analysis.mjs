import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const versions = JSON.parse(await readFile(new URL("versions.json", import.meta.url), "utf8"));
if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("Analysis runtime supports Linux amd64 and arm64.");
const temporary = await mkdtemp(join(tmpdir(), "sideband-analysis-build-"));
const root = "/opt/analysis";
async function download(name, url, expected) {
  if (!/^https:\/\//.test(url) || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing pinned download for ${name}.`);
  const file = join(temporary, name);
  execFileSync("curl", ["--fail", "--location", "--silent", "--show-error", "--retry", "3",
    "--connect-timeout", "60", "--max-time", "1200", "--proto", "=https", "--proto-redir", "=https", "--output", file, url], { stdio: "inherit" });
  const hash = createHash("sha256"); for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== expected) throw new Error(`Checksum mismatch for ${name}; refusing to unpack.`);
  return file;
}
function unzip(file, directory) {
  execFileSync("unzip", ["-q", file, "-d", directory], { stdio: "inherit" });
}
try {
  await mkdir(root, { recursive: true });
  const seed = await download("seed.zip", versions.ghidrasql.seedUrl, versions.ghidrasql.seedSha256);
  unzip(seed, temporary);
  const kit = join(temporary, "ghidrasql-seed-linux-x86_64");
  // Keep the upstream release, provenance, skills and license notices unchanged.
  await cp(kit, join(root, "ghidrasql"), { recursive: true });
  let executable = join(root, "ghidrasql/bin/ghidrasql");
  if (process.arch === "arm64") {
    const cli = await download("cli.zip", versions.ghidrasql.arm64Url, versions.ghidrasql.arm64Sha256);
    const directory = join(root, "ghidrasql-arm64"); unzip(cli, directory);
    // Keep the seed intact, but select the official arm64 executable for all launches.
    const { readdir } = await import("node:fs/promises");
    const paths = (await readdir(directory, { recursive: true })).filter(path => /(^|\/)ghidrasql$/.test(path));
    if (paths.length !== 1) throw new Error("Unexpected arm64 CLI archive layout.");
    executable = join(directory, paths[0]);
  }
  await chmod(executable, 0o755);
  await mkdir(join(root, "bin"));
  await symlink(executable, join(root, "bin/ghidrasql"));
  const ghidra = await download("ghidra.zip", versions.ghidra.url, versions.ghidra.sha256);
  unzip(ghidra, root);
  const jdkLock = versions.jdk[process.arch];
  const jdk = await download("jdk.tar.gz", jdkLock.url, jdkLock.sha256);
  execFileSync("tar", ["-xzf", jdk, "-C", root], { stdio: "inherit" });
  const extensions = join(root, versions.ghidra.directory, "Ghidra/Extensions");
  unzip(join(kit, `extensions/LibGhidraHost-ghidra-${versions.ghidra.version}.zip`), extensions);
  await symlink(versions.ghidra.directory, join(root, "ghidra"));
  await symlink(versions.jdk.directory, join(root, "jdk"));
  execFileSync(join(root, "jdk/bin/java"), ["-version"], { stdio: "inherit", timeout: 120000 });
  execFileSync(executable, ["--version"], { stdio: "inherit", timeout: 120000 });
} finally { await rm(temporary, { recursive: true, force: true }); }
