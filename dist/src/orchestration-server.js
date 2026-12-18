import { CONTROL_TIMEOUT_MS } from "./timeouts.js";
import { randomUUID, createHash } from "node:crypto";
import { WebSocket } from "ws";
import { agentName, fields, text, RoomError, identityFor } from "./room-protocol.js";
import { launchSpec, modelCatalog } from "./orchestration-protocol.js";
import { parseBuild, parseUpdate } from "./update-types.js";
import { UpdateFleet } from "./update-fleet.js";
import { discoveredSession } from "./plugin-presence.js";
import { reviewProfileInput, profileTransportSafe, reviewProfilePatch, parseReviewProfileSettings } from "./review-profile.js";
import { workflowText } from "./review-workflow.js";
import { retiredDaybreakAlias } from "./reviewer-options.js";
const uuid = (value) => { const id = text(value, "ID", 64); if (!/^[a-f0-9-]{36}$/.test(id))
    throw new Error("Invalid ID."); return id; };
/** Authenticated control plane. Room messages never pass through this broker. */
export class OrchestrationServer {
    send;
    store;
    hooks;
    get runningAgentCount() { return [...this.agents.values()].filter(agent => agent.online && !["stopped", "failed"].includes(agent.state)).length; }
    peers = new Map();
    workers = new Map();
    runners = new Map();
    machines = new Map();
    agents = new Map();
    runnerOwners = new Map();
    // Only authenticated web actions write assignments. Worker inventory and runner
    // publications are observations, never authorization to mint room credentials.
    roomAssignments = new Map();
    forgotten = new Set();
    archived = new Set();
    resuming = new Set();
    discovered = new Map();
    discoveryTimer;
    legacyRemoval = new WeakSet();
    async stopLegacyRunner(peer) {
        try {
            await this.dispatch(peer, "stop", {});
            await this.dispatch(peer, "dispose", {});
        }
        catch {
            peer.socket.terminate();
        }
    }
    async forget(id) {
        const machineId = this.agents.get(id)?.machineId;
        await this.store?.change(() => { this.store.put("removal", id, { kind: "forgotten", machineId }); this.store.remove("agent", id); });
        this.forgotten.add(id);
        if (this.forgotten.size > 10000)
            this.forgotten.delete(this.forgotten.values().next().value);
        this.agents.delete(id);
        this.changed();
    }
    browsers = new Map();
    pending = new Map();
    updates;
    constructor(send, updater, store, hooks) {
        this.send = send;
        this.store = store;
        this.hooks = hooks;
        this.discoveryTimer = setInterval(() => { let changed = false; for (const [id, value] of this.discovered)
            if (Date.now() - value.at > 120000) {
                this.discovered.delete(id);
                changed = true;
            } if (changed)
            this.changed(); }, 15000);
        this.discoveryTimer.unref();
        for (const [id, machine] of store?.all("machine") ?? [])
            this.machines.set(id, { ...machine, online: false });
        for (const [id, agent] of store?.all("agent") ?? [])
            this.agents.set(id, { ...agent, online: false, state: "stopped" });
        for (const [id, owner] of store?.all("owner") ?? [])
            this.runnerOwners.set(id, owner);
        for (const [id, assignment] of store?.all("room-assignment") ?? [])
            this.roomAssignments.set(id, assignment);
        for (const [id, removal] of store?.all("removal") ?? [])
            (removal.kind === "archived" ? this.archived : this.forgotten).add(id);
        if (updater) {
            this.updates = new UpdateFleet(updater, () => [...this.machines.values()], (id, target) => this.dispatch(this.workers.get(id), "update", { target }));
            this.updates.onChange(() => this.changed());
        }
    }
    save(kind, id, value) {
        if (kind === "machine") {
            const { models: _catalogs, ...metadata } = value;
            value = metadata;
        }
        return this.store?.change(() => this.store.put(kind, id, value)) ?? Promise.resolve();
    }
    async disableRoomAccess(id) {
        const previous = this.roomAssignments.get(id);
        if (previous) {
            const disabled = { ...previous, active: false, generation: randomUUID() };
            this.roomAssignments.set(id, disabled);
            await Promise.all([this.save("room-assignment", id, disabled), this.hooks?.revokeRoomCredentials(id)]);
        }
        else
            await this.hooks?.revokeRoomCredentials(id);
    }
    resumeRoom(agent) {
        const assignment = this.roomAssignments.get(agent.id);
        return assignment ? assignment.roomId : this.hooks?.room(agent.roomId, agent.room)?.id ?? agent.room;
    }
    async assignRoomAccess(agentId, machineId, room, name) {
        // Install a new generation before any await, so Stop wins against pending issuance.
        const assignment = { agentId, machineId, roomId: "", name, active: false, generation: randomUUID() };
        this.roomAssignments.set(agentId, assignment);
        await this.hooks?.revokeRoomCredentials(agentId);
        const target = room && this.hooks ? await this.hooks.ensureRoom(room) : undefined;
        if (this.roomAssignments.get(agentId) !== assignment)
            throw new Error("Agent room assignment changed during the operation.");
        assignment.roomId = target?.id ?? "";
        assignment.active = !!target;
        await this.save("room-assignment", agentId, assignment);
    }
    isWorker(socket) { return !!socket && this.peers.get(socket)?.kind === "worker"; }
    changed() { for (const socket of this.browsers.keys())
        this.send(socket, { event: "control.changed", data: {} }); }
    online(peer) { return peer?.socket.readyState === WebSocket.OPEN; }
    dispatch(peer, method, params) {
        if (!peer || !this.online(peer))
            throw new Error("Machine or agent is offline.");
        if (this.pending.size >= 256)
            throw new Error("Too many pending control requests.");
        const id = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Control request timed out; acceptance is unknown. Check the agent before retrying.")); }, CONTROL_TIMEOUT_MS);
            this.pending.set(id, { socket: peer.socket, resolve, reject, timer });
            this.send(peer.socket, { event: "control.command", data: { id, method, params } });
        });
    }
    agent(input) {
        const value = fields(input, ["name", "harness", "repository", "folder", "ref", "model", "effort", "room", "prompt", "terminal", "review", "id", "machineId", "machineName", "state", "online", "createdAt", "error", "canResume", "persistent", "archived", "identityId", "roomId", "sharedWorkspace"]);
        const { id, machineId, machineName, state, createdAt, error, online, canResume, persistent, archived, identityId, roomId, sharedWorkspace, ...spec } = value;
        for (const flag of [persistent, archived])
            if (flag !== undefined && typeof flag !== "boolean")
                throw new Error("Invalid persistence flag.");
        if (canResume !== undefined && typeof canResume !== "boolean")
            throw new Error("Invalid resume capability.");
        if (sharedWorkspace !== undefined && (typeof sharedWorkspace !== "string" || sharedWorkspace.length > 4096 || /[\x00-\x1f]/.test(sharedWorkspace) || !(/^[A-Za-z]:[\\/]/.test(sharedWorkspace) || sharedWorkspace.startsWith("/") || /^\\\\[^\\]+\\[^\\]+/.test(sharedWorkspace))))
            throw new Error("Invalid shared workspace path.");
        if (!["preparing", "starting", "idle", "busy", "stopped", "failed"].includes(state) || !Number.isFinite(createdAt))
            throw new Error("Invalid agent state.");
        const previous = this.agents.get(String(id)), priorRoom = previous?.roomId && this.hooks?.room(previous.roomId);
        const reference = typeof roomId === "string" ? roomId : priorRoom && (previous?.room === spec.room || priorRoom.aliases?.some(name => name.toLowerCase() === String(spec.room).toLowerCase())) ? priorRoom.id : undefined;
        const room = this.hooks?.room(reference, typeof spec.room === "string" ? spec.room : undefined);
        return { ...launchSpec(spec), id: uuid(id), machineId: uuid(machineId), machineName: text(machineName, "machine name", 100), state: state, createdAt: createdAt,
            room: room?.name ?? (typeof spec.room === "string" ? spec.room : ""), ...(room ? { roomId: room.id } : {}), ...(typeof sharedWorkspace === "string" ? { sharedWorkspace } : {}), online: true, ...(persistent !== undefined ? { persistent: persistent } : {}), ...(archived !== undefined ? { archived: archived } : {}), ...(typeof identityId === "string" ? { identityId: text(identityId, "identity", 100) } : {}), ...(error ? { error: text(error, "error", 2048) } : {}), ...(canResume !== undefined ? { canResume: canResume } : {}) };
    }
    async request(socket, browser, method, params, identity) {
        if (method === "control.worker" || method === "control.runner") {
            if (browser)
                throw new Error("Worker registration requires a native connection.");
            const kind = method === "control.worker" ? "worker" : "runner";
            const existing = this.peers.get(socket);
            const args = fields(params, [kind === "worker" ? "machine" : "agent"]);
            if (kind === "worker") {
                const machine = fields(args.machine, ["id", "name", "platform", "harnesses", "online", "terminal", "build", "updater", "update"]);
                if (machine.terminal !== undefined && !["window", "tmux", "none"].includes(String(machine.terminal)))
                    throw new Error("Invalid terminal capability.");
                const id = uuid(machine.id);
                if (existing && (existing.kind !== kind || existing.id !== id))
                    throw new Error("Connection already registered.");
                if (!Array.isArray(machine.harnesses) || machine.harnesses.some(h => !["omp", "codex", "claude", "pi"].includes(String(h))))
                    throw new Error("Invalid harness list.");
                if (machine.updater !== undefined && typeof machine.updater !== "boolean")
                    throw new Error("Invalid updater capability.");
                const metadata = { ...(machine.build !== undefined ? { build: parseBuild(machine.build) } : {}),
                    ...(machine.update !== undefined ? { update: parseUpdate(machine.update) } : {}), ...(machine.updater !== undefined ? { updater: machine.updater } : {}) };
                const prior = this.workers.get(id);
                if (prior && prior.socket !== socket && this.online(prior))
                    throw new Error("A worker for this machine is already connected.");
                const peer = { socket, kind, id };
                this.peers.set(socket, peer);
                this.workers.set(id, peer);
                this.machines.set(id, { id, name: text(machine.name, "machine name", 100), platform: text(machine.platform, "platform", 32), harnesses: machine.harnesses, online: true, ...metadata, ...(machine.terminal ? { terminal: machine.terminal } : {}) });
                await this.save("machine", id, this.machines.get(id));
            }
            else {
                const agent = this.agent(args.agent);
                if (agent.name !== identity.name)
                    throw new Error("Runner name must match its authenticated room identity.");
                const owner = this.runnerOwners.get(agent.id);
                if (owner && owner !== identity.id)
                    throw new Error("This agent ID belongs to another verified identity.");
                if (this.archived.has(agent.id))
                    throw new RoomError("AGENT_ARCHIVED", "This agent is archived. Resume it through the worker.");
                if (this.forgotten.has(agent.id)) {
                    if (agent.canResume === undefined) {
                        // Runners from 0.16 don't understand AGENT_FORGOTTEN. Their existing stop/dispose
                        // commands still let a new server retire them without upgrading a live process.
                        const peer = { socket, kind, id: agent.id };
                        this.peers.set(socket, peer);
                        if (!this.legacyRemoval.has(socket)) {
                            this.legacyRemoval.add(socket);
                            setTimeout(() => { void this.stopLegacyRunner(peer); }, 0).unref();
                        }
                        return { registered: true, removed: true };
                    }
                    throw new RoomError("AGENT_FORGOTTEN", "This agent was removed. Its runner must shut down.");
                }
                if (existing && (existing.kind !== kind || existing.id !== agent.id))
                    throw new Error("Connection already registered.");
                const prior = this.runners.get(agent.id);
                if (prior && prior.socket !== socket && this.online(prior))
                    throw new Error("Agent runner already connected.");
                const peer = { socket, kind, id: agent.id };
                this.peers.set(socket, peer);
                this.runners.set(agent.id, peer);
                this.agents.set(agent.id, { ...agent, identityId: identity.id });
                this.runnerOwners.set(agent.id, identity.id);
                await this.store?.change(() => { if (agent.persistent)
                    this.store.put("agent", agent.id, this.agents.get(agent.id)); this.store.put("owner", agent.id, identity.id); });
                if (!this.machines.has(agent.machineId))
                    this.machines.set(agent.machineId, { id: agent.machineId, name: agent.machineName, platform: "unknown", harnesses: [], online: false });
            }
            this.changed();
            return { registered: true, capabilities: { rename: true, reviewModel: true, ...(kind === "worker" ? { models: true, folders: true, groupLaunch: true, pi: true, discovery: true, discoveryControl: true, roomCredentials: true, dockerReviews: true, reviewSetup: true, reviewProfiles: true, reviewProfileEdit: true, reviewWildcards: true, reviewMemory: true } : {}) } };
        }
        if (method === "control.room_credential") {
            const peer = this.peers.get(socket);
            if (browser || peer?.kind !== "worker" || this.workers.get(peer.id) !== peer)
                throw new RoomError("FORBIDDEN", "Only the assigned worker can request a reviewer credential.");
            const args = fields(params, ["agentId", "publicKey", "ttlSeconds"]), id = uuid(args.agentId), assignment = this.roomAssignments.get(id);
            if (!assignment?.active || assignment.machineId !== peer.id || !assignment.roomId || this.archived.has(id) || this.forgotten.has(id))
                throw new RoomError("FORBIDDEN", "No active room assignment exists for this job on this worker.");
            const reviewer = identityFor(text(args.publicKey, "public key", 100));
            if (!this.hooks)
                throw new Error("Room credentials are unavailable.");
            const credential = await this.hooks.issueRoomCredential({ agentId: id, machineId: peer.id, roomId: assignment.roomId, identityId: reviewer.id, name: assignment.name }, args.ttlSeconds);
            if (this.roomAssignments.get(id) !== assignment || !assignment.active || this.workers.get(peer.id) !== peer) {
                await this.hooks.revokeRoomCredentials(id);
                throw new RoomError("FORBIDDEN", "The job assignment changed while issuing its credential.");
            }
            return credential;
        }
        if (method === "control.discovered") {
            const peer = this.peers.get(socket);
            if (browser || peer?.kind !== "worker")
                throw new Error("Only a registered worker can report discovered sessions.");
            const args = fields(params, ["sessions"]);
            if (!Array.isArray(args.sessions) || args.sessions.length > 128)
                throw new Error("Invalid discovered-session list.");
            const machine = this.machines.get(peer.id);
            const keys = new Map();
            const agents = args.sessions.map(input => {
                const session = discoveredSession(input), digest = createHash("sha256").update(`external\0${session.key}`).digest("hex").slice(0, 32);
                const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20)}`;
                keys.set(id, session.key);
                return { id, name: session.identityId && this.hooks?.identity(session.identityId)?.name || session.name, harness: session.harness, ...(session.identityId ? { identityId: session.identityId } : {}), canRename: session.canRename === true || !!(session.identityId && this.hooks?.identity(session.identityId)),
                    machineId: peer.id, machineName: machine.name, state: "running", online: true, createdAt: session.createdAt, room: "", canResume: false, external: { pid: session.pid, ...(session.workspace ? { workspace: session.workspace } : {}), ...(session.interactive && ["pi", "omp"].includes(session.harness) ? { interactive: true } : {}) } };
            });
            const previous = this.discovered.get(peer.id);
            this.discovered.set(peer.id, { at: Date.now(), agents, keys });
            if (JSON.stringify(previous?.agents) !== JSON.stringify(agents))
                this.changed();
            return {};
        }
        if (method === "control.features") {
            const peer = this.peers.get(socket);
            if (browser || !peer)
                throw new Error("Only a registered native peer can report features.");
            const args = fields(params, peer.kind === "runner" ? ["rename", "reviewModel"] : ["folders", "groupLaunch", "pi", "rename", "dockerReviews", "reviewSetup", "reviewProfiles", "reviewProfileEdit", "reviewWildcards", "reviewMemoryMiB", "reviewModel"]);
            if (!Object.values(args).length || Object.entries(args).some(([key, value]) => !["dockerReviews", "reviewMemoryMiB"].includes(key) && value !== true))
                throw new Error("Invalid capability.");
            if (args.reviewMemoryMiB !== undefined && (!Number.isInteger(args.reviewMemoryMiB) || Number(args.reviewMemoryMiB) < 2048 || Number(args.reviewMemoryMiB) > 65536))
                throw new Error("Invalid reviewer memory ceiling.");
            if (args.rename)
                peer.rename = true;
            if (args.reviewModel)
                peer.reviewModel = true;
            if (peer.kind === "worker") {
                const machine = this.machines.get(peer.id);
                if (args.folders)
                    machine.folders = true;
                if (args.groupLaunch)
                    machine.groupLaunch = true;
                if (args.rename)
                    machine.rename = true;
                if (args.pi && !machine.harnesses.includes("pi"))
                    machine.harnesses.push("pi");
                if (args.reviewSetup)
                    machine.reviewSetup = true;
                if (args.reviewProfiles)
                    machine.reviewProfiles = true;
                if (args.reviewProfileEdit)
                    machine.reviewProfileEdit = true;
                if (args.reviewWildcards)
                    machine.reviewWildcards = true;
                if (args.reviewMemoryMiB !== undefined)
                    machine.reviewMemoryMiB = Number(args.reviewMemoryMiB);
                if (args.dockerReviews !== undefined) {
                    if (!Array.isArray(args.dockerReviews) || args.dockerReviews.length > 8)
                        throw new Error("Invalid Docker review profiles.");
                    machine.dockerReviews = args.dockerReviews.map(row => { const v = fields(row, ["id", "label", "ready"]); if (typeof v.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(v.id) || v.ready !== undefined && typeof v.ready !== "boolean")
                        throw new Error("Invalid Docker profile ID or readiness."); return { id: v.id, label: text(v.label, "Docker profile label", 100), ...(v.ready !== undefined ? { ready: v.ready } : {}) }; });
                    if (new Set(machine.dockerReviews.map(profile => profile.id)).size !== machine.dockerReviews.length)
                        throw new Error("Duplicate Docker profile IDs.");
                }
                await this.save("machine", peer.id, machine);
            }
            this.changed();
            return {};
        }
        if (method === "control.models") {
            const peer = this.peers.get(socket);
            if (browser || peer?.kind !== "worker")
                throw new Error("Only a registered worker can report models.");
            const args = fields(params, ["harness", "catalog"]), machine = this.machines.get(peer.id);
            if (!machine.harnesses.includes(args.harness))
                throw new Error("Harness is not available on this machine.");
            const catalog = modelCatalog(args.catalog);
            machine.models = { ...machine.models, [args.harness]: catalog };
            this.changed();
            return {};
        }
        if (method === "control.inventory") {
            const peer = this.peers.get(socket);
            if (browser || peer?.kind !== "worker")
                throw new Error("Only a registered worker can report saved sessions.");
            const args = fields(params, ["agents"]);
            if (!Array.isArray(args.agents) || args.agents.length > 30)
                throw new Error("Invalid saved-agent inventory.");
            const roomUpdates = [];
            const archived = [], errors = [];
            for (const value of args.agents) {
                try {
                    const agent = this.agent(value);
                    if (agent.roomId && (value.room !== agent.room || value.roomId !== agent.roomId))
                        roomUpdates.push({ id: agent.id, roomId: agent.roomId, room: agent.room });
                    if (agent.machineId !== peer.id || agent.persistent !== true)
                        throw new Error("Invalid saved-agent machine.");
                    if (this.agents.has(agent.id) && this.agents.get(agent.id).machineId !== peer.id)
                        throw new Error("Agent belongs to a different machine.");
                    if (this.forgotten.has(agent.id)) {
                        archived.push(agent.id);
                        continue;
                    }
                    if (this.resuming.has(agent.id))
                        continue;
                    if (this.online(this.runners.get(agent.id)) && !this.archived.has(agent.id))
                        continue;
                    if (this.archived.has(agent.id) || agent.archived) {
                        archived.push(agent.id);
                        this.archived.add(agent.id);
                        agent.archived = true;
                        agent.state = "stopped";
                        await this.save("removal", agent.id, { kind: "archived", machineId: peer.id });
                    }
                    if (this.resuming.has(agent.id) || this.online(this.runners.get(agent.id)) && !this.archived.has(agent.id)) {
                        const index = archived.indexOf(agent.id);
                        if (index >= 0)
                            archived.splice(index, 1);
                        continue;
                    }
                    if (!this.online(this.runners.get(agent.id)) || agent.archived) {
                        this.agents.set(agent.id, { ...agent, online: false });
                        await this.save("agent", agent.id, this.agents.get(agent.id));
                    }
                }
                catch (error) {
                    errors.push({ id: typeof value?.id === "string" ? value.id.slice(0, 64) : "unknown", message: error instanceof Error ? error.message : "Invalid saved agent." });
                }
            }
            this.machines.get(peer.id).persistent = true;
            await this.save("machine", peer.id, this.machines.get(peer.id));
            this.changed();
            return { archived, errors, roomUpdates };
        }
        if (method === "control.worker_update") {
            const peer = this.peers.get(socket);
            if (browser || peer?.kind !== "worker")
                throw new Error("Only a registered worker can report update status.");
            const args = fields(params, ["update"]);
            this.machines.get(peer.id).update = parseUpdate(args.update);
            this.changed();
            return { accepted: true };
        }
        if (method === "control.reply") {
            const args = fields(params, ["id", "result", "error"]), id = text(args.id, "command ID", 64), pending = this.pending.get(id);
            if (!this.peers.has(socket) || !pending || pending.socket !== socket)
                throw new Error("Unknown control command.");
            clearTimeout(pending.timer);
            this.pending.delete(id);
            if (args.error)
                pending.reject(new Error(text(args.error, "error", 2048)));
            else
                pending.resolve(args.result);
            return {};
        }
        if (method === "control.publish") {
            const peer = this.peers.get(socket);
            if (peer?.kind !== "runner")
                throw new Error("Only an agent runner can publish output.");
            if (this.forgotten.has(peer.id) || this.archived.has(peer.id))
                return { removed: true };
            const args = fields(params, ["agent", "events"]), agent = this.agent(args.agent);
            if (agent.id !== peer.id || agent.machineId !== this.agents.get(peer.id)?.machineId || agent.name !== identity.name)
                throw new Error("Invalid runner identity.");
            if (!Array.isArray(args.events) || args.events.length > 30)
                throw new Error("Invalid event batch.");
            const events = args.events.map(value => {
                const event = fields(value, ["seq", "at", "kind", "text"]);
                if (!Number.isSafeInteger(event.seq) || event.seq < 1 || !Number.isFinite(event.at))
                    throw new Error("Invalid output event.");
                return { seq: event.seq, at: event.at, kind: text(event.kind, "event kind", 64), text: typeof event.text === "string" && event.text.length <= 8192 ? event.text : text(event.text, "event text", 8192) };
            });
            const previous = this.agents.get(peer.id);
            if (["stopped", "failed"].includes(agent.state) && !["stopped", "failed"].includes(previous.state))
                await this.disableRoomAccess(agent.id);
            this.agents.set(peer.id, { ...agent, identityId: identity.id });
            if (previous.name !== agent.name || previous.roomId !== agent.roomId || previous.state !== agent.state || previous.room !== agent.room || previous.error !== agent.error || previous.canResume !== agent.canResume) {
                if (agent.persistent)
                    await this.save("agent", peer.id, this.agents.get(peer.id));
                this.changed();
            }
            if (events.length)
                for (const [watcher, watching] of this.browsers)
                    if (watching === peer.id)
                        this.send(watcher, { event: "control.output", data: { agentId: peer.id, events } });
            return {};
        }
        if (!browser)
            throw new Error("Orchestration controls are available through the authenticated web panel.");
        if (method === "control.review_profile_settings") {
            const args = fields(params, ["machineId", "profileId", "patch", "version"]), machine = this.machines.get(uuid(args.machineId)), peer = this.workers.get(String(args.machineId));
            if (!machine?.online || !machine.reviewProfileEdit || !peer)
                throw new Error("Choose an online worker with profile editing support.");
            const safe = (ws) => profileTransportSafe(ws._socket);
            if (!safe(socket) || !safe(peer.socket))
                throw new Error("Profile credentials require HTTPS or a loopback connection on both hops.");
            if (typeof args.profileId !== "string" || !machine.dockerReviews?.some(profile => profile.id === args.profileId))
                throw new Error("Unknown review profile.");
            if (args.patch !== undefined && (!Number.isSafeInteger(args.version) || Number(args.version) < 1))
                throw new Error("Reopen the profile before saving.");
            if (!machine.reviewWildcards && args.patch && typeof args.patch === "object" && Array.isArray(args.patch.domains) && (args.patch.domains).some(rule => typeof rule === "string" && rule.startsWith("*.")))
                throw new Error("Update this worker before using wildcard domains.");
            const result = parseReviewProfileSettings(await this.dispatch(peer, "review_profile_settings", { profileId: args.profileId, ...(args.patch !== undefined ? { patch: reviewProfilePatch(args.patch), version: args.version } : {}) }));
            if (result.id !== args.profileId)
                throw new Error("Invalid profile response.");
            if (args.patch !== undefined) {
                machine.dockerReviews.find(row => row.id === result.id).label = result.label;
                await this.save("machine", machine.id, machine);
                this.changed();
            }
            return result;
        }
        if (method === "control.review_profile") {
            const args = fields(params, ["machineId", "profile"]), machine = this.machines.get(uuid(args.machineId)), peer = this.workers.get(String(args.machineId));
            if (!machine?.online || !machine.reviewProfiles || !peer)
                throw new Error("Choose an online worker with profile creation support.");
            // Check real transport addresses, never forwarded headers. Both hops carry secrets.
            const safe = (ws) => profileTransportSafe(ws._socket);
            if (!safe(socket) || !safe(peer.socket))
                throw new Error("Profile credentials require HTTPS or a loopback connection on both hops.");
            const input = reviewProfileInput(args.profile);
            if (!machine.reviewWildcards && input.domains?.some(rule => rule.startsWith("*.")))
                throw new Error("Update this worker before using wildcard domains.");
            const result = fields(await this.dispatch(peer, "review_profile", input), ["id", "label", "ready"]);
            if (typeof result.id !== "string" || !/^review-[a-f0-9-]{36}$/.test(result.id) || typeof result.ready !== "boolean")
                throw new Error("Invalid saved profile response.");
            const profile = { id: result.id, label: text(result.label, "profile label", 100), ready: result.ready };
            machine.dockerReviews = [...(machine.dockerReviews ?? []).filter(row => row.id !== profile.id), profile];
            await this.save("machine", machine.id, machine);
            this.changed();
            return profile;
        }
        if (method === "control.review_build" || method === "control.review_models") {
            const args = fields(params, ["machineId", "profile", "action"]), machine = this.machines.get(uuid(args.machineId));
            if (!machine?.online || !machine.reviewSetup)
                throw new Error("Choose an online worker with reviewer setup support.");
            if (method === "control.review_models" || args.action === "start")
                if (!machine.dockerReviews?.some(profile => profile.id === args.profile))
                    throw new Error("Choose a configured reviewer profile.");
            if (method === "control.review_build" && !["start", "status", "cancel"].includes(String(args.action)))
                throw new Error("Invalid image build action.");
            return this.dispatch(this.workers.get(machine.id), method === "control.review_build" ? "review_build" : "review_models", { ...(args.action !== undefined ? { action: args.action } : {}), ...(args.profile !== undefined ? { profile: args.profile } : {}) });
        }
        if (method === "control.folders") {
            const args = fields(params, ["machineId", "path", "cursor"]), machine = this.machines.get(uuid(args.machineId));
            if (!machine?.online || !machine.folders)
                throw new Error("Update this worker to browse or use existing folders.");
            if (args.path !== undefined)
                text(args.path, "folder path", 4096);
            if (args.cursor !== undefined)
                text(args.cursor, "folder cursor", 255);
            return this.dispatch(this.workers.get(machine.id), "folders", { ...(args.path !== undefined ? { path: args.path } : {}), ...(args.cursor !== undefined ? { cursor: args.cursor } : {}) });
        }
        if (method === "control.models.refresh") {
            const args = fields(params, ["machineId", "harness"]), machine = this.machines.get(uuid(args.machineId));
            if (!machine?.online || !machine.harnesses.includes(args.harness))
                throw new Error("Choose an online machine with this harness.");
            return this.dispatch(this.workers.get(machine.id), "models", { harness: args.harness });
        }
        if (method === "control.list") {
            fields(params, []);
            if (!this.browsers.has(socket))
                this.browsers.set(socket, undefined);
            // Catalogs can contain hundreds of models. Fetch the selected catalog separately.
            const machines = [...this.machines.values()].map(machine => ({ ...machine, ...(machine.models ? { models: Object.fromEntries(Object.entries(machine.models).map(([harness, catalog]) => [harness, { ...catalog, models: [] }])) } : {}) }));
            const external = new Map();
            for (const value of this.discovered.values())
                for (const agent of value.agents)
                    if (!this.agents.has(agent.id) && !external.has(agent.id))
                        external.set(agent.id, agent);
            return { machines, agents: [...this.agents.values()].map(agent => ({ ...agent, canRename: this.online(this.runners.get(agent.id)) ? !!this.runners.get(agent.id)?.rename : !!agent.persistent && this.online(this.workers.get(agent.machineId)) && !!this.machines.get(agent.machineId)?.rename })).concat([...external.values()]), ...(this.updates ? { updates: this.updates.state } : {}) };
        }
        if (method === "control.models.list") {
            const args = fields(params, ["machineId", "harness"]), machine = this.machines.get(uuid(args.machineId));
            if (!machine || !machine.harnesses.includes(args.harness))
                throw new Error("Unknown machine or harness.");
            return machine.models?.[args.harness] ?? { models: [], at: 0 };
        }
        if (method === "control.updates.check" || method === "control.updates.start") {
            fields(params, []);
            if (!this.updates)
                throw new Error("Automatic updates require a supervised Sideband server. Install the latest CLI manually once.");
            return method === "control.updates.check" ? this.updates.check() : this.updates.start();
        }
        if (method === "control.claude_trust") {
            const args = fields(params, ["machineId", "confirm"]);
            if (args.confirm !== true)
                throw new Error("Confirm trusting this machine's Sideband workspace root first.");
            const machine = this.machines.get(uuid(args.machineId));
            if (!machine?.online || !machine.harnesses.includes("claude"))
                throw new Error("Select an online machine with Claude installed.");
            return this.dispatch(this.workers.get(machine.id), "claude-trust", {});
        }
        if (method === "control.launch") {
            const { machineId, ...specInput } = fields(params, ["machineId", "name", "harness", "repository", "folder", "ref", "model", "effort", "room", "prompt", "terminal"]);
            const machine = this.machines.get(uuid(machineId));
            if (!machine?.online)
                throw new Error("Select an online machine.");
            const spec = launchSpec(specInput);
            if (!machine.harnesses.includes(spec.harness))
                throw new Error("This harness is not available on that machine.");
            if (spec.folder && !machine.folders)
                throw new Error("Update this worker to launch in an existing folder.");
            if (spec.terminal && (!machine.terminal || machine.terminal === "none"))
                throw new Error("This worker cannot open a terminal. Update it, add a terminal launcher, or choose Background mode.");
            if (spec.terminal && spec.harness === "claude" && machine.platform !== "win32" && machine.terminal !== "tmux")
                throw new Error("Native Claude input requires Windows or tmux. Choose Background mode.");
            const id = randomUUID();
            await this.assignRoomAccess(id, machine.id, spec.room ?? "", spec.name);
            try {
                await this.dispatch(this.workers.get(machine.id), "launch", { id, spec });
            }
            catch (error) {
                await this.disableRoomAccess(id);
                throw error;
            }
            return { id };
        }
        if (method === "control.launch_group") {
            const args = fields(params, ["machineId", "groupId", "repository", "folder", "ref", "room", "agents"]), machine = this.machines.get(uuid(args.machineId));
            if (!machine?.online || !machine.groupLaunch)
                throw new Error("Choose an online machine with current shared-workspace launch support.");
            if (!Array.isArray(args.agents) || args.agents.length < (args.groupId === undefined ? 2 : 1) || args.agents.length > 8)
                throw new Error("Choose between 2 and 8 agents.");
            const groupId = args.groupId === undefined ? randomUUID() : uuid(args.groupId);
            const environment = { ...(args.repository !== undefined ? { repository: args.repository } : {}), ...(args.folder !== undefined ? { folder: args.folder } : {}), ...(args.ref !== undefined ? { ref: args.ref } : {}), ...(args.room !== undefined ? { room: args.room } : {}) };
            const rows = args.agents.map(value => {
                const input = fields(value, ["name", "harness", "model", "effort", "prompt", "terminal"]);
                const spec = launchSpec({ ...environment, ...input });
                if (!machine.harnesses.includes(spec.harness))
                    throw new Error(`${spec.harness} is not available on this machine.`);
                if (spec.folder && !machine.folders)
                    throw new Error("Update this worker to launch in an existing folder.");
                if (spec.terminal && (!machine.terminal || machine.terminal === "none"))
                    throw new Error("This worker cannot open a terminal.");
                if (spec.terminal && spec.harness === "claude" && machine.platform !== "win32" && machine.terminal !== "tmux")
                    throw new Error("Native Claude input requires Windows or tmux.");
                return { id: randomUUID(), spec };
            });
            if (new Set(rows.map(row => row.spec.name.toLowerCase())).size !== rows.length)
                throw new Error("Agent names in one launch must be distinct.");
            try {
                for (const row of rows)
                    await this.assignRoomAccess(row.id, machine.id, row.spec.room ?? "", row.spec.name);
                const response = fields(await this.dispatch(this.workers.get(machine.id), "launch_group", { groupId, agents: rows }), ["groupId", "results"]);
                if (response.groupId !== groupId || !Array.isArray(response.results) || response.results.length !== rows.length)
                    throw new Error("Invalid shared-workspace launch response.");
                const results = response.results.map(value => fields(value, ["id", "error"]));
                const launched = [], failed = [];
                for (const row of rows) {
                    const result = results.find(value => value.id === row.id);
                    if (!result || result.error !== undefined && typeof result.error !== "string")
                        throw new Error("Invalid shared-workspace agent result.");
                    if (result.error) {
                        await this.disableRoomAccess(row.id);
                        failed.push({ name: row.spec.name, harness: row.spec.harness, error: result.error.slice(0, 2048) });
                    }
                    else
                        launched.push({ id: row.id, name: row.spec.name, harness: row.spec.harness });
                }
                return { groupId, launched, failed };
            }
            catch (error) {
                for (const row of rows)
                    if (!this.agents.has(row.id))
                        await this.disableRoomAccess(row.id);
                throw error;
            }
        }
        if (method === "control.review_workflow") {
            const args = fields(params, ["agentId", "text", "version"]), agent = this.agents.get(uuid(args.agentId));
            if (!agent?.review)
                throw new Error("Choose a reviewer pair.");
            if (!this.machines.get(agent.machineId)?.reviewSetup)
                throw new Error("Update this worker for workflow editing.");
            if (args.text !== undefined) {
                workflowText(args.text);
                if (!Number.isSafeInteger(args.version) || args.version < 1)
                    throw new Error("Reload the workflow before saving.");
            }
            return this.dispatch(this.workers.get(agent.machineId), "review_workflow", { pairId: agent.review.pairId, ...(args.text !== undefined ? { text: args.text, version: args.version } : {}) });
        }
        if (method === "control.launch_review") {
            const args = fields(params, ["machineId", "profile", "name", "room", "repository", "workflow", "prompt", "primaryModel", "secondaryModel"]), machine = this.machines.get(uuid(args.machineId));
            if (args.workflow !== undefined)
                workflowText(args.workflow);
            if (args.workflow !== undefined && !machine?.reviewSetup)
                throw new Error("Update this worker for per-pair workflows.");
            if (!machine?.online || !machine.dockerReviews?.some(profile => profile.id === args.profile))
                throw new Error("Choose an online machine with a configured Docker review profile.");
            if (machine.dockerReviews.find(profile => profile.id === args.profile)?.ready === false)
                throw new Error("Build the reviewer image on this worker before launching.");
            const name = agentName(args.name);
            if (!name || name.length > 50)
                throw new Error("Choose a review-pair name of at most 50 characters.");
            const room = text(args.room, "review room", 100), pairId = randomUUID(), primaryId = randomUUID(), secondaryId = randomUUID();
            const agents = ["primary", "secondary"].map(role => {
                const id = role === "primary" ? primaryId : secondaryId, peerId = role === "primary" ? secondaryId : primaryId;
                const spec = launchSpec({ name: `${name}-${role}`, harness: role === "primary" ? "claude" : "omp", repository: args.repository, room, prompt: args.prompt, model: role === "primary" ? args.primaryModel : args.secondaryModel, review: { pairId, profile: args.profile, role, peerId } });
                if (!spec.repository?.startsWith("https://"))
                    throw new Error("Docker reviews require an HTTPS repository URL.");
                const agent = { ...spec, id, machineId: machine.id, machineName: machine.name, state: "preparing", online: false, createdAt: Date.now(), room, persistent: true, canResume: false };
                return { id, spec, agent };
            });
            try {
                for (const row of agents) {
                    await this.assignRoomAccess(row.id, machine.id, room, row.agent.name);
                    row.agent.roomId = this.roomAssignments.get(row.id)?.roomId;
                    this.agents.set(row.id, row.agent);
                    await this.save("agent", row.id, row.agent);
                }
                this.changed();
                await this.dispatch(this.workers.get(machine.id), "launch_review", { pairId, ownerId: identity.id, profile: args.profile, agents: agents.map(({ id, spec }) => ({ id, spec })), ...(args.workflow !== undefined ? { workflow: args.workflow } : {}) });
            }
            catch (error) {
                for (const row of agents) {
                    await this.disableRoomAccess(row.id);
                    this.archived.add(row.id);
                    Object.assign(row.agent, { state: "failed", online: false, archived: true, error: "Docker review launch failed; any existing volumes were preserved." });
                    this.agents.set(row.id, row.agent);
                    await this.save("removal", row.id, { kind: "archived", machineId: machine.id });
                    await this.save("agent", row.id, row.agent);
                }
                this.changed();
                throw error;
            }
            return { pairId, primaryId, secondaryId };
        }
        if (method === "control.room_action") {
            const args = fields(params, ["roomId", "room", "action", "agentIds"]);
            const action = text(args.action, "action", 32);
            if (!["stop", "resume"].includes(action))
                throw new Error("Room groups support only stop and resume.");
            const roomId = args.roomId === undefined ? undefined : text(args.roomId, "room ID", 128);
            if (args.room !== undefined && (typeof args.room !== "string" || args.room.length > 100))
                throw new Error("Invalid room name.");
            if (!roomId && args.room === undefined)
                throw new Error("Choose an agent room.");
            if (action === "stop" && args.agentIds === undefined)
                throw new Error("Stop requires a confirmed agent list.");
            if (args.agentIds !== undefined && (!Array.isArray(args.agentIds) || args.agentIds.length > 1000))
                throw new Error("Invalid confirmed agent list.");
            const confirmed = args.agentIds === undefined ? undefined : new Set(args.agentIds.map(uuid));
            const requestedName = args.room, target = this.hooks?.room(roomId, requestedName || undefined);
            if (roomId && this.hooks && !target)
                throw new Error("Unknown room.");
            const targetId = target?.id ?? roomId, targetName = target?.name ?? requestedName ?? "";
            const matches = [...this.agents.values()].filter(agent => targetId
                ? agent.roomId === targetId || !agent.roomId && agent.room.toLowerCase() === targetName.toLowerCase()
                : !agent.roomId && agent.room.toLowerCase() === targetName.toLowerCase());
            const seen = new Set();
            const units = matches.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).flatMap(agent => {
                const key = agent.review ? `review:${agent.review.pairId}` : `agent:${agent.id}`;
                if (seen.has(key))
                    return [];
                seen.add(key);
                const peer = agent.review ? this.agents.get(agent.review.peerId) : undefined;
                const members = peer && peer.review?.pairId === agent.review?.pairId ? [agent, peer] : [agent];
                return [{ agent, members, item: { ids: members.map(item => item.id), names: members.map(item => item.name) } }];
            });
            const outcomes = new Array(units.length);
            const runnable = [];
            for (let index = 0; index < units.length; index++) {
                const { item, members } = units[index];
                const reason = confirmed && members.every(member => !confirmed.has(member.id)) ? "not confirmed" :
                    members.some(member => member.archived) ? "archived" :
                        action === "stop" && members.every(member => ["stopped", "failed"].includes(member.state)) ? "already stopped" :
                            action === "resume" && members.every(member => !["stopped", "failed"].includes(member.state)) ? "already running" :
                                action === "resume" && members.some(member => member.canResume === false) ? "cannot resume" : undefined;
                if (reason)
                    outcomes[index] = { kind: "skipped", item: { ...item, reason } };
                else
                    runnable.push(index);
            }
            let cursor = 0;
            const run = async () => {
                while (cursor < runnable.length) {
                    const index = runnable[cursor++], { agent, item } = units[index];
                    try {
                        await this.request(socket, true, "control.action", { agentId: agent.id, action }, identity);
                        outcomes[index] = { kind: "succeeded", item };
                    }
                    catch (error) {
                        outcomes[index] = { kind: "failed", item: { ...item, error: error instanceof Error ? error.message : "Action failed." } };
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(action === "resume" ? 2 : 4, runnable.length) }, run));
            return {
                action, room: targetName,
                succeeded: outcomes.filter(row => row?.kind === "succeeded").map(row => row.item),
                skipped: outcomes.filter(row => row?.kind === "skipped").map(row => row.item),
                failed: outcomes.filter(row => row?.kind === "failed").map(row => row.item),
            };
        }
        if (method === "control.watch") {
            const args = fields(params, ["agentId", "after"]);
            if (!args.agentId) {
                this.browsers.set(socket, undefined);
                return { events: [], first: 1, next: 1 };
            }
            const id = uuid(args.agentId);
            if (!this.agents.has(id)) {
                const external = this.external(id);
                if (external) {
                    this.browsers.set(socket, undefined);
                    if (!external.agent.external?.interactive)
                        return { events: [], first: 1, next: 1 };
                    if (args.after !== undefined && (!Number.isSafeInteger(args.after) || args.after < 0))
                        throw new Error("Invalid output position.");
                    return this.dispatch(this.workers.get(external.agent.machineId), "external", { key: external.key, action: "logs", after: args.after ?? 0 });
                }
            }
            if (!this.agents.has(id))
                throw new Error("Unknown agent.");
            this.browsers.set(socket, id);
            if (this.agents.get(id)?.persistent && !this.online(this.runners.get(id)))
                return { events: [], first: 1, next: 1 };
            return this.dispatch(this.runners.get(id), "logs", {});
        }
        if (method === "control.action") {
            const args = fields(params, ["agentId", "action", "text", "room", "name", "model"]), id = uuid(args.agentId);
            let action = text(args.action, "action", 32);
            const agent = this.agents.get(id);
            if (action === "resume_with_model") {
                if (agent?.review?.role !== "secondary" || agent.harness !== "omp")
                    throw new Error("Choose the OMP reviewer to change its model.");
                const model = text(args.model, "model", 256).trim();
                if (!model || /[\x00-\x1f]/.test(model) || retiredDaybreakAlias(model))
                    throw new Error("Choose a current OMP model selector.");
                return this.reviewAction(agent, "resume", model);
            }
            if (!["prompt", "interrupt", "stop", "resume", "room", "dispose", "archive", "rename"].includes(action))
                throw new Error("Unknown agent action.");
            if (action === "prompt")
                text(args.text, "instructions", 16000);
            if (action === "room" && (typeof args.room !== "string" || args.room.length > 100))
                throw new Error("Invalid room name.");
            if (!agent) {
                const external = this.external(id);
                if (external) {
                    if (action === "rename") {
                        const name = agentName(args.name);
                        if (!name)
                            throw new Error("Choose an agent name.");
                        if (!external.agent.canRename)
                            throw new Error("Reload this session plugin, or join a room to rename its Sideband identity.");
                        if (external.agent.identityId && this.hooks?.identity(external.agent.identityId))
                            await this.hooks.renameIdentity(external.agent.identityId, name, identity);
                        else
                            await this.dispatch(this.workers.get(external.agent.machineId), "external", { key: external.key, action: "rename", text: name });
                        for (const value of this.discovered.values())
                            for (const row of value.agents)
                                if (row.id === id)
                                    row.name = name;
                        this.changed();
                        return { renamed: true, name };
                    }
                    if (!external.agent.external?.interactive)
                        throw new Error("This externally started session is view-only. Use its harness terminal for control.");
                    if (action !== "prompt")
                        throw new Error("Use this externally started session's terminal for lifecycle controls.");
                    return this.dispatch(this.workers.get(external.agent.machineId), "external", { key: external.key, action: "prompt", text: args.text });
                }
            }
            if (action === "rename") {
                if (!agent)
                    throw new Error("Unknown agent.");
                const name = agentName(args.name);
                if (!name)
                    throw new Error("Choose an agent name.");
                const oldName = agent.name, runner = this.runners.get(id), worker = this.workers.get(agent.machineId), live = this.online(runner);
                if (live && !runner?.rename || !live && (!agent.persistent || !worker?.rename))
                    throw new Error("Update the agent's runner or worker before renaming it. Archive and resume an older agent to upgrade its runner.");
                await this.dispatch(live ? runner : worker, "rename", { ...(live ? {} : { id }), name });
                const current = this.agents.get(id) ?? agent;
                current.name = name;
                this.agents.set(id, current);
                const assignment = this.roomAssignments.get(id);
                if (assignment) {
                    const renamed = { ...assignment, name };
                    this.roomAssignments.set(id, renamed);
                    await this.save("room-assignment", id, renamed);
                }
                if (current.persistent)
                    await this.save("agent", id, current);
                if (!live && current.identityId)
                    await this.hooks?.rememberName(current.identityId, name);
                if (!live && oldName !== name)
                    this.hooks?.renamed({ kind: "agent", id: current.identityId ?? id, oldName, newName: name }, identity, current.roomId ?? current.room);
                this.changed();
                return { renamed: true, name };
            }
            if (action === "dispose" && agent?.persistent)
                action = "archive";
            if (agent?.review && ["stop", "resume", "archive"].includes(action))
                return this.reviewAction(agent, action);
            if (agent?.review && action === "room")
                throw new Error("Docker reviewers share their launch room. Launch a new pair to select another room.");
            if (agent && ["stop", "archive", "dispose"].includes(action))
                await this.disableRoomAccess(id);
            if (action === "archive") {
                if (!agent?.persistent)
                    throw new Error("Restart this agent with a persistence-enabled runner before archiving it.");
                this.archived.add(id);
                Object.assign(agent, { archived: true, state: "stopped", online: false });
                await this.store?.change(() => { this.store.put("removal", id, { kind: "archived", machineId: agent.machineId }); this.store.put("agent", id, agent); });
                this.changed();
                const runner = this.runners.get(id), worker = this.workers.get(agent.machineId);
                if (this.online(runner))
                    await this.dispatch(runner, "archive", {});
                else if (this.online(worker))
                    await this.dispatch(worker, "archive", { id });
                return { archived: true, workspaceRetained: true };
            }
            if (agent?.persistent && !this.online(this.runners.get(id)) && ["resume", "stop"].includes(action)) {
                if (!this.online(this.workers.get(agent.machineId)))
                    throw new Error("Bring this agent's machine online before resuming or stopping it.");
                if (action === "resume" && !agent.canResume)
                    throw new Error(agent.error ?? "This session cannot be resumed.");
                const wasArchived = agent.archived;
                this.resuming.add(id);
                try {
                    if (action === "resume")
                        await this.assignRoomAccess(id, agent.machineId, this.resumeRoom(agent), this.roomAssignments.get(id)?.name ?? agent.name);
                    if (action === "resume") {
                        this.archived.delete(id);
                        agent.archived = false;
                        await this.store?.change(() => { this.store.remove("removal", id); this.store.put("agent", id, agent); });
                    }
                    const result = await this.dispatch(this.workers.get(agent.machineId), action, { id });
                    this.changed();
                    return result;
                }
                catch (error) {
                    if (action === "resume")
                        await this.disableRoomAccess(id);
                    if (wasArchived && action === "resume" && !this.online(this.runners.get(id))) {
                        this.archived.add(id);
                        Object.assign(agent, { archived: true, online: false, state: "stopped" });
                        this.agents.set(id, agent);
                        await this.store?.change(() => { this.store.put("removal", id, { kind: "archived", machineId: agent.machineId }); this.store.put("agent", id, agent); });
                        this.changed();
                    }
                    throw error;
                }
                finally {
                    this.resuming.delete(id);
                }
            }
            if (action === "dispose" && this.agents.has(id) && !this.online(this.runners.get(id))) {
                await this.forget(id);
                return { removed: true, offline: true, workspaceRetained: true };
            }
            let result;
            try {
                if (agent && ["resume", "room"].includes(action))
                    await this.assignRoomAccess(id, agent.machineId, action === "room" ? args.room : this.resumeRoom(agent), this.roomAssignments.get(id)?.name ?? agent.name);
                result = await this.dispatch(this.runners.get(id), action, { ...(action === "prompt" ? { text: args.text } : {}), ...(action === "room" ? { room: args.room } : {}) });
            }
            catch (error) {
                if (["resume", "room"].includes(action))
                    await this.disableRoomAccess(id);
                throw error;
            }
            if (action === "dispose")
                await this.forget(id);
            return result;
        }
        throw new Error("Unknown orchestration operation.");
    }
    async reviewAction(agent, action, model) {
        const pair = [agent, this.agents.get(agent.review.peerId)];
        if (pair.some(item => !item || item.review?.pairId !== agent.review.pairId || item.machineId !== agent.machineId))
            throw new Error("Both saved reviewer records are required for pair lifecycle controls.");
        const agents = pair, wasArchived = agents.map(item => !!item.archived);
        const live = agents.map(item => this.runners.get(item.id)).find(peer => this.online(peer)), worker = this.workers.get(agent.machineId);
        if (!live && !this.online(worker))
            throw new Error("Bring the review machine online before changing this pair.");
        if (action === "resume" && agents.some(item => !item.canResume))
            throw new Error("Both reviewer sessions need completed workspace setup before resuming the pair.");
        if (model !== undefined) {
            if (agents.some(item => !["stopped", "failed"].includes(item.state)))
                throw new Error("Stop the review pair before changing its model.");
            if (live && !live.reviewModel)
                throw new Error("This pair is attached to an older controller. Archive the pair, then resume it with the new model. Its saved sessions and workspace will be kept.");
            if (!live && !worker?.reviewModel)
                throw new Error("Update the review worker before resuming with another model.");
        }
        const ids = agents.map(item => item.id), unmarked = ids.filter(id => !this.resuming.has(id));
        if (action === "resume" && unmarked.length !== ids.length)
            throw new Error("Another action is already changing this review pair.");
        for (const id of unmarked)
            this.resuming.add(id);
        try {
            for (const item of agents) {
                if (action === "resume") {
                    await this.assignRoomAccess(item.id, item.machineId, this.resumeRoom(item), this.roomAssignments.get(item.id)?.name ?? item.name);
                    this.archived.delete(item.id);
                    item.archived = false;
                    await this.store?.change(() => { this.store.remove("removal", item.id); this.store.put("agent", item.id, item); });
                }
                else {
                    await this.disableRoomAccess(item.id);
                    if (action === "archive") {
                        this.archived.add(item.id);
                        Object.assign(item, { archived: true, state: "stopped", online: false });
                        await this.store?.change(() => { this.store.put("removal", item.id, { kind: "archived", machineId: item.machineId }); this.store.put("agent", item.id, item); });
                    }
                }
            }
            this.changed();
            const result = await this.dispatch(live ?? worker, model === undefined ? action : "resume_with_model", model !== undefined ? { id: agent.id, model } : live ? {} : { id: agent.id });
            this.changed();
            return result;
        }
        catch (error) {
            if (action === "resume")
                for (let index = 0; index < agents.length; index++) {
                    const item = agents[index];
                    await this.disableRoomAccess(item.id);
                    if (wasArchived[index] && !this.online(this.runners.get(item.id))) {
                        this.archived.add(item.id);
                        Object.assign(item, { archived: true, online: false, state: "stopped" });
                        await this.store?.change(() => { this.store.put("removal", item.id, { kind: "archived", machineId: item.machineId }); this.store.put("agent", item.id, item); });
                    }
                }
            this.changed();
            throw error;
        }
        finally {
            for (const id of unmarked)
                this.resuming.delete(id);
        }
    }
    async roomRenamed(roomId, oldName, name) {
        const changed = [];
        for (const agent of this.agents.values())
            if (agent.roomId === roomId || !agent.roomId && agent.room.toLowerCase() === oldName.toLowerCase()) {
                agent.room = name;
                agent.roomId = roomId;
                if (agent.persistent)
                    changed.push({ ...agent });
            }
        await this.store?.change(() => { for (const agent of changed)
            this.store.put("agent", agent.id, agent); });
        this.changed();
    }
    external(id) {
        for (const value of this.discovered.values()) {
            const agent = value.agents.find(agent => agent.id === id), key = value.keys.get(id);
            if (agent && key)
                return { agent, key };
        }
    }
    disconnect(socket) {
        this.browsers.delete(socket);
        for (const [id, pending] of this.pending)
            if (pending.socket === socket) {
                clearTimeout(pending.timer);
                pending.reject(new Error("Connection lost; control request acceptance is unknown."));
                this.pending.delete(id);
            }
        const peer = this.peers.get(socket);
        this.peers.delete(socket);
        if (!peer)
            return;
        if (peer.kind === "worker" && this.workers.get(peer.id) === peer) {
            this.discovered.delete(peer.id);
            this.workers.delete(peer.id);
            const machine = this.machines.get(peer.id);
            if (machine)
                machine.online = false;
        }
        if (peer.kind === "runner" && this.runners.get(peer.id) === peer) {
            this.runners.delete(peer.id);
            const agent = this.agents.get(peer.id);
            if (agent)
                agent.online = false;
        }
        this.changed();
    }
    async close() { clearInterval(this.discoveryTimer); this.discovered.clear(); this.updates?.close(); for (const socket of [...this.peers.keys(), ...this.browsers.keys()])
        this.disconnect(socket); await this.store?.close(); this.machines.clear(); this.agents.clear(); this.runnerOwners.clear(); this.forgotten.clear(); }
}
//# sourceMappingURL=orchestration-server.js.map