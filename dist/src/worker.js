import { HANDSHAKE_TIMEOUT_MS, INSTALL_TIMEOUT_MS, STARTUP_TIMEOUT_MS, REQUEST_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS } from "./timeouts.js";
import { createHash, randomUUID } from "node:crypto";
import { hostname, homedir, platform } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import { AgentStore, leaseIsLive, processAlive, processStamp } from "./persistence.js";
import { runUpdateCommand } from "./update-runtime.js";
import { RoomClient } from "./room-client.js";
import { launchSpec } from "./orchestration-protocol.js";
import { stateDirectory } from "./room-profiles.js";
import { RoomError } from "./room-protocol.js";
import { terminalLauncher } from "./terminal-launch.js";
import { trustClaudeWorkspaces } from "./claude-trust.js";
import { ModelDiscovery } from "./model-discovery.js";
import { browseFolders, existingFolder } from "./worker-folders.js";
import { presenceKey, readPluginPresence } from "./plugin-presence.js";
import { requestPlugin } from "./plugin-control.js";
import { loadDockerProfiles, reviewRepository } from "./docker-profiles.js";
import { dockerCommand, inspectReviewImage, REVIEW_ANALYSIS } from "./docker-session.js";
import { dockerMemory } from "./docker-memory.js";
import { ReviewWorkflows, workflowText } from "./review-workflow.js";
import { ReviewerBuild, reviewerPackage } from "./reviewer-build.js";
import { reviewerModels } from "./reviewer-models.js";
import { createReviewProfile, storedReviewProfiles, editReviewProfile, reviewProfileSettings } from "./review-profile.js";
export class Worker {
    options;
    models;
    modelSupport = false;
    folderSupport = false;
    groupLaunchSupport = false;
    sharedWorkspaces = new Map();
    piSupport = false;
    discoverySupport = false;
    discoveryControl = false;
    roomCredentialSupport = false;
    dockerSupport = false;
    reviewSetup = false;
    reviewProfileSupport = false;
    reviewProfileEdit = false;
    reviewWildcards = false;
    reviewMemorySupport = false;
    reviewMemoryMiB;
    profileEdits = Promise.resolve();
    reviewerBuild;
    reviewQuery;
    reviewCatalogs = new Map();
    dockerProfiles = new Map();
    discovering;
    client;
    machine;
    root;
    launches = new Map();
    store;
    recovering = new Map();
    inventory;
    inventoryTimer;
    closing = false;
    inventoryErrors = new Set();
    inventoryFailure = "";
    inventoryAgain = false;
    inventoryVersion = 0;
    savedActions = 0;
    owner = randomUUID();
    leaseTimer;
    leaseTask;
    startup;
    probes = new AbortController();
    constructor(options) {
        this.options = options;
        this.root = resolve(options.root ?? join(stateDirectory, "workspaces"));
        this.models = new ModelDiscovery(name => this.executable(name), this.root, options.entry);
        // Machines belong to a server's in-memory registry; changing that server's address must not change the machine.
        const digest = createHash("sha256").update(JSON.stringify([hostname(), homedir(), this.root])).digest("hex").slice(0, 32);
        const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20)}`;
        this.machine = { id, name: options.name ?? hostname(), platform: platform(), harnesses: ["omp"], online: true };
        if (options.updater) {
            this.machine.build = options.updater.build;
            this.machine.updater = true;
            this.machine.update = options.updater.state;
        }
        this.client = new RoomClient(options.profile, undefined, { keepAlive: true, retryInitial: true, onConnection: options.onConnection, onError: options.onError });
        this.client.onConnected(async () => {
            this.modelSupport = false;
            this.folderSupport = false;
            this.groupLaunchSupport = false;
            this.renameSupport = false;
            this.piSupport = false;
            this.discoverySupport = false;
            this.discoveryControl = false;
            this.roomCredentialSupport = false;
            this.dockerSupport = false;
            this.reviewSetup = false;
            this.reviewProfileSupport = false;
            this.reviewProfileEdit = false;
            this.reviewWildcards = false;
            this.reviewMemorySupport = false;
            const { dockerReviews: _reviews, ...baseMachine } = this.machine;
            let machine = { ...baseMachine, harnesses: this.machine.harnesses.filter(name => name !== "pi"), ...(this.machine.update ? { update: this.wireUpdate() } : {}) };
            try {
                const response = await this.client.request("control.worker", { machine });
                this.modelSupport = response.capabilities?.models === true;
                this.folderSupport = response.capabilities?.folders === true;
                this.groupLaunchSupport = response.capabilities?.groupLaunch === true;
                this.piSupport = response.capabilities?.pi === true;
                this.discoverySupport = response.capabilities?.discovery === true;
                this.discoveryControl = response.capabilities?.discoveryControl === true;
                this.renameSupport = response.capabilities?.rename === true;
                this.roomCredentialSupport = response.capabilities?.roomCredentials === true;
                this.dockerSupport = response.capabilities?.dockerReviews === true;
                this.reviewSetup = response.capabilities?.reviewSetup === true;
                this.reviewProfileSupport = response.capabilities?.reviewProfiles === true;
                this.reviewProfileEdit = response.capabilities?.reviewProfileEdit === true;
                this.reviewWildcards = response.capabilities?.reviewWildcards === true;
                this.reviewMemorySupport = response.capabilities?.reviewMemory === true;
            }
            catch (original) {
                let error = original;
                if (error instanceof RoomError && /Invalid harness list/.test(error.message)) {
                    machine = { ...machine, harnesses: this.machine.harnesses.filter(name => name === "omp") };
                    try {
                        await this.client.request("control.worker", { machine });
                        options.onError?.(new Error("This server needs an update to launch Codex and Claude. Worker update metadata remains available."));
                        return;
                    }
                    catch (fallback) {
                        error = fallback;
                    }
                }
                if (!(error instanceof RoomError) || error.code !== "INVALID_ARGUMENT" || !this.machine.terminal)
                    throw error;
                const { build: _build, updater: _updater, update: _update, ...terminalKnown } = machine;
                try {
                    if (!options.updater)
                        throw error;
                    await this.client.request("control.worker", { machine: terminalKnown });
                }
                catch (fallback) {
                    if (!(fallback instanceof RoomError) || fallback.code !== "INVALID_ARGUMENT")
                        throw fallback;
                    const { terminal: _terminal, ...legacy } = terminalKnown;
                    await this.client.request("control.worker", { machine: legacy });
                }
                options.onError?.(new Error("Server does not support all worker features yet. Update the server to enable terminal launch and automatic updates."));
            }
            // Inventory is optional recovery metadata, never part of transport readiness.
            this.scheduleInventory(true);
            this.discover();
            // Optional capabilities are never sent to an older server or awaited by registration.
            if (this.modelSupport)
                for (const harness of this.machine.harnesses.filter(name => name !== "pi"))
                    void this.refreshModels(harness).catch(() => { });
            if (this.folderSupport || this.groupLaunchSupport || this.piSupport || this.renameSupport || this.dockerSupport)
                void this.client.request("control.features", { ...(this.dockerSupport ? { dockerReviews: this.reviewProfiles() } : {}), ...(this.reviewSetup ? { reviewSetup: true } : {}), ...(this.reviewProfileSupport ? { reviewProfiles: true } : {}), ...(this.reviewProfileEdit ? { reviewProfileEdit: true } : {}), ...(this.reviewWildcards ? { reviewWildcards: true } : {}), ...(this.reviewMemorySupport && this.reviewMemoryMiB ? { reviewMemoryMiB: this.reviewMemoryMiB } : {}), ...(this.renameSupport ? { rename: true } : {}), ...(this.folderSupport ? { folders: true } : {}), ...(this.groupLaunchSupport ? { groupLaunch: true } : {}), ...(this.piSupport && this.machine.harnesses.includes("pi") ? { pi: true } : {}) }).then(async () => {
                    if (this.piSupport && this.machine.update)
                        await this.client.request("control.worker_update", { update: this.wireUpdate() });
                    if (this.modelSupport && this.piSupport && this.machine.harnesses.includes("pi"))
                        await this.refreshModels("pi");
                }).catch(() => { });
        });
        this.client.onEvent((event, command) => { if (event === "control.command")
            void this.command(command); });
        options.updater?.onChange(() => {
            this.machine.update = options.updater.state;
            if (this.client.state === "on")
                void this.client.request("control.worker_update", { update: this.wireUpdate() }).catch(() => { });
        });
    }
    renameSupport = false;
    /** For isolated launchers: pass this profile, never options.profile, to the reviewer.
     * The matching private identity key must also be supplied by the caller. */
    async issueRoomCredential(agentId, publicKey, ttlSeconds) {
        if (!this.roomCredentialSupport)
            throw new Error("Update the server before issuing reviewer room credentials.");
        const credential = await this.client.request("control.room_credential", { agentId, publicKey, ...(ttlSeconds !== undefined ? { ttlSeconds } : {}) });
        return { ...credential, profile: { server: this.options.profile.server, password: credential.password } };
    }
    wireUpdate() { return { ...this.machine.update, plugins: this.machine.update.plugins.filter(plugin => this.piSupport || plugin.harness !== "pi") }; }
    async configuredProfiles() {
        const manual = await loadDockerProfiles(this.options.dockerProfiles ?? join(this.root, "docker-reviews.json"));
        return [...manual, ...storedReviewProfiles(this.store.registry).filter(profile => !manual.some(row => row.id === profile.id))];
    }
    reviewProfiles() { return (this.machine.dockerReviews ?? []).map(({ id, label, ready }) => ({ id, label, ...(this.reviewSetup ? { ready } : {}) })); }
    discover() {
        if (!this.discoverySupport || this.discovering || this.closing || !this.store)
            return;
        this.discovering = (async () => {
            const sessions = await readPluginPresence(undefined, undefined, this.probes.signal);
            const reported = new Set(sessions.map(session => session.key)), managed = new Set();
            for (const record of this.store.all())
                if (record.session) {
                    const key = presenceKey(record.agent.harness, record.session);
                    // A saved/archived record is not a running controller. A user may have
                    // reopened that harness session by hand after stopping it in Sideband.
                    if (reported.has(key) && await this.store.live(record.agent.id))
                        managed.add(key);
                }
            if (!this.closing && this.discoverySupport && this.client.state === "on")
                await this.client.request("control.discovered", { sessions: sessions.filter(session => !managed.has(session.key)).map(session => { const { interactive, canRename, identityId, ...row } = session; return { ...row, ...(this.renameSupport ? { ...(canRename ? { canRename } : {}), ...(identityId ? { identityId } : {}) } : {}), ...(this.discoveryControl && interactive ? { interactive: true } : {}) }; }) });
        })().catch(() => { }).finally(() => { this.discovering = undefined; });
    }
    executable(name) { return this.options[name] ?? { command: name === "omp" ? process.env.OMP_BINARY ?? "omp" : name === "codex" ? process.env.CODEX_BIN ?? "codex" : name === "pi" ? process.env.PI_BINARY ?? "pi" : process.env.CLAUDE_BINARY ?? "claude" }; }
    async refreshModels(harness, fresh = false) {
        const catalog = !fresh && this.models.catalogs[harness] || await this.models.refresh(harness);
        if (!this.closing && this.modelSupport)
            await this.client.request("control.models", { harness, catalog });
    }
    start() {
        this.startup ??= this.initialize();
        return this.startup.catch(async (error) => { await this.close(); throw error; });
    }
    async initialize() {
        this.store = await AgentStore.open(this.root, this.options.profile);
        if (this.closing)
            return;
        // Combined and standalone workers may reuse the same root for migration,
        // but only one process can advertise its machine and recover its sessions.
        const registry = this.store.registry, before = registry.get("meta", "worker-lease");
        const live = await leaseIsLive(before), started = await processStamp(process.pid);
        await registry.change(() => {
            if (live || JSON.stringify(registry.get("meta", "worker-lease")) !== JSON.stringify(before))
                throw new Error(`Another worker is already using ${this.root}. Stop it before using server --worker, or choose a different --worker-directory.`);
            registry.put("meta", "worker-lease", { owner: this.owner, pid: process.pid, started: started ?? "", at: Date.now() });
        });
        if (this.closing)
            return;
        this.leaseTimer = setInterval(() => {
            if (this.closing || this.leaseTask)
                return;
            this.leaseTask = registry.change(() => {
                const lease = registry.get("meta", "worker-lease");
                if (lease?.owner !== this.owner)
                    throw new Error("This worker no longer owns its workspace root.");
                registry.put("meta", "worker-lease", { ...lease, at: Date.now() });
            }).catch(error => { this.options.onError?.(error); void this.close(); }).finally(() => { this.leaseTask = undefined; });
        }, 10000);
        this.leaseTimer.unref();
        this.machine.id = await this.store.registry.change(() => {
            const stored = this.store.registry.get("meta", "machine-id");
            if (stored)
                return stored;
            this.store.registry.put("meta", "machine-id", this.machine.id);
            return this.machine.id;
        });
        const detected = await Promise.all(["omp", "codex", "claude", "pi"].map(async (name) => {
            const executable = this.executable(name);
            try {
                await runUpdateCommand(executable.command, [...(executable.args ?? []), "--version"], { timeout: REQUEST_TIMEOUT_MS, killTree: false, signal: this.probes.signal });
                return name;
            }
            catch {
                return undefined;
            }
        }));
        this.machine.harnesses = detected.filter(name => name !== undefined);
        try {
            const profiles = await this.configuredProfiles();
            if (profiles.length) {
                const { version } = await reviewerPackage(this.options.entry);
                for (const profile of profiles) {
                    const override = this.store.registry.get("review-image", profile.id);
                    if (override?.source === profile.image)
                        profile.image = `sideband-reviewer:sideband-${version}`;
                    this.dockerProfiles.set(profile.id, profile);
                }
            }
        }
        catch (error) {
            if (!this.closing)
                this.options.onError?.(error);
        }
        try {
            this.reviewMemoryMiB = (await dockerMemory(dockerCommand, this.probes.signal)).limitMiB;
        }
        catch {
            this.reviewMemoryMiB = undefined;
        }
        this.machine.dockerReviews = [];
        for (const { id, label, image } of this.dockerProfiles.values()) {
            let ready = false;
            try {
                await inspectReviewImage(image, this.probes.signal, dockerCommand, REVIEW_ANALYSIS);
                ready = true;
            }
            catch { }
            this.machine.dockerReviews.push({ id, label, ready });
        }
        this.reviewerBuild = new ReviewerBuild(this.options.entry, this.machine.id, join(this.root, ".reviewer-build"), async () => {
            await this.store.registry.change(() => this.store.registry.put("meta", "review-build-active", { owner: this.owner }));
            if ((await dockerCommand(["ps", "--filter", `label=sideband.machine=${this.machine.id}`, "--filter", "label=sideband.pair", "--format", "{{.ID}}"], this.probes.signal)).trim())
                throw new Error("Stop running reviewer pairs on this worker before building an image.");
        }, async (id, image) => {
            const profile = this.dockerProfiles.get(id);
            const originals = await this.configuredProfiles(), source = originals.find(row => row.id === id)?.image;
            if (!source)
                throw new Error("The Docker profile changed during the build. Restart the worker.");
            await this.store.registry.change(() => this.store.registry.put("review-image", id, { source }));
            profile.image = image;
            this.reviewCatalogs.delete(id);
            const advertised = this.machine.dockerReviews.find(row => row.id === id);
            if (advertised)
                advertised.ready = true;
            if (this.client.state === "on" && this.dockerSupport)
                await this.client.request("control.features", { dockerReviews: this.reviewProfiles() });
        }, () => this.store.registry.change(() => { if (this.store.registry.get("meta", "review-build-active")?.owner === this.owner)
            this.store.registry.remove("meta", "review-build-active"); }));
        this.machine.terminal = terminalLauncher()?.kind ?? "none";
        if (this.closing)
            return;
        await this.client.connect();
        if (this.closing)
            return;
        this.inventoryTimer = setInterval(() => { if (this.client.state === "on") {
            this.scheduleInventory();
            this.discover();
        } }, 10000);
        this.inventoryTimer.unref();
    }
    async savedAgent(record) {
        if (!/^[a-f0-9-]{36}$/.test(record.agent.id))
            throw new Error("Invalid saved agent ID.");
        const workspace = record.agent.sharedWorkspace ?? record.agent.folder ?? join(this.root, record.agent.id, record.agent.repository ? "repo" : "workspace");
        let folderError = "";
        const present = record.agent.review ? !!this.store.registry.get("docker-review", record.agent.review.pairId) : record.agent.folder || record.agent.sharedWorkspace ? await existingFolder(workspace, true).then(() => true, error => { folderError = error.message; return false; }) : await stat(workspace).then(info => info.isDirectory(), () => false);
        const live = await this.store.live(record.agent.id);
        return { ...record.agent, machineId: this.machine.id, machineName: this.machine.name, online: false, persistent: true, archived: record.desired === "archived",
            state: !present && record.workspaceReady ? "failed" : record.desired !== "running" || !live ? "stopped" : record.agent.state,
            canResume: record.workspaceReady && present,
            ...(!present && record.workspaceReady ? { error: folderError || "The saved workspace is missing from this machine. Its record was preserved." } : {}) };
    }
    reportInventoryFailure(error) {
        if (this.closing)
            return;
        const message = error instanceof Error ? error.message : "Inventory synchronization failed.";
        if (message === this.inventoryFailure)
            return;
        this.inventoryFailure = message;
        this.options.onError?.(new Error(`Saved-agent inventory will retry without disconnecting the worker: ${message}`));
    }
    scheduleInventory(fresh = false) {
        if (fresh && this.inventory)
            this.inventoryAgain = true;
        void this.syncInventory().catch(error => this.reportInventoryFailure(error));
    }
    syncInventory() {
        if (this.closing || !this.store)
            return Promise.resolve();
        if (this.inventory)
            return this.inventory;
        this.inventory = (async () => {
            const version = this.inventoryVersion;
            const records = this.store.all();
            for (let offset = 0; offset < Math.max(records.length, 1); offset += 30) {
                const checked = await Promise.allSettled(records.slice(offset, offset + 30).map(record => this.savedAgent(record)));
                const agents = checked.flatMap(result => { if (result.status === "fulfilled")
                    return [result.value]; this.options.onError?.(new Error(`A saved agent could not be loaded: ${result.reason instanceof Error ? result.reason.message : "Invalid record."}`)); return []; });
                if (version !== this.inventoryVersion || this.savedActions)
                    return;
                const response = await this.client.request("control.inventory", { agents });
                for (const error of response.errors ?? []) {
                    const key = `${error.id}:${error.message}`;
                    if (!this.inventoryErrors.has(key)) {
                        this.inventoryErrors.add(key);
                        this.options.onError?.(new Error(`Saved agent ${error.id}: ${error.message}`));
                    }
                }
                for (const update of response.roomUpdates ?? []) {
                    if (version !== this.inventoryVersion || this.savedActions)
                        break;
                    if (this.store.get(update.id) && !await this.store.live(update.id))
                        await this.store.metadata(update.id, { room: update.room, roomId: update.roomId });
                }
                // A response captured before/during a local action must not undo that action.
                for (const id of response.archived) {
                    if (version !== this.inventoryVersion || this.savedActions)
                        break;
                    if (this.store.get(id))
                        await this.store.desired(id, "archived");
                }
            }
            this.inventoryFailure = "";
        })().finally(() => {
            this.inventory = undefined;
            const again = this.inventoryAgain;
            this.inventoryAgain = false;
            if (again && !this.closing)
                this.scheduleInventory();
        });
        return this.inventory;
    }
    resume(id, requestedDefault) {
        const existing = this.recovering.get(id);
        if (existing)
            return existing;
        const operation = (async () => {
            let record = this.store.get(id);
            if (!record)
                throw new Error("No saved session exists for this agent on this machine.");
            if (record.agent.review)
                return this.resumeReview(record);
            const agent = await this.savedAgent(record);
            if (!agent.canResume)
                throw new Error(agent.error ?? "This agent has no completed workspace to resume.");
            if (record.desired === "archived") {
                const deadline = Date.now() + STARTUP_TIMEOUT_MS;
                while (await this.store.live(id) && Date.now() < deadline)
                    await new Promise(resolve => setTimeout(resolve, 250));
                record = this.store.get(id);
            }
            if (await this.store.live(id))
                throw new Error("This agent's controller is still alive. Wait for it to reconnect before resuming.");
            const spec = Object.fromEntries(["name", "harness", "repository", "folder", "ref", "model", "effort", "room", "terminal"].flatMap(key => {
                const value = record.agent[key];
                return value === undefined ? [] : [[key, value]];
            }));
            let resumeModelDefault;
            if (record.agent.harness === "omp" && !record.agent.model && (requestedDefault || record.agent.state === "failed" && record.agent.error?.includes("OMP exited"))) {
                const model = (await this.models.refresh("omp")).models.find(value => value.isDefault)?.id;
                if (!model || requestedDefault && requestedDefault !== model)
                    throw new Error("OMP did not expose a usable default model to the Sideband worker. Restart the worker from the same account and terminal where OMP works, or launch a replacement with an explicit model.");
                await this.store.metadata(id, { model });
                spec.model = model;
                resumeModelDefault = model;
            }
            await this.store.desired(id, "running");
            try {
                return await this.spawnRunner({ profile: this.options.profile, id, machineId: this.machine.id, machineName: this.machine.name, root: this.root, spec, recover: true, ...(resumeModelDefault ? { resumeModelDefault } : {}),
                    omp: this.executable("omp"), codex: this.executable("codex"), claude: this.executable("claude"), pi: this.executable("pi"), entry: this.options.entry });
            }
            catch (error) {
                await this.store.desired(id, record.desired);
                throw error;
            }
        })().finally(() => { this.recovering.delete(id); });
        this.recovering.set(id, operation);
        return operation;
    }
    async retire(id) {
        const record = this.store.get(id), lease = this.store.registry.get("lease", id);
        if (!record)
            throw new Error("No saved session exists for this agent on this machine.");
        if (record.agent.harness !== "omp" || record.agent.model || !["stopped", "failed"].includes(record.agent.state))
            throw new Error("Only a stopped or failed OMP agent with no saved model can be repaired.");
        if (!lease || !await leaseIsLive(lease))
            return { retired: true };
        const stamp = await processStamp(lease.pid);
        if (!stamp || lease.started && stamp !== lease.started)
            throw new Error("The agent controller process could not be verified; stop it before retrying.");
        if (process.platform === "win32") {
            await runUpdateCommand("taskkill.exe", ["/pid", String(lease.pid), "/t", "/f"], { timeout: SHUTDOWN_TIMEOUT_MS, killTree: false }).catch(error => {
                if (processAlive(lease.pid))
                    throw error;
            });
        }
        else {
            try {
                process.kill(lease.pid, "SIGTERM");
            }
            catch (error) {
                if (processAlive(lease.pid))
                    throw error;
            }
        }
        const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
        while (processAlive(lease.pid) && Date.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 50));
        if (processAlive(lease.pid) && process.platform !== "win32") {
            try {
                process.kill(lease.pid, "SIGKILL");
            }
            catch (error) {
                if (processAlive(lease.pid))
                    throw error;
            }
        }
        if (processAlive(lease.pid))
            throw new Error("The old agent controller did not stop.");
        await this.store.registry.change(() => {
            if (JSON.stringify(this.store.registry.get("lease", id)) === JSON.stringify(lease))
                this.store.registry.remove("lease", id);
        });
        return { retired: true };
    }
    async sharedWorkspace(groupId, spec) {
        const folder = spec.folder ? await existingFolder(spec.folder) : undefined;
        const environment = { ...(folder ? { folder } : {}), ...(spec.repository ? { repository: spec.repository } : {}), ...(spec.ref ? { ref: spec.ref } : {}) }, key = JSON.stringify(environment);
        const preparing = this.sharedWorkspaces.get(groupId);
        if (preparing) {
            if (preparing.environment !== key)
                throw new Error("The shared workspace environment changed while it was being prepared.");
            return preparing.promise;
        }
        const operation = (async () => {
            const saved = this.store.registry.get("shared-workspace", groupId);
            if (saved) {
                const expected = { ...(saved.folder ? { folder: saved.folder } : {}), ...(saved.repository ? { repository: saved.repository } : {}), ...(saved.ref ? { ref: saved.ref } : {}) };
                if (key !== JSON.stringify(expected))
                    throw new Error("The shared workspace environment changed after agents started.");
                return existingFolder(saved.path, true);
            }
            if (folder) {
                await this.store.registry.change(() => this.store.registry.put("shared-workspace", groupId, { ...environment, path: folder }));
                return folder;
            }
            const root = join(this.root, ".shared", groupId), path = join(root, spec.repository ? "repo" : "workspace");
            let created = false;
            try {
                await mkdir(join(this.root, ".shared"), { recursive: true, mode: 0o700 });
                await mkdir(root, { mode: 0o700 });
                created = true;
                if (spec.repository) {
                    await runUpdateCommand("git", ["clone", "--", spec.repository, path], { timeout: INSTALL_TIMEOUT_MS, cwd: this.root, signal: this.probes.signal });
                    if (spec.ref)
                        await runUpdateCommand("git", ["checkout", "--detach", spec.ref], { timeout: INSTALL_TIMEOUT_MS, cwd: path, signal: this.probes.signal });
                }
                else
                    await mkdir(path, { mode: 0o700 });
                await this.store.registry.change(() => this.store.registry.put("shared-workspace", groupId, { ...environment, path }));
                return path;
            }
            catch (error) {
                if (created)
                    await rm(root, { recursive: true, force: true }).catch(() => { });
                throw error;
            }
        })();
        this.sharedWorkspaces.set(groupId, { environment: key, promise: operation });
        try {
            return await operation;
        }
        finally {
            if (this.sharedWorkspaces.get(groupId)?.promise === operation)
                this.sharedWorkspaces.delete(groupId);
        }
    }
    async command(command) {
        try {
            if (command.method === "review_profile_settings") {
                if (!this.reviewProfileEdit || !this.store)
                    throw new Error("Update this worker and server for profile editing.");
                const { profileId, patch, version } = command.params;
                if (typeof profileId !== "string" || Object.keys(command.params).some(key => !["profileId", "patch", "version"].includes(key)))
                    throw new Error("Invalid profile settings request.");
                const task = this.profileEdits.then(async () => {
                    let profile = this.dockerProfiles.get(profileId);
                    if (!profile)
                        throw new Error("Unknown review profile.");
                    const manual = (await loadDockerProfiles(this.options.dockerProfiles ?? join(this.root, "docker-reviews.json"))).some(row => row.id === profileId);
                    if (manual && patch !== undefined)
                        throw new Error("Edit manual profiles in the worker's docker-reviews.json file.");
                    if (patch !== undefined) {
                        const image = profile.image;
                        profile = await editReviewProfile(this.root, this.store.registry, profileId, patch, Number(version));
                        this.dockerProfiles.set(profileId, { ...profile, image });
                        this.reviewCatalogs.delete(profileId);
                        const publicProfile = this.machine.dockerReviews?.find(row => row.id === profileId);
                        if (publicProfile)
                            publicProfile.label = profile.label;
                    }
                    const settings = await reviewProfileSettings(this.store.registry, profile);
                    return { ...settings, editable: settings.editable && !manual };
                });
                this.profileEdits = task.then(() => { }, () => { });
                const result = await task;
                await this.client.request("control.reply", { id: command.id, result });
                if (patch !== undefined)
                    void this.client.request("control.features", { dockerReviews: this.reviewProfiles() }).catch(() => { });
                return;
            }
            if (command.method === "review_profile") {
                if (!this.reviewProfileSupport || !this.store)
                    throw new Error("Update this worker and server for profile creation.");
                const { version } = await reviewerPackage(this.options.entry);
                const profile = await createReviewProfile(this.root, this.store.registry, command.params, `sideband-reviewer:sideband-${version}`, await this.configuredProfiles());
                this.dockerProfiles.set(profile.id, profile);
                let ready = false;
                try {
                    await inspectReviewImage(profile.image, this.probes.signal, dockerCommand, REVIEW_ANALYSIS);
                    ready = true;
                }
                catch { }
                const publicProfile = { id: profile.id, label: profile.label, ready };
                this.machine.dockerReviews ??= [];
                this.machine.dockerReviews.push(publicProfile);
                await this.client.request("control.reply", { id: command.id, result: publicProfile });
                void this.client.request("control.features", { dockerReviews: this.reviewProfiles() }).catch(() => { });
                return;
            }
            if (command.method === "review_build" || command.method === "review_models") {
                if (!this.reviewSetup || !this.reviewerBuild)
                    throw new Error("Update this worker and server for reviewer setup.");
                const { action, profile: id } = command.params;
                if (Object.keys(command.params).some(key => !["action", "profile"].includes(key)))
                    throw new Error("Invalid reviewer setup request.");
                const profile = this.dockerProfiles.get(String(id));
                let result;
                if (command.method === "review_models") {
                    if (!profile)
                        throw new Error("Choose a configured review profile.");
                    const cached = this.reviewCatalogs.get(profile.id);
                    if (cached && Date.now() - cached.at < 300000)
                        result = cached;
                    else {
                        if (this.reviewQuery && this.reviewQuery.id !== profile.id)
                            throw new Error("Another review profile is discovering models. Try again shortly.");
                        if (!this.reviewQuery) {
                            const task = reviewerModels(this.options.entry, profile, this.probes.signal).then(catalog => { this.reviewCatalogs.set(profile.id, catalog); return catalog; }).finally(() => { this.reviewQuery = undefined; });
                            this.reviewQuery = { id: profile.id, task };
                        }
                        result = await this.reviewQuery.task;
                    }
                }
                else if (action === "status")
                    result = this.reviewerBuild.state;
                else if (action === "cancel")
                    result = await this.reviewerBuild.cancel();
                else if (action === "start" && profile)
                    result = this.reviewerBuild.start(profile);
                else
                    throw new Error("Invalid reviewer image action.");
                await this.client.request("control.reply", { id: command.id, result });
                return;
            }
            if (command.method === "review_workflow") {
                const { pairId, text, version } = command.params;
                if (typeof pairId !== "string" || Object.keys(command.params).some(key => !["pairId", "text", "version"].includes(key)))
                    throw new Error("Invalid workflow request.");
                const saved = this.store.registry.get("docker-review", pairId);
                if (!saved)
                    throw new Error("No saved reviewer pair exists on this worker.");
                const documents = new ReviewWorkflows(this.store.registry);
                await documents.initialize(pairId, saved.workflow);
                const result = text !== undefined ? await documents.save(pairId, text, Number(version)) : documents.get(pairId);
                await this.client.request("control.reply", { id: command.id, result });
                return;
            }
            if (command.method === "launch_review") {
                if (!this.dockerSupport)
                    throw new Error("Update the server before launching Docker reviews.");
                if (this.reviewerBuild?.state.phase === "building")
                    throw new Error("Wait for the reviewer image build before launching a pair.");
                const { pairId, ownerId, agents, profile: profileId } = command.params;
                if (typeof pairId !== "string" || !/^[a-f0-9-]{36}$/.test(pairId) || typeof ownerId !== "string" || !Array.isArray(agents) || agents.length !== 2 || Object.keys(command.params).some(key => !["pairId", "ownerId", "agents", "profile", "workflow"].includes(key)))
                    throw new Error("Invalid Docker review launch.");
                const workflow = command.params.workflow === undefined ? undefined : workflowText(command.params.workflow);
                const profile = this.dockerProfiles.get(String(profileId));
                if (!profile)
                    throw new Error("Configure a current reviewer image and worker-local Docker profile, then restart the worker.");
                const checked = agents.map(agent => ({ id: agent.id, spec: launchSpec(agent.spec) }));
                for (const agent of checked)
                    reviewRepository(agent.spec.repository ?? "", profile);
                if (checked.some(agent => typeof agent.id !== "string" || !/^[a-f0-9-]{36}$/.test(agent.id) || agent.spec.review?.pairId !== pairId || agent.spec.review.profile !== profile.id))
                    throw new Error("Invalid Docker review assignments.");
                let launched = this.launches.get(pairId);
                if (!launched) {
                    launched = this.spawnReview({ profile: this.options.profile, root: this.root, machineId: this.machine.id, machineName: this.machine.name, pairId, ownerId, agents: checked, dockerProfile: profile, entry: this.options.entry, workflow });
                    this.launches.set(pairId, launched);
                }
                await this.client.request("control.reply", { id: command.id, result: await launched });
                return;
            }
            if (command.method === "external") {
                const { key, action, text, after } = command.params;
                if (!this.discoveryControl || typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || !["prompt", "logs", ...(this.renameSupport ? ["rename"] : [])].includes(action) || Object.keys(command.params).some(key => !["key", "action", "text", "after"].includes(key)))
                    throw new Error("External session controls are unavailable.");
                if (action === "prompt" && (typeof text !== "string" || !text.trim() || text.length > 16000) || after !== undefined && (!Number.isSafeInteger(after) || after < 0))
                    throw new Error("Invalid external session request.");
                const endpoints = new Map();
                await readPluginPresence(undefined, undefined, this.probes.signal, endpoints);
                const endpoint = endpoints.get(key);
                if (action === "rename" && !endpoint?.rename)
                    throw new Error("Reload this session plugin before renaming it.");
                if (!endpoint)
                    throw new Error("This session is no longer reachable. Reload its plugin or check its terminal.");
                const result = await requestPlugin(endpoint, { key, action: action, ...(["prompt", "rename"].includes(action) ? { text: text } : { after: after }) }, this.probes.signal);
                await this.client.request("control.reply", { id: command.id, result });
                return;
            }
            if (command.method === "folders") {
                if (!this.folderSupport || Object.keys(command.params).some(key => !["path", "cursor"].includes(key)))
                    throw new Error("Folder browsing is unavailable on this worker.");
                const { path, cursor } = command.params;
                if (path !== undefined && (typeof path !== "string" || path.length > 4096) || cursor !== undefined && (typeof cursor !== "string" || cursor.length > 255))
                    throw new Error("Invalid folder browsing request.");
                const result = await browseFolders(path, cursor);
                await this.client.request("control.reply", { id: command.id, result });
                return;
            }
            if (command.method === "models") {
                const harness = command.params.harness;
                if (Object.keys(command.params).length !== 1 || !this.machine.harnesses.includes(harness) || !this.modelSupport)
                    throw new Error("Model discovery is unavailable for this harness.");
                await this.refreshModels(harness, true);
                await this.client.request("control.reply", { id: command.id, result: {} });
                return;
            }
            if (command.method === "launch_group") {
                const { groupId, agents } = command.params;
                if (!this.groupLaunchSupport || typeof groupId !== "string" || !/^[a-f0-9-]{36}$/.test(groupId) || !Array.isArray(agents) || agents.length < 1 || agents.length > 8 || Object.keys(command.params).some(key => !["groupId", "agents"].includes(key)))
                    throw new Error("Invalid shared-workspace launch.");
                const checked = agents.map(value => {
                    if (!value || typeof value !== "object" || Array.isArray(value))
                        throw new Error("Invalid shared-workspace agent.");
                    const row = value;
                    if (typeof row.id !== "string" || !/^[a-f0-9-]{36}$/.test(row.id) || Object.keys(row).some(key => !["id", "spec"].includes(key)))
                        throw new Error("Invalid shared-workspace agent ID.");
                    const spec = launchSpec(row.spec);
                    if (spec.review || !this.machine.harnesses.includes(spec.harness))
                        throw new Error("Invalid shared-workspace harness.");
                    return { id: row.id, spec };
                });
                const environment = JSON.stringify({ repository: checked[0].spec.repository, folder: checked[0].spec.folder, ref: checked[0].spec.ref, room: checked[0].spec.room });
                if (!checked.every(row => JSON.stringify({ repository: row.spec.repository, folder: row.spec.folder, ref: row.spec.ref, room: row.spec.room }) === environment))
                    throw new Error("Shared-workspace agents must use one environment.");
                const workspace = await this.sharedWorkspace(groupId, checked[0].spec);
                const results = await Promise.all(checked.map(async (row) => {
                    try {
                        let launched = this.launches.get(row.id);
                        if (!launched) {
                            const spec = row.spec.folder ? { ...row.spec, folder: workspace } : row.spec;
                            const config = { profile: this.options.profile, id: row.id, machineId: this.machine.id, machineName: this.machine.name, root: this.root, spec, awaitStartup: true,
                                ...(spec.folder ? {} : { workspace, workspacePrepared: true }), omp: this.executable("omp"), codex: this.executable("codex"), claude: this.executable("claude"), pi: this.executable("pi"), entry: this.options.entry };
                            launched = this.spawnRunner(config);
                            this.launches.set(row.id, launched);
                            if (this.launches.size > 1000)
                                this.launches.delete(this.launches.keys().next().value);
                        }
                        await launched;
                        return { id: row.id };
                    }
                    catch (error) {
                        return { id: row.id, error: error instanceof Error ? error.message.slice(0, 2048) : "Launch failed." };
                    }
                }));
                await this.client.request("control.reply", { id: command.id, result: { groupId, results } });
                return;
            }
            if (command.method === "rename") {
                const { id, name } = command.params;
                if (!this.renameSupport || typeof id !== "string" || typeof name !== "string" || Object.keys(command.params).length !== 2 || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name))
                    throw new Error("Invalid saved-agent rename.");
                this.savedActions++;
                this.inventoryVersion++;
                try {
                    await this.store.metadata(id, { name });
                }
                finally {
                    this.savedActions--;
                    this.inventoryVersion++;
                }
                await this.client.request("control.reply", { id: command.id, result: { renamed: true } });
                this.scheduleInventory(true);
                return;
            }
            if (command.method === "retire") {
                const id = command.params.id;
                if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || Object.keys(command.params).length !== 1)
                    throw new Error("Invalid saved agent ID.");
                await this.client.request("control.reply", { id: command.id, result: await this.retire(id) });
                this.scheduleInventory(true);
                return;
            }
            if (["resume", "archive", "stop"].includes(command.method)) {
                const id = command.params.id, modelDefault = command.params.modelDefault;
                if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)
                    || modelDefault !== undefined && (command.method !== "resume" || typeof modelDefault !== "string" || !modelDefault || modelDefault.length > 256)
                    || Object.keys(command.params).some(key => !["id", ...(command.method === "resume" ? ["modelDefault"] : [])].includes(key)))
                    throw new Error("Invalid saved agent ID.");
                this.savedActions++;
                this.inventoryVersion++;
                let result;
                try {
                    if (command.method !== "resume" && this.store.get(id)?.agent.review) {
                        const review = this.store.get(id).agent.review, pair = this.store.registry.get("docker-review", review.pairId);
                        if (!pair)
                            throw new Error("Saved Docker review metadata is missing.");
                        for (const agentId of pair.agentIds)
                            await this.store.desired(agentId, command.method === "archive" ? "archived" : "stopped");
                        const name = `sideband-review-${review.pairId}`;
                        const info = JSON.parse(await dockerCommand(["container", "inspect", name]))[0];
                        if (info?.Config?.Labels?.["sideband.pair"] !== review.pairId || info?.Config?.Labels?.["sideband.machine"] !== this.machine.id)
                            throw new Error("Docker review container ownership mismatch.");
                        await dockerCommand(["stop", "--time", "30", name]);
                        result = { accepted: true };
                    }
                    else
                        result = command.method === "resume" ? await this.resume(id, modelDefault) : await this.store.desired(id, command.method === "archive" ? "archived" : "stopped").then(() => ({ accepted: true }));
                }
                finally {
                    this.savedActions--;
                    this.inventoryVersion++;
                }
                await this.client.request("control.reply", { id: command.id, result });
                this.scheduleInventory(true);
                return;
            }
            if (command.method === "claude-trust") {
                if (Object.keys(command.params).length || !this.machine.harnesses.includes("claude"))
                    throw new Error("Claude is not available on this worker.");
                const result = await trustClaudeWorkspaces(this.root);
                await this.client.request("control.reply", { id: command.id, result });
                return;
            }
            if (command.method === "update") {
                if (!this.options.updater || typeof command.params.target !== "string" || Object.keys(command.params).length !== 1)
                    throw new Error("This worker cannot perform automatic updates.");
                this.options.updater.start(command.params.target);
                await this.client.request("control.reply", { id: command.id, result: { accepted: true, attempt: this.options.updater.state.attempt } });
                return;
            }
            if (command.method !== "launch")
                throw new Error("Unknown worker operation.");
            const id = command.params.id;
            if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
                throw new Error("Invalid agent ID.");
            const spec = launchSpec(command.params.spec);
            if (spec.review)
                throw new Error("Use the Docker review-pair launch operation.");
            if (spec.folder) {
                if (!this.folderSupport)
                    throw new Error("Update the server and worker to launch in an existing folder.");
                spec.folder = await existingFolder(spec.folder);
            }
            let launched = this.launches.get(id);
            if (!launched) {
                const config = { profile: this.options.profile, id, machineId: this.machine.id, machineName: this.machine.name, root: this.root, spec,
                    omp: this.executable("omp"), codex: this.executable("codex"), claude: this.executable("claude"), pi: this.executable("pi"), entry: this.options.entry };
                launched = this.spawnRunner(config);
                this.launches.set(id, launched);
                if (this.launches.size > 1000)
                    this.launches.delete(this.launches.keys().next().value);
            }
            await this.client.request("control.reply", { id: command.id, result: await launched });
        }
        catch (error) {
            await this.client.request("control.reply", { id: command.id, error: error instanceof Error ? error.message.slice(0, 2048) : "Launch failed." }).catch(() => { });
        }
    }
    resumeReview(record) {
        if (this.reviewerBuild?.state.phase === "building")
            return Promise.reject(new Error("Wait for the reviewer image build before resuming a pair."));
        const pairId = record.agent.review.pairId, existing = this.recovering.get(pairId);
        if (existing)
            return existing;
        const operation = (async () => {
            const saved = this.store.registry.get("docker-review", pairId);
            if (!saved || saved.agentIds.length !== 2)
                throw new Error("Docker review recovery metadata is missing; existing volumes were preserved.");
            const profile = this.dockerProfiles.get(saved.profile);
            if (!profile)
                throw new Error("Restore this worker's Docker review profile and image, then restart its worker.");
            const records = saved.agentIds.map(id => this.store.get(id));
            if (records.some(item => !item || !item.workspaceReady || item.agent.review?.pairId !== pairId))
                throw new Error("Both saved reviewer records are required to resume this pair.");
            for (const item of records) {
                if (item.desired === "archived") {
                    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
                    while (await this.store.live(item.agent.id) && Date.now() < deadline)
                        await new Promise(resolve => setTimeout(resolve, 250));
                }
                if (await this.store.live(item.agent.id))
                    throw new Error("This review pair's controller is still alive. Wait for it to reconnect.");
            }
            const agents = records.map(item => ({ id: item.agent.id, spec: Object.fromEntries(["name", "harness", "repository", "model", "effort", "room", "review"].flatMap(key => { const value = item.agent[key]; return value === undefined ? [] : [[key, value]]; })) }));
            for (const item of records)
                await this.store.desired(item.agent.id, "running");
            try {
                return await this.spawnReview({ profile: this.options.profile, root: this.root, machineId: this.machine.id, machineName: this.machine.name, pairId, ownerId: saved.ownerId, agents, dockerProfile: profile, entry: this.options.entry, recover: true });
            }
            catch (error) {
                for (const item of records)
                    await this.store.desired(item.agent.id, item.desired);
                throw error;
            }
        })().finally(() => this.recovering.delete(pairId));
        this.recovering.set(pairId, operation);
        return operation;
    }
    async spawnReview(config) {
        await this.spawnController(config, "docker-review-runner");
        return { pairId: config.pairId, primaryId: config.agents[0].id, secondaryId: config.agents[1].id };
    }
    async spawnRunner(config) {
        if (config.awaitStartup)
            await this.spawnStartupController(config);
        else
            await this.spawnController(config, "agent-runner");
        return { id: config.id };
    }
    async spawnStartupController(config) {
        await new Promise((resolvePromise, reject) => {
            const child = spawn(process.execPath, [this.options.entry, "agent-runner"], { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore", "ipc"] });
            let registered = false, settled = false;
            let timer = setTimeout(() => { child.kill(); finish(new Error("Runner registration timed out. Check the server connection.")); }, STARTUP_TIMEOUT_MS);
            const finish = (error) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                if (child.connected)
                    child.disconnect();
                child.unref();
                error ? reject(error) : resolvePromise();
            };
            child.once("error", finish);
            child.stdin.once("error", finish);
            child.once("exit", () => finish(registered ? new Error("Harness exited during startup.") : new Error("Runner exited before registration.")));
            child.on("message", (message) => {
                if (!message || typeof message !== "object" || !("type" in message) || typeof message.type !== "string")
                    return;
                if (message.type === "runner.ready" && !registered) {
                    registered = true;
                    clearTimeout(timer);
                    timer = setTimeout(() => finish(), HANDSHAKE_TIMEOUT_MS);
                }
                else if (message.type === "runner.started")
                    finish();
                else if (message.type === "runner.error" || message.type === "runner.startup_error") {
                    const error = "error" in message && typeof message.error === "string" ? message.error : "Harness startup failed.";
                    finish(new Error(error));
                }
            });
            child.once("spawn", () => { child.stdin.end(JSON.stringify(config)); });
        });
    }
    async spawnController(config, command) {
        await new Promise((resolvePromise, reject) => {
            // The runner has no stdout/stderr pipe to its parent, and owns the harness pipes itself.
            const child = spawn(process.execPath, [this.options.entry, command], { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore", "ipc"] });
            const timer = setTimeout(() => { child.kill(); reject(new Error("Runner registration timed out. Check the server connection.")); }, STARTUP_TIMEOUT_MS);
            const fail = (error) => { clearTimeout(timer); if (child.connected)
                child.disconnect(); child.unref(); reject(error); };
            child.once("error", fail);
            child.stdin.once("error", fail);
            child.once("exit", () => fail(new Error("Runner exited before registration.")));
            child.once("message", (message) => {
                clearTimeout(timer);
                if (child.connected)
                    child.disconnect();
                child.unref();
                message.type === "runner.ready" ? resolvePromise() : reject(new Error(message.error ?? "Runner registration failed."));
            });
            child.once("spawn", () => { child.stdin.end(JSON.stringify(config)); });
        });
    }
    /** Closing/updating a worker deliberately leaves its independently connected runners alive. */
    close() { return this.closed ??= this.shutdown(); }
    closed;
    async shutdown() {
        this.closing = true;
        this.probes.abort();
        this.options.updater?.close();
        const disconnected = this.client.close();
        await this.startup?.catch(() => { });
        if (this.inventoryTimer)
            clearInterval(this.inventoryTimer);
        if (this.leaseTimer)
            clearInterval(this.leaseTimer);
        await Promise.all([disconnected, this.models.close(), this.reviewerBuild?.cancel(), this.reviewQuery?.task.catch(() => { })]);
        await this.inventory?.catch(() => { });
        await this.discovering;
        await Promise.allSettled([...this.recovering.values()]);
        await this.leaseTask;
        await this.profileEdits;
        if (this.store) {
            const registry = this.store.registry;
            await registry.change(() => { if (registry.get("meta", "worker-lease")?.owner === this.owner)
                registry.remove("meta", "worker-lease"); });
            await this.store.close();
        }
    }
}
//# sourceMappingURL=worker.js.map