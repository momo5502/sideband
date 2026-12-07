import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DockerWire } from "./docker-wire.js";
import { DockerEgress } from "./docker-egress.js";
import { managedTools } from "./managed-omp.js";
import { reviewLicense, reviewRepository, reviewSecrets } from "./docker-profiles.js";
import { dockerMemory } from "./docker-memory.js";
import { REQUEST_TIMEOUT_MS, STARTUP_TIMEOUT_MS } from "./timeouts.js";
export const REVIEW_ANALYSIS = "ida-9.5-nexus-2";
export const reviewContainer = (pairId) => `sideband-review-${pairId}`;
export const reviewVolumes = (pairId) => ["work", "state", "analysis"].map(kind => `${reviewContainer(pairId)}-${kind}`);
export function dockerCommand(args, signal) { return new Promise((resolve, reject) => execFile("docker", args, { windowsHide: true, timeout: REQUEST_TIMEOUT_MS, maxBuffer: 1024 * 1024, signal }, (error, stdout, stderr) => error ? reject(new Error(`Docker ${args[0]} failed: ${String(stderr).slice(0, 512) || "check that the Linux engine is running."}`)) : resolve(stdout))); }
async function reviewImageInfo(image, signal, command) {
    const [info] = JSON.parse(await command(["image", "inspect", image], signal));
    if (info?.Os !== "linux" || info?.Config?.Labels?.["io.sideband.reviewer.protocol"] !== "2" || !/^sha256:[a-f0-9]{64}$/.test(info?.Id))
        throw new Error("Build the current Sideband reviewer image before launching Docker reviews.");
    return { id: info.Id, analysis: info.Config.Labels["io.sideband.reviewer.analysis"] };
}
export async function inspectReviewImage(image, signal, command = dockerCommand, expectedAnalysis) {
    const info = await reviewImageInfo(image, signal, command);
    if (expectedAnalysis && info.analysis !== expectedAnalysis)
        throw new Error("Build the current Sideband reviewer image before launching Docker reviews.");
    return info.id;
}
export async function reviewStorageExists(pairId) { try {
    await dockerCommand(["volume", "inspect", ...reviewVolumes(pairId)]);
    return true;
}
catch {
    return false;
} }
export function boundedRoomToolResult(name, result) {
    const limit = 192 * 1024, size = (value) => Buffer.byteLength(JSON.stringify(value) ?? "null");
    if (size(result) <= limit)
        return result;
    if (name !== "sideband_room_history" || !Array.isArray(result))
        throw new Error("Room response exceeded its transport limit.");
    const messages = result.slice();
    while (messages.length && size({ messages, omitted: result.length - messages.length }) > limit)
        messages.shift();
    return { messages, omitted: result.length - messages.length };
}
/** Host-only controller. Docker transports every byte; the reviewer gets no host socket or network. */
export class DockerReviewSession {
    pairId;
    machineId;
    profile;
    repository;
    primaryId;
    instructions;
    rememberImage;
    backend;
    generation = 0;
    child;
    wire;
    egress;
    pending = new Map();
    ready;
    ping;
    drivers = new Map();
    tools = 0;
    closing = false;
    starting;
    stopping;
    imageId;
    legacyImageId;
    migratingLegacyImage = false;
    storageCreated;
    constructor(pairId, machineId, profile, repository, primaryId, instructions, rememberImage, imageId, backend = { command: dockerCommand, attach: (name) => spawn("docker", ["start", "--attach", "--interactive", name], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }) }) {
        this.pairId = pairId;
        this.machineId = machineId;
        this.profile = profile;
        this.repository = repository;
        this.primaryId = primaryId;
        this.instructions = instructions;
        this.rememberImage = rememberImage;
        this.backend = backend;
        this.imageId = imageId;
        this.storageCreated = !!imageId;
        reviewRepository(repository, profile);
    }
    harness(id, role, host) { const driver = new DockerHarness(this, id, role, host); this.drivers.set(id, driver); return driver; }
    send(packet) { this.wire?.send(packet); }
    async ensure() {
        const memory = await dockerMemory(this.backend.command), requested = this.profile.memoryMiB;
        if (requested > memory.limitMiB)
            throw new Error(`This profile requests ${requested} MiB, but Docker has ${memory.totalMiB} MiB total and a ${memory.limitMiB} MiB safe reviewer ceiling. Lower the profile memory or increase Docker Desktop memory.`);
        if (this.imageId) {
            let pinned;
            try {
                pinned = await reviewImageInfo(this.imageId, undefined, this.backend.command);
            }
            catch (error) {
                if (!/No such (?:image|object)/i.test(error instanceof Error ? error.message : String(error)))
                    throw error;
            }
            if (!pinned || pinned.analysis !== REVIEW_ANALYSIS) {
                this.legacyImageId = this.imageId;
                this.imageId = await inspectReviewImage(this.profile.image, undefined, this.backend.command, REVIEW_ANALYSIS);
                this.migratingLegacyImage = true;
            }
        }
        else {
            this.imageId = await inspectReviewImage(this.profile.image, undefined, this.backend.command, REVIEW_ANALYSIS);
            await this.rememberImage(this.imageId);
        }
        const volumes = reviewVolumes(this.pairId);
        for (const volume of volumes) {
            let info;
            try {
                [info] = JSON.parse(await this.backend.command(["volume", "inspect", volume]));
            }
            catch {
                if (this.storageCreated)
                    throw new Error("Saved Docker review storage is missing. Remaining volumes and session records were preserved.");
                await this.backend.command(["volume", "create", "--label", `sideband.pair=${this.pairId}`, "--label", `sideband.machine=${this.machineId}`, volume]);
                [info] = JSON.parse(await this.backend.command(["volume", "inspect", volume]));
            }
            if (info?.Labels?.["sideband.pair"] !== this.pairId || info?.Labels?.["sideband.machine"] !== this.machineId)
                throw new Error("Docker review volume ownership does not match this job.");
        }
        this.storageCreated = true;
        const name = reviewContainer(this.pairId);
        let existing;
        try {
            [existing] = JSON.parse(await this.backend.command(["container", "inspect", name]));
        }
        catch { /* first launch */ }
        if (existing) {
            const config = existing.HostConfig;
            const mountTargets = ["/workspace", "/state", "/analysis"];
            if (existing.Config?.Labels?.["sideband.pair"] !== this.pairId || existing.Config?.Labels?.["sideband.machine"] !== this.machineId || config?.NetworkMode !== "none" || config?.Privileged || !config?.ReadonlyRootfs || !config?.CapDrop?.includes("ALL") || config?.CapAdd?.length || !config?.SecurityOpt?.includes("no-new-privileges") || config.SecurityOpt.length !== 1 || existing.Config?.User !== "1000:1000" || config.PidMode || config.UTSMode || config.IpcMode !== "private" || config.Devices?.length || config.DeviceRequests?.length || config.Binds?.length || Object.keys(config.PortBindings ?? {}).length || existing.Mounts?.length !== 3 || existing.Mounts?.some((mount) => mount.Type !== "volume" || mount.Driver !== "local" || !volumes.includes(mount.Name) || mount.Destination !== mountTargets[volumes.indexOf(mount.Name)]))
                throw new Error("Existing review container does not match its saved isolation settings.");
            const allowImageReplacement = this.migratingLegacyImage;
            if (existing.Image !== this.imageId) {
                if (!allowImageReplacement || existing.Image !== this.legacyImageId || existing.State?.Running)
                    throw new Error("Existing review container does not match the stopped saved pair selected for IDA migration.");
                await this.backend.command(["rm", name]);
            }
            else {
                if (existing.State?.Running)
                    await this.backend.command(["stop", "--time", "30", name]);
                // Enforce current operator limits only after validating identity, mounts and isolation.
                if (config.Memory !== this.profile.memoryMiB * 1024 * 1024 || config.NanoCpus !== Math.round(this.profile.cpus * 1e9)) {
                    await this.backend.command(["update", "--memory", `${this.profile.memoryMiB}m`, "--memory-swap", `${this.profile.memoryMiB * 2}m`, "--cpus", String(this.profile.cpus), name]);
                    const [updated] = JSON.parse(await this.backend.command(["container", "inspect", name]));
                    if (updated?.HostConfig?.Memory !== this.profile.memoryMiB * 1024 * 1024 || updated.HostConfig.NanoCpus !== Math.round(this.profile.cpus * 1e9))
                        throw new Error("Docker did not apply the review profile's resource limits.");
                }
                return;
            }
        }
        await this.backend.command(["create", "--interactive", "--name", name, "--label", `sideband.pair=${this.pairId}`, "--label", `sideband.machine=${this.machineId}`,
            "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000", "--pids-limit", "512",
            ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"].flatMap(name => ["--env", `${name}=`]),
            "--memory", `${this.profile.memoryMiB}m`, "--cpus", String(this.profile.cpus), "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=512m,mode=1777",
            "--mount", `type=volume,source=${volumes[0]},target=/workspace`, "--mount", `type=volume,source=${volumes[1]},target=/state`, "--mount", `type=volume,source=${volumes[2]},target=/analysis`,
            this.imageId, "node", "/opt/sideband/dist/sideband.cjs", "container-runtime"]);
    }
    start() { if (!this.starting)
        this.starting = this.open(this.generation).catch(async (error) => { await this.stop(); throw error; }); return this.starting; }
    async open(generation) {
        if (this.stopping)
            await this.stopping;
        if (generation !== this.generation)
            throw new Error("Docker review launch was cancelled.");
        this.stopping = undefined;
        this.closing = false;
        await this.ensure();
        if (this.closing || generation !== this.generation)
            throw new Error("Docker review launch was cancelled.");
        const child = this.child = this.backend.attach(reviewContainer(this.pairId));
        const ready = new Promise((resolve, reject) => { this.ready = { resolve, reject }; });
        const timer = setTimeout(() => this.ready?.reject(new Error("Docker review runtime startup timed out.")), STARTUP_TIMEOUT_MS);
        const send = (packet) => { if (this.closing)
            return; try {
            this.send(packet);
        }
        catch (error) {
            this.fail(error);
        } };
        this.egress = new DockerEgress(this.profile.domains, send);
        this.wire = new DockerWire(child.stdout, child.stdin, packet => this.receive(packet), error => this.fail(error));
        child.stderr.on("data", () => { });
        child.once("error", () => this.fail(new Error("Could not attach the Docker reviewer controller.")));
        child.once("exit", () => { if (!this.closing)
            this.fail(new Error("Review container exited. Resume the pair after checking Docker.")); });
        this.ping = setInterval(() => send({ type: "ping" }), 5000);
        try {
            await ready;
            const [primary, idaLicense] = await Promise.all([reviewSecrets(this.profile, "primary"), reviewLicense(this.profile)]);
            await this.request("init", undefined, { repository: this.repository, primaryId: this.primaryId, githubToken: primary.githubToken, idaLicense }, STARTUP_TIMEOUT_MS);
            if (this.migratingLegacyImage) {
                await this.rememberImage(this.imageId, true);
                this.migratingLegacyImage = false;
                this.legacyImageId = undefined;
            }
        }
        finally {
            clearTimeout(timer);
            this.ready = undefined;
        }
    }
    receive(packet) {
        if (this.closing)
            return;
        if (packet.type.startsWith("net.")) {
            void this.egress?.receive(packet).catch(() => this.fail(new Error("Docker egress protocol failed.")));
            return;
        }
        if (packet.type === "ready") {
            if (packet.version !== 2)
                this.ready?.reject(new Error("Reviewer image protocol is unsupported."));
            else
                this.ready?.resolve();
            return;
        }
        if (packet.type === "result") {
            const pending = this.pending.get(packet.id);
            if (!pending)
                return;
            clearTimeout(pending.timer);
            this.pending.delete(packet.id);
            packet.error ? pending.reject(new Error(typeof packet.error === "string" ? packet.error.slice(0, 512) : "Container request failed.")) : pending.resolve(packet.result);
            return;
        }
        const driver = this.drivers.get(packet.agent);
        if (!driver)
            return;
        if (packet.type === "event" && typeof packet.kind === "string" && typeof packet.text === "string" && Buffer.byteLength(packet.text) <= 8192)
            driver.host.event(packet.kind.slice(0, 64), packet.text);
        else if (packet.type === "state" && ["busy", "idle"].includes(packet.state))
            driver.host.state(packet.state);
        else if (packet.type === "agent.exit")
            this.fail(new Error("A reviewer exited; the shared container was stopped. Resume the pair to recover both sessions."));
        else if (packet.type === "tool") {
            if (typeof packet.id !== "string" || !/^[a-f0-9-]{36}$/.test(packet.id) || !managedTools.some(tool => tool.name === packet.name) || this.tools >= 32) {
                this.fail(new Error("Invalid container room request."));
                return;
            }
            this.tools++;
            void driver.host.tool(packet.name, packet.args).then(result => { try {
                this.send({ type: "tool.result", id: packet.id, result: boundedRoomToolResult(packet.name, result) });
            }
            catch {
                this.send({ type: "tool.result", id: packet.id, error: true });
            } }, () => this.send({ type: "tool.result", id: packet.id, error: true })).catch(() => this.fail(new Error("Container room response could not be delivered."))).finally(() => { this.tools--; });
        }
    }
    request(method, agent, params = {}, timeout = REQUEST_TIMEOUT_MS) {
        if (this.pending.size >= 64)
            return Promise.reject(new Error("Docker request backlog is full."));
        const id = randomUUID();
        return new Promise((resolve, reject) => { const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Docker ${method} timed out; acceptance is unknown.`)); }, timeout); this.pending.set(id, { resolve, reject, timer }); try {
            if (!this.wire || this.closing)
                throw new Error("Review container is disconnected.");
            this.send({ type: "request", id, agent, method, params });
        }
        catch (error) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(error);
        } });
    }
    async startAgent(driver, options) {
        try {
            await this.start();
            driver.host.event("notice", `Docker HTTPS proxy allowlist: ${this.profile.domains.join(", ")}`);
            const secrets = await reviewSecrets(this.profile, driver.role);
            const result = await this.request("start", driver.id, { ...options, role: driver.role, secrets, instructions: typeof this.instructions === "function" ? this.instructions() : this.instructions }, STARTUP_TIMEOUT_MS);
            if (typeof result?.sessionFile !== "string" || !result.sessionFile || result.sessionFile.length > 4096)
                throw new Error("Container harness did not expose a resumable session.");
            return result.sessionFile;
        }
        catch (error) {
            this.fail(error instanceof Error ? error : new Error("Reviewer startup failed."));
            throw error;
        }
    }
    fail(error) {
        if (this.closing)
            return;
        this.ready?.reject(error);
        for (const request of this.pending.values()) {
            clearTimeout(request.timer);
            request.reject(error);
        }
        this.pending.clear();
        for (const driver of this.drivers.values())
            driver.host.exit(error);
        void this.stop();
    }
    stop() {
        this.generation++;
        this.closing = true;
        return this.stopping ??= (async () => {
            this.closing = true;
            if (this.ping)
                clearInterval(this.ping);
            this.egress?.close();
            this.ready?.reject(new Error("Docker review stopped."));
            for (const pending of this.pending.values()) {
                clearTimeout(pending.timer);
                pending.reject(new Error("Docker review stopped."));
            }
            this.pending.clear();
            this.child?.stdin.end();
            await this.backend.command(["stop", "--time", "30", reviewContainer(this.pairId)]).catch(() => { });
            this.child?.kill();
            this.child = undefined;
            this.wire = undefined;
            this.starting = undefined;
        })();
    }
}
export class DockerHarness {
    session;
    id;
    role;
    host;
    sessionFile;
    constructor(session, id, role, host) {
        this.session = session;
        this.id = id;
        this.role = role;
        this.host = host;
    }
    async start(options) { this.sessionFile = await this.session.startAgent(this, options); }
    async prompt(text) { await this.session.request("prompt", this.id, { text }); }
    async deliver(text) { await this.session.request("deliver", this.id, { text }); }
    async interrupt() { await this.session.request("interrupt", this.id); }
    async stop() { }
}
//# sourceMappingURL=docker-session.js.map