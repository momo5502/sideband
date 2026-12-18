import { REQUEST_TIMEOUT_MS, COMMAND_TIMEOUT_MS, INSTALL_TIMEOUT_MS } from "./timeouts.js";
import { randomUUID } from "node:crypto";
import { realpathSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { request } from "node:https";
import spawn from "cross-spawn";
import { stateDirectory } from "./room-profiles.js";
import { roomProxyAgent, roomProxyUrl } from "./room-proxy.js";
import { terminateTree } from "./process-tree.js";
import { validCommit } from "./update-types.js";
export const UPDATE_REPOSITORY = "https://github.com/momo5502/sideband.git";
export const runtimeDirectory = (directory = stateDirectory) => join(resolve(directory), "rt");
export const runtimePrefix = (directory, commit) => { if (!validCommit(commit))
    throw new Error("Invalid update commit."); return join(runtimeDirectory(directory), commit.slice(0, 16)); };
export const runtimeEntry = (directory, commit) => join(runtimePrefix(directory, commit), "node_modules", "sideband", "dist", "src", "cli.js");
export async function privateJson(path, value) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`, file = await open(temporary, "wx", 0o600);
    try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
        await file.close();
        await rename(temporary, path);
    }
    finally {
        await file.close().catch(() => { });
        await unlink(temporary).catch(() => { });
    }
}
export async function activeRuntime(directory = stateDirectory, role) {
    try {
        const value = JSON.parse(await readFile(join(runtimeDirectory(directory), role ? `${role}-active.json` : "active.json"), "utf8"));
        return validCommit(value.commit) && (value.previous === null || validCommit(value.previous)) && (value.rollback === undefined || value.rollback === null || validCommit(value.rollback)) ? value : undefined;
    }
    catch {
        return undefined;
    }
}
const runtimeName = /^[a-f0-9]{16}$/;
const trashName = /^\.trash-[a-f0-9]{16}-[a-f0-9-]{36}$/;
const leaseDirectory = ".sideband-runtime-leases";
const processAlive = (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code !== "ESRCH";
    }
};
export async function recoverStaleInstallLock(path) {
    let owner = 0;
    try {
        owner = Number(await readFile(path, "utf8"));
    }
    catch { /* A racing writer or removed lock is not stale yet. */ }
    if (Number.isSafeInteger(owner) && owner > 0) {
        if (processAlive(owner))
            return false;
        try {
            await unlink(path);
            return true;
        }
        catch {
            return false;
        }
    }
    const info = await stat(path).catch(() => undefined);
    if (!info || !Number.isFinite(info.mtimeMs) || Date.now() - info.mtimeMs <= 30000)
        return false;
    try {
        await unlink(path);
        return true;
    }
    catch {
        return false;
    }
}
function runtimeGeneration(entry, directory) {
    try {
        const root = realpathSync(runtimeDirectory(directory)), path = relative(root, realpathSync(entry));
        if (!path || path.startsWith(`..${sep}`))
            return;
        const generation = path.split(sep)[0];
        return runtimeName.test(generation) ? generation : undefined;
    }
    catch {
        return;
    }
}
const commandGeneration = /(?<![a-f0-9])([a-f0-9]{16})(?![a-f0-9])/gi;
function matchRuntimeGenerations(value, found) {
    commandGeneration.lastIndex = 0;
    for (let match; (match = commandGeneration.exec(value));)
        found.add(match[1].toLowerCase());
}
async function runningRuntimeGenerations(_directory) {
    if (process.platform === "win32") {
        // Elevated/other-user command lines may be null; Sideband's private state and processes share one user.
        const script = `$pattern='(?i)(?<![0-9a-f])([0-9a-f]{16})(?![0-9a-f])';$seen=@{};Get-CimInstance Win32_Process -ErrorAction Stop|ForEach-Object{$line=$_.CommandLine;if($line){foreach($match in [regex]::Matches($line,$pattern)){$seen[$match.Groups[1].Value.ToLowerInvariant()]=$true}}};$seen.Keys`;
        try {
            const output = await runUpdateCommand("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: REQUEST_TIMEOUT_MS });
            const generations = output.split(/\s+/).filter(Boolean);
            return generations.some(value => !runtimeName.test(value)) ? undefined : new Set(generations);
        }
        catch {
            return;
        }
    }
    const found = new Set();
    if (process.platform === "linux") {
        let processes;
        try {
            processes = await readdir("/proc", { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const process of processes) {
            if (!process.isDirectory() || !/^[1-9]\d*$/.test(process.name))
                continue;
            try {
                matchRuntimeGenerations(await readFile(`/proc/${process.name}/cmdline`, "utf8"), found);
            }
            catch (error) {
                if (!["ENOENT", "ESRCH"].includes(error.code ?? ""))
                    return;
            }
        }
        return found;
    }
    if (process.platform !== "darwin")
        return;
    let resolved;
    const promise = new Promise(resolvePromise => { resolved = resolvePromise; });
    const child = spawn("ps", ["-axww", "-o", "command="], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let tail = "", settled = false, timer;
    const finish = (value) => { if (settled)
        return; settled = true; clearTimeout(timer); child.stdout?.destroy(); resolved(value); };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", value => { const text = tail + value; matchRuntimeGenerations(text, found); tail = text.slice(-8192); });
    child.once("error", () => finish(undefined));
    child.once("close", code => finish(code === 0 ? found : undefined));
    timer = setTimeout(() => { child.kill(); finish(undefined); }, REQUEST_TIMEOUT_MS);
    return promise;
}
/** Mark an immutable update runtime as live until this process exits; the parent lease also protects harness children that load its assets. */
export async function runtimeLease(entry, directory = stateDirectory) {
    const generation = runtimeGeneration(entry, directory);
    if (!generation)
        return async () => { };
    const leases = join(runtimeDirectory(directory), generation, leaseDirectory);
    await mkdir(leases, { recursive: true, mode: 0o700 });
    const path = join(leases, `${process.pid}-${randomUUID()}.lease`), file = await open(path, "wx", 0o600);
    await file.close();
    const cleanup = () => { try {
        unlinkSync(path);
    }
    catch { /* Already released. */ } };
    process.once("exit", cleanup);
    return async () => {
        process.off("exit", cleanup);
        await unlink(path).catch(() => { });
    };
}
async function leased(prefix) {
    const leases = join(prefix, leaseDirectory);
    let entries;
    try {
        if (!(await stat(leases)).isDirectory())
            return;
        entries = await readdir(leases, { withFileTypes: true });
    }
    catch (error) {
        if (error.code === "ENOENT")
            return;
        return true;
    }
    let live = false;
    for (const entry of entries) {
        if (!entry.isFile()) {
            live = true;
            continue;
        }
        const path = join(leases, entry.name), match = /^([1-9]\d*)-[a-f0-9-]{36}\.lease$/.exec(entry.name);
        if (!match) {
            live = true;
            continue;
        }
        if (processAlive(Number(match[1])))
            live = true;
        else
            await unlink(path).catch(() => { });
    }
    return live;
}
/** Remove lease-capable runtime generations that no active role, rollback or process still uses. */
export async function collectRuntimeGenerations(directory = stateDirectory, scan = runningRuntimeGenerations) {
    const root = runtimeDirectory(directory);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const lockPath = join(root, "install.lock");
    let lock, attempt = 0;
    while (!lock) {
        try {
            lock = await open(lockPath, "wx", 0o600);
            await lock.writeFile(String(process.pid));
        }
        catch (error) {
            if (lock) {
                await lock.close().catch(() => { });
                await unlink(lockPath).catch(() => { });
                throw error;
            }
            if (error.code !== "EEXIST")
                throw error;
            if (attempt++ === 0 && await recoverStaleInstallLock(lockPath))
                continue;
            return [];
        }
    }
    try {
        const protectedGenerations = new Set();
        for (const active of await Promise.all([activeRuntime(directory), activeRuntime(directory, "server"), activeRuntime(directory, "worker")])) {
            if (active)
                for (const commit of [active.commit, active.previous, active.rollback])
                    if (commit)
                        protectedGenerations.add(commit.slice(0, 16));
        }
        const removed = [], entries = await readdir(root, { withFileTypes: true });
        for (const entry of entries)
            if (entry.isDirectory() && trashName.test(entry.name))
                await rm(join(root, entry.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => { });
        let running, scanned = false;
        for (const entry of entries) {
            if (!entry.isDirectory() || !runtimeName.test(entry.name) || protectedGenerations.has(entry.name))
                continue;
            const prefix = join(root, entry.name), inUse = await leased(prefix);
            if (inUse === true)
                continue;
            if (!scanned) {
                running = await scan(directory);
                scanned = true;
            }
            if (!running || running.has(entry.name))
                continue;
            const trash = join(root, `.trash-${entry.name}-${randomUUID()}`);
            try {
                await rename(prefix, trash);
            }
            catch {
                continue;
            }
            removed.push(entry.name);
            await rm(trash, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => { });
        }
        return removed;
    }
    finally {
        await lock.close().catch(() => { });
        await unlink(lockPath).catch(() => { });
    }
}
export function buildInfo(entry) {
    let root = dirname(realpathSync(entry));
    for (let i = 0; i < 8; i++, root = dirname(root)) {
        try {
            const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
            if (pkg.name !== "sideband" || typeof pkg.version !== "string")
                continue;
            let commit;
            try {
                const marker = JSON.parse(readFileSync(join(root, ".sideband-install.json"), "utf8"));
                if (validCommit(marker.commit) && marker.source === UPDATE_REPOSITORY)
                    commit = marker.commit;
            }
            catch { /* Bootstrap installation. */ }
            return { version: pkg.version, ...(commit ? { commit } : {}) };
        }
        catch { /* Continue to the package root. */ }
    }
    throw new Error("Cannot locate the Sideband package version.");
}
export function redactUpdateOutput(value) {
    return value.replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, "$1[redacted]@").replace(/(?:gh[pousr]_[A-Za-z0-9_]+|npm_[A-Za-z0-9_]+)/g, "[redacted]").slice(-4000);
}
export const runUpdateCommand = (command, args, options = {}) => new Promise((resolvePromise, reject) => {
    if (options.signal?.aborted) {
        reject(new Error("Update cancelled."));
        return;
    }
    const child = spawn(command, args, { cwd: options.cwd, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -oBatchMode=yes", npm_config_yes: "true" } });
    let stdout = "", stderr = "", settled = false, exited = false;
    let drain;
    const cancelled = () => fail(new Error("Update cancelled."));
    const clean = () => { clearTimeout(timer); if (drain)
        clearTimeout(drain); options.signal?.removeEventListener("abort", cancelled); };
    const detach = () => { child.stdout?.destroy(); child.stderr?.destroy(); };
    const fail = (error) => { if (settled)
        return; settled = true; clean(); if (!exited && child.exitCode === null && child.signalCode === null) {
        if (options.killTree === false)
            child.kill("SIGKILL");
        else
            terminateTree(child);
    } detach(); reject(error); };
    const started = Date.now(), timeout = options.timeout ?? COMMAND_TIMEOUT_MS;
    const timer = setTimeout(() => fail(new Error(`${command} timed out after ${Math.round((Date.now() - started) / 1000)}s (limit ${timeout / 1000}s).`)), timeout);
    options.signal?.addEventListener("abort", cancelled, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", value => { if (settled)
        return; stdout += value; if (stdout.length > 4 * 1024 * 1024)
        fail(new Error(`${command} produced too much output.`)); });
    child.stderr.on("data", value => { if (!settled)
        stderr = (stderr + value).slice(-16000); });
    const finish = (code) => {
        if (settled)
            return;
        settled = true;
        clean();
        detach();
        code === 0 ? resolvePromise(stdout) : reject(new Error(`${command} exited (${code}): ${redactUpdateOutput(stderr || stdout)}`));
    };
    child.once("error", fail);
    child.once("close", finish);
    child.once("exit", code => {
        exited = true;
        if (settled)
            return;
        clearTimeout(timer);
        // A background daemon may inherit these pipes. Bound the final output drain rather
        // than timing out a CLI that already exited, or killing its surviving descendants.
        drain = setTimeout(() => finish(code), 1000);
    });
});
async function latestManifest(commit) {
    const url = `https://raw.githubusercontent.com/momo5502/sideband/${commit}/package.json`, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const proxy = roomProxyUrl(url), agent = proxy ? roomProxyAgent(proxy, signal) : false;
    return new Promise((resolvePromise, reject) => {
        const req = request(url, { agent, signal, headers: { "User-Agent": "Sideband updater" } }, res => {
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`Update manifest returned HTTP ${res.statusCode}.`));
                return;
            }
            let body = "";
            res.setEncoding("utf8");
            res.on("data", chunk => { body += chunk; if (body.length > 128 * 1024)
                req.destroy(new Error("Update manifest is too large.")); });
            res.once("end", () => { try {
                const pkg = JSON.parse(body);
                if (pkg.name !== "sideband" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version))
                    throw new Error();
                resolvePromise({ version: pkg.version });
            }
            catch {
                reject(new Error("Invalid Sideband update manifest."));
            } });
        });
        req.once("error", reject);
        req.once("close", () => { if (agent)
            agent.destroy(); });
        req.end();
    });
}
export async function latestBuild(run = runUpdateCommand) {
    const output = await run("git", ["ls-remote", UPDATE_REPOSITORY, "refs/heads/main"], { timeout: REQUEST_TIMEOUT_MS });
    const commit = /^([a-f0-9]{40})\s+refs\/heads\/main\s*$/m.exec(output)?.[1];
    if (!validCommit(commit))
        throw new Error("Cannot resolve Sideband's main branch.");
    return { commit, ...(await latestManifest(commit)) };
}
export async function installRuntime(commit, directory = stateDirectory, run = runUpdateCommand) {
    if (!validCommit(commit))
        throw new Error("Invalid update commit.");
    const prefix = runtimePrefix(directory, commit), entry = runtimeEntry(directory, commit), root = join(prefix, "node_modules", "sideband");
    let installed = false;
    try {
        installed = buildInfo(entry).commit === commit;
    }
    catch { /* Retry an incomplete installation. */ }
    if (!installed) {
        await mkdir(prefix, { recursive: true, mode: 0o700 });
        await run("npm", ["install", "--prefix", prefix, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", `git+${UPDATE_REPOSITORY}#${commit}`], { timeout: INSTALL_TIMEOUT_MS });
        const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
        if (pkg.name !== "sideband" || typeof pkg.version !== "string" || !existsSync(entry))
            throw new Error("Installed update is missing Sideband's CLI.");
        await privateJson(join(root, ".sideband-install.json"), { commit, source: UPDATE_REPOSITORY });
    }
    const version = await run(process.execPath, [entry, "--runtime-version"], { timeout: REQUEST_TIMEOUT_MS });
    if (!version.includes(commit))
        throw new Error("The new Sideband runtime failed its version check. The current process is unchanged.");
    return { entry, build: buildInfo(entry) };
}
//# sourceMappingURL=update-runtime.js.map