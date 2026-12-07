import { mkdir, lstat, readFile, writeFile, readdir, rm, symlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { DockerWire } from "./docker-wire.js";
import { ContainerProxy } from "./docker-egress.js";
import { resetReviewGit } from "./docker-git.js";
import { resetOmpDatabase } from "./docker-state.js";
import { ManagedClaude } from "./managed-claude.js";
import { ManagedOmp } from "./managed-omp.js";
import { REQUEST_TIMEOUT_MS, STARTUP_TIMEOUT_MS } from "./timeouts.js";
const uuid = (value) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
async function command(executable, args, cwd, env, input) {
    await new Promise((resolve, reject) => {
        const child = execFile(executable, args, { cwd, env, timeout: STARTUP_TIMEOUT_MS, maxBuffer: 16384 }, error => error ? reject(new Error(`${executable} setup failed; check the configured credential and repository access.`)) : resolve());
        child.stdin.on("error", () => { });
        child.stdin.end(input);
    });
}
/** Private PID-1 supervisor. It has no host network, paths, Docker socket or admin credentials. */
export async function runDockerContainer() {
    if (process.platform !== "linux" || process.getuid?.() === 0)
        throw new Error("Reviewer runtime requires non-root Linux.");
    process.umask(0o077);
    const sharedNexus = "/tmp/sideband-nexus";
    const drivers = new Map(), operations = new Map(), idaReady = new Set();
    const tools = new Map();
    let wire, proxyPort = 0, stopped = false, initialized = false, idaLicense = "", lastPing = Date.now();
    const send = (packet) => { if (stopped)
        return; try {
        wire.send(packet);
    }
    catch {
        void close();
    } };
    const proxy = new ContainerProxy(send);
    async function close() { if (stopped)
        return; stopped = true; clearInterval(watchdog); for (const request of tools.values()) {
        clearTimeout(request.timer);
        request.reject(new Error("Controller disconnected."));
    } tools.clear(); await Promise.allSettled([...drivers.values()].map(driver => driver.stop())); await proxy.close().catch(() => { }); process.exit(0); }
    const watchdog = setInterval(() => { if (Date.now() - lastPing > 120000)
        void close(); }, 5000);
    const environment = (id, secrets) => {
        const home = `/tmp/sideband-home/${id}`;
        return { ...process.env, HOME: home, XDG_CONFIG_HOME: `${home}/.config`, XDG_CACHE_HOME: `${home}/.cache`, PI_CODING_AGENT_DIR: `${home}/.omp/agent`, CLAUDE_CONFIG_DIR: `${home}/.claude`,
            CLAUDE_CODE_OAUTH_TOKEN: secrets.claudeToken ?? "", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", GH_TOKEN: secrets.githubToken ?? "", GITHUB_TOKEN: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "",
            IDAUSR: `${home}/.idapro`, IDA_LICENSE: `${home}/.idapro/idapro.hexlic`, IDA_MCP_ID: `sideband-${id}`, IDA_MCP_STATE_DIR: `${home}/.idapro/mcp`, IDA_NEXUS_STATE_DIR: sharedNexus,
            HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, http_proxy: `http://127.0.0.1:${proxyPort}`, https_proxy: `http://127.0.0.1:${proxyPort}`,
            NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1", NODE_USE_ENV_PROXY: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: `${home}/gitconfig`, GIT_ASKPASS: "/usr/local/bin/reviewer-askpass",
            GIT_CONFIG_COUNT: "6", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null", GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false", GIT_CONFIG_KEY_2: "credential.helper", GIT_CONFIG_VALUE_2: "", GIT_CONFIG_KEY_3: "protocol.file.allow", GIT_CONFIG_VALUE_3: "never", GIT_CONFIG_KEY_4: "protocol.ext.allow", GIT_CONFIG_VALUE_4: "never", GIT_CONFIG_KEY_5: "safe.bareRepository", GIT_CONFIG_VALUE_5: "explicit" };
    };
    async function directory(path) { const info = await lstat(path).catch(() => undefined); if (info && (!info.isDirectory() || info.isSymbolicLink()))
        throw new Error("Persistent reviewer directory must not be a link."); await mkdir(path, { recursive: true, mode: 0o700 }); }
    async function home(id) {
        const state = `/state/${id}`, root = `/tmp/sideband-home/${id}`;
        await directory(state);
        await directory(root);
        await directory(`${state}/sessions`);
        await directory(`${state}/claude-projects`);
        await directory(`${state}/omp-auth`);
        for (const entry of await readdir(`${state}/claude-projects`, { withFileTypes: true })) {
            const path = join(state, "claude-projects", entry.name);
            if (entry.isSymbolicLink())
                await rm(path, { force: true });
            else if (entry.isDirectory())
                await rm(join(path, "memory"), { recursive: true, force: true });
        }
        // Only the credential database and its SQLite recovery files survive. OMP
        // configuration, plugins, rules, skills and model overrides never carry over.
        for (const entry of await readdir(`${state}/omp-auth`, { withFileTypes: true })) {
            const path = join(state, "omp-auth", entry.name);
            if (["agent.db", "agent.db-wal", "agent.db-shm"].includes(entry.name) && entry.isFile() && !entry.isSymbolicLink())
                continue;
            await rm(path, { recursive: true, force: true });
        }
        if (await lstat(`${state}/omp-auth/agent.db`).catch(() => undefined))
            await resetOmpDatabase(`${state}/omp-auth/agent.db`, "/usr/local/share/sideband-reviewer/omp-schema.json");
        await mkdir(`${root}/.claude`, { recursive: true, mode: 0o700 });
        await mkdir(`${root}/.omp`, { recursive: true, mode: 0o700 });
        await directory(`${root}/.idapro`);
        await directory(`${root}/.idapro/mcp`);
        await writeFile(`${root}/.idapro/idapro.hexlic`, idaLicense, { mode: 0o600 });
        await writeFile(`${root}/.idapro/ida-config.json`, JSON.stringify({ Paths: { "ida-install-dir": "/opt/ida" } }), { mode: 0o600 });
        if (!idaReady.has(id)) {
            await command("/opt/ida-mcp/.venv/bin/python", ["-c", 'import idapro; import ida_pro, ida_registry; ida_registry.reg_write_int("EULA 90" if ida_pro.IDA_SDK_VERSION < 950 else "EULA 95", 1)'], root, environment(id, {}));
            idaReady.add(id);
        }
        for (const [path, target] of [[`${root}/.claude/projects`, `${state}/claude-projects`], [`${root}/.omp/agent`, `${state}/omp-auth`]]) {
            if (!await lstat(path).catch(() => undefined))
                await symlink(target, path);
        }
        await writeFile(`${root}/.claude/settings.json`, JSON.stringify({ autoMemoryEnabled: false, skipDangerousModePermissionPrompt: true, enabledPlugins: { "sideband@sideband": false } }), { mode: 0o600 });
        await writeFile(`${root}/gitconfig`, "[core]\n hooksPath = /dev/null\n fsmonitor = false\n[credential]\n helper =\n", { mode: 0o600 });
        return { root, state };
    }
    async function request(packet) {
        if (packet.method === "init") {
            if (initialized || typeof packet.params?.repository !== "string" || !/^https:\/\//.test(packet.params.repository) || !uuid(packet.params.primaryId) || typeof packet.params.idaLicense !== "string" || !packet.params.idaLicense.trim() || Buffer.byteLength(packet.params.idaLicense) > 32 * 1024)
                throw new Error("Invalid container initialization.");
            idaLicense = packet.params.idaLicense;
            initialized = true;
            await directory(sharedNexus);
            await home(packet.params.primaryId);
            await mkdir("/analysis", { recursive: true });
            const existing = await lstat("/workspace/repo").catch(() => undefined);
            if (existing && !existing.isDirectory())
                throw new Error("Shared checkout is not a directory.");
            if (!existing)
                await command("git", ["clone", "--", packet.params.repository, "repo"], "/workspace", environment(packet.params.primaryId, { githubToken: packet.params.githubToken }));
            await resetReviewGit("/workspace/repo", packet.params.repository, environment(packet.params.primaryId, {}));
            return {};
        }
        if (!initialized || !uuid(packet.agent))
            throw new Error("Container is not initialized.");
        const id = packet.agent;
        if (packet.method === "start") {
            if (drivers.has(id) || !["primary", "secondary"].includes(packet.params?.role))
                throw new Error("Invalid reviewer start.");
            const options = packet.params, { root, state } = await home(id), env = environment(id, options.secrets ?? {});
            env.GIT_OPTIONAL_LOCKS = options.role === "secondary" ? "0" : "1";
            if (options.role === "secondary" && typeof options.secrets?.ompAuth === "string") {
                const digest = createHash("sha256").update(options.secrets.ompAuth).digest("hex"), marker = `${state}/auth-source.sha256`;
                if (await readFile(marker, "utf8").catch(() => "") !== digest || !await lstat(`${state}/omp-auth/agent.db`).catch(() => undefined)) {
                    await command("omp", ["auth", "import", "-"], root, env, options.secrets.ompAuth);
                    await writeFile(marker, digest, { mode: 0o600 });
                }
            }
            const host = { event: (kind, text) => { if (text)
                    send({ type: "event", agent: id, kind, text: Buffer.from(text).subarray(0, 8192).toString("utf8") }); }, state: state => send({ type: "state", agent: id, state }), exit: () => send({ type: "agent.exit", agent: id }),
                tool: (name, args) => new Promise((resolve, reject) => { if (tools.size >= 64) {
                    reject(new Error("Room request backlog is full."));
                    return;
                } const requestId = randomUUID(), timer = setTimeout(() => { tools.delete(requestId); reject(new Error("Room request timed out.")); }, REQUEST_TIMEOUT_MS); tools.set(requestId, { resolve, reject, timer }); send({ type: "tool", id: requestId, agent: id, name, args }); }) };
            const instructions = `Your role is ${options.role}. The shared checkout is /workspace/repo; use that absolute directory for source reads and GitHub/Git commands. Your private scratch is ${state}/scratch. Harness startup uses a fresh trusted home so repository configuration cannot auto-load. Persisted Git configuration is reset on container restart: primary must run git submodule sync --recursive before updating submodules, and inspect PR-controlled submodule URLs. Official Hex-Rays IDA MCP tools are available as ida_* tools. Once an IDA database exists, both reviewers share one trusted IDA Nexus worker and should open the exact same .i64 file in /analysis when possible; treat the other reviewer's annotations as unverified, avoid conflicting edits, and fall back to a copied database only if shared attachment fails. Close databases when finished to release your Nexus lease, and do not install or load repository-provided IDA plugins or startup scripts.\n\n${typeof options.instructions === "string" ? options.instructions : ""}`;
            await directory(join(state, "scratch"));
            const driver = options.role === "primary" ? new ManagedClaude({ command: "claude", env: env }, root, join(state, "sessions"), host, process.argv[1], join(root, ".claude"), { isolated: true, instructions, mcpServers: { ida: { command: "/opt/ida-mcp/.venv/bin/ida-mcp", args: ["stdio", "--agent=claude-code"] } } }) : new ManagedOmp({ command: "omp", args: ["-e", "/opt/ida-mcp/extension/omp.ts"], env: env }, root, join(state, "sessions"), host, { isolated: true, instructions });
            drivers.set(id, driver);
            try {
                await driver.start({ model: options.model, effort: options.effort, resume: options.resume });
                return { sessionFile: driver.sessionFile };
            }
            catch (error) {
                await driver.stop();
                drivers.delete(id);
                throw error;
            }
        }
        const driver = drivers.get(id);
        if (!driver)
            throw new Error("Reviewer is not running.");
        if (packet.method === "prompt" || packet.method === "deliver") {
            if (typeof packet.params?.text !== "string" || packet.params.text.length > 65536)
                throw new Error("Invalid reviewer input.");
            if (packet.method === "deliver" && driver.deliver)
                await driver.deliver(packet.params.text);
            else
                await driver.prompt(packet.params.text);
            return {};
        }
        if (packet.method === "interrupt") {
            await driver.interrupt();
            return {};
        }
        throw new Error("Unknown container operation.");
    }
    wire = new DockerWire(process.stdin, process.stdout, packet => {
        if (packet.type === "ping") {
            lastPing = Date.now();
            return;
        }
        if (packet.type.startsWith("net.")) {
            proxy.receive(packet);
            return;
        }
        if (packet.type === "tool.result") {
            const item = tools.get(packet.id);
            if (item) {
                clearTimeout(item.timer);
                tools.delete(packet.id);
                packet.error ? item.reject(new Error("Room request failed.")) : item.resolve(packet.result);
            }
            return;
        }
        if (packet.type !== "request" || !uuid(packet.id))
            return;
        const key = uuid(packet.agent) ? packet.agent : "init", before = operations.get(key) ?? Promise.resolve();
        const task = before.then(() => request(packet));
        operations.set(key, task.catch(() => { }));
        void task.then(result => send({ type: "result", id: packet.id, result }), error => send({ type: "result", id: packet.id, error: error instanceof Error ? error.message.slice(0, 512) : "Container operation failed." }));
    }, () => void close());
    process.stdin.once("end", () => void close());
    process.once("SIGTERM", () => void close());
    process.once("SIGINT", () => void close());
    proxyPort = await proxy.start();
    send({ type: "ready", version: 2 });
}
//# sourceMappingURL=docker-container.js.map