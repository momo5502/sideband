import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import NodeWebSocket from "ws";
import { AgentKeys, loginProof, parsePassword, RoomError } from "../src/room-protocol.js";
import { RoomClient } from "../src/room-client.js";
import { BrowserRoomClient } from "../src/browser-protocol.js";
import { RoomServer } from "../src/room-server.js";
import { RoomCredentials, type RoomCredential } from "../src/room-credentials.js";
import { Registry } from "../src/persistence.js";
import { RoomCatalog } from "../src/room-catalog.js";
import { testTimeout } from "./waits.js";

const denied = (error: unknown) => error instanceof RoomError && error.code === "FORBIDDEN";
const pause = () => new Promise(resolve => setTimeout(resolve, 10));
async function until(check: () => boolean) { const end = performance.now() + testTimeout(10000); while (!check()) { if (performance.now() > end) throw new Error("Credential test did not settle."); await pause(); } }

test("room credential digests survive restart, rotate, expire and revoke", async t => {
  const directory = await mkdtemp(join(tmpdir(), "sideband-grants-")), file = join(directory, "registry.sqlite");
  let registry = await Registry.open(file, "server"); const revoked: string[] = [];
  const fingerprint = "x".repeat(43), keys = new AgentKeys("reviewer");
  const input = { agentId: randomUUID(), machineId: randomUUID(), roomId: randomUUID(), identityId: keys.identity.id, name: "reviewer" };
  try {
    let grants = new RoomCredentials(fingerprint, registry, id => revoked.push(id));
    for (const ttl of [0, -1, 59, 86401, 1.5, NaN, "60"]) assert.throws(() => grants.issue(input, ttl as number), /lifetime/);
    const first = await grants.issue(input, 60), parsed = parsePassword(first.password);
    assert.equal(parsed.credentialId, first.id);
    assert.equal(grants.authenticate(first.id, parsed.secret, keys.identity.id)?.roomId, input.roomId);
    assert.equal(grants.authenticate(first.id, parsed.secret, new AgentKeys().identity.id), undefined);
    assert.equal(grants.authenticate(first.id, "incorrect", keys.identity.id), undefined);
    assert.ok(!JSON.stringify(registry.all("room-credential")).includes(parsed.secret));
    await registry.close();
    assert.ok(!(await readFile(file)).includes(Buffer.from(parsed.secret)), "the bearer secret is not saved in SQLite");
    registry = await Registry.open(file, "server"); grants = new RoomCredentials(fingerprint, registry, id => revoked.push(id));
    assert.ok(grants.authenticate(first.id, parsed.secret, keys.identity.id));
    assert.equal(new RoomCredentials("y".repeat(43), registry, () => {}).valid(first.id), undefined, "server identity rotation invalidates old grants");
    const second = await grants.issue(input, 60);
    assert.equal(grants.valid(first.id), undefined); assert.ok(revoked.includes(first.id));
    const now = Date.now(); t.mock.method(Date, "now", () => now + 61000);
    assert.equal(grants.valid(second.id), undefined); t.mock.restoreAll();
    await grants.revokeAgent(input.agentId);
    assert.equal(registry.all("room-credential").length, 0);
  } finally { await registry.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3 }); }
});

test("revocation wins against issuance blocked on a database write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sideband-grant-race-"));
  const registry = await Registry.open(join(directory, "registry.sqlite"), "server");
  const grants = new RoomCredentials("x".repeat(43), registry, () => {});
  const input = { agentId: randomUUID(), machineId: randomUUID(), roomId: randomUUID(), identityId: new AgentKeys().identity.id, name: "reviewer" };
  const original = registry.change.bind(registry); let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  registry.change = async operation => { entered(); await gate; return original(operation); };
  const issuing = grants.issue(input); const rejection = assert.rejects(issuing, denied);
  try {
    await ready; const revoking = grants.revokeAgent(input.agentId); release(); await Promise.all([rejection, revoking]);
    assert.equal(registry.all("room-credential").length, 0);
  } finally { release(); await grants.idle(); await registry.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3 }); }
});

test("only the assigned worker issues room credentials; reviewers cannot escape their room or enter control", { timeout: testTimeout(30000) }, async t => {
  const server = await RoomServer.start({ host: "127.0.0.1", port: 0, statusPort: 0, graceMs: 20 });
  const profile = { server: `127.0.0.1:${server.port}`, password: server.password };
  const clients: RoomClient[] = [];
  const native = async (name: string, password = profile.password, keys?: AgentKeys) => { const client = new RoomClient({ ...profile, password }, name, { keys, reconnectMs: 10 }); clients.push(client); await client.connect(); return client; };
  const web = new BrowserRoomClient(`ws://127.0.0.1:${server.statusPort}/browser-ws`, server.password, "admin", undefined,
    url => new NodeWebSocket(url, { origin: `http://127.0.0.1:${server.statusPort}` }) as unknown as WebSocket);
  const machineId = randomUUID(), otherMachine = randomUUID(), keys = new AgentKeys("reviewer");
  try {
    await web.connect(); const worker = await native("worker"), other = await native("other"), peer = await native("peer");
    const room = await peer.joinRoom("review"), otherRoom = await web.join("private");
    const register = (client: RoomClient, id: string) => client.request("control.worker", { machine: { id, name: "fixture", platform: "test", harnesses: ["claude"], online: true } });
    const capabilities = await register(worker, machineId) as { capabilities: { roomCredentials: boolean } }; assert.equal(capabilities.capabilities.roomCredentials, true);
    await register(other, otherMachine);
    let agentId = "";
    worker.onEvent((event, command) => { if (event === "control.command") { agentId = command.params.id ?? agentId; void worker.request("control.reply", { id: command.id, result: {} }); } });
    await web.request("control.launch", { machineId, name: "reviewer", harness: "claude", room: "review" });
    assert.ok(agentId);
    const issue = (client: RoomClient, extra = {}) => client.request<RoomCredential>("control.room_credential", { agentId, publicKey: keys.identity.publicKey, ...extra });
    await assert.rejects(issue(other), denied); await assert.rejects(issue(peer), denied);
    await assert.rejects(web.request("control.room_credential", { agentId, publicKey: keys.identity.publicKey }), /Only the assigned worker/);
    await assert.rejects(issue(worker, { roomId: otherRoom.id }), /Unexpected field/);
    const grant = await issue(worker); assert.equal(grant.roomId, room.id); assert.equal(grant.identityId, keys.identity.id);
    const scoped = parsePassword(grant.password);
    await assert.rejects(native("reviewer", `sb1.${scoped.fingerprint}.${scoped.secret}`, keys), /Password or identity/, "repackaging a scoped bearer does not make it an admin password");
    await assert.rejects(native("impostor", grant.password), /Password or identity/);
    keys.rename("admin"); const reviewer = await native("admin", grant.password, keys);
    assert.equal(reviewer.identity.name, "reviewer", "a scoped identity cannot pick a different launch label"); await reviewer.joinRoom(room.id);
    const received: string[] = []; peer.onMessage(message => received.push(message.text));
    await reviewer.send("review finding"); await until(() => received.includes("review finding"));
    assert.ok((await reviewer.members()).some(member => member.id === peer.identity.id));
    assert.equal((await reviewer.history()).at(-1)?.text, "review finding");
    for (const [method, params] of [
      ["rooms", {}], ["create", { name: "escape" }], ["join", { room: otherRoom.id }], ["join", { room: "new-room" }],
      ["subscribe", { room: otherRoom.id }], ["room_history", { room: otherRoom.id }], ["room_events", { room: room.id }],
      ["webhook", { room: "review", sender: "hook" }], ["identity_rename", { name: "admin" }], ["local_browser_login", {}],
      ["control.list", {}], ["control.worker", { machine: {} }], ["control.runner", { agent: {} }],
      ["control.inventory", { agents: [] }], ["control.folders", { machineId }], ["control.launch", {}],
      ["control.updates.start", {}], ["control.room_credential", { agentId, publicKey: keys.identity.publicKey }],
    ] as [string, Record<string, unknown>][]) await assert.rejects(reviewer.request(method, params), denied, method);
    // Changing the handshake to the browser endpoint must not promote the same bearer.
    const { fingerprint, secret, credentialId } = parsePassword(grant.password);
    const browserSocket = new NodeWebSocket(`ws://127.0.0.1:${server.statusPort}/browser-ws`, { origin: `http://127.0.0.1:${server.statusPort}` });
    const rpc = (method: string, params: object) => new Promise<any>(resolve => { browserSocket.once("message", raw => resolve(JSON.parse(raw.toString()))); browserSocket.send(JSON.stringify({ v: 1, id: randomUUID(), method, params })); });
    await new Promise<void>(resolve => browserSocket.once("open", resolve));
    const hello = await rpc("hello", { publicKey: keys.identity.publicKey, name: "reviewer" });
    const login = await rpc("authenticate", { secret, credentialId, signature: keys.sign(loginProof(hello.result.challenge, fingerprint, keys.identity)) });
    assert.equal(login.error.code, "AUTH_FAILED"); browserSocket.close();
    await reviewer.leaveRoom(); await reviewer.joinRoom(room.name);
    // Register the trusted host controller; observations cannot alter the launch assignment.
    const runner = await native("controller");
    const agent = { id: agentId, machineId, machineName: "fixture", name: "controller", harness: "claude", room: "private", state: "idle", online: true, persistent: true, createdAt: Date.now() };
    await runner.request("control.runner", { agent });
    const invented = randomUUID();
    await worker.request("control.inventory", { agents: [{ ...agent, id: invented }] });
    await assert.rejects(worker.request("control.room_credential", { agentId: invented, publicKey: keys.identity.publicKey }), denied, "inventory cannot authorize a new job");
    runner.onEvent((event, command) => { if (event === "control.command") void runner.request("control.reply", { id: command.id, result: {} }); });
    const rotated = await issue(worker); assert.equal(rotated.roomId, room.id);
    await until(() => reviewer.state === "disconnected");
    await assert.rejects(native("reviewer", grant.password, keys), /Password or identity/);
    const current = await native("reviewer", rotated.password, keys); await current.joinRoom(room.id);
    await current.leaveRoom();
    const ensure = RoomCatalog.prototype.ensure; let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    t.mock.method(RoomCatalog.prototype, "ensure", function (this: RoomCatalog, target: string) { if (target === room.id) { entered(); return gate.then(() => ensure.call(this, target)); } return ensure.call(this, target); });
    const pendingJoin = assert.rejects(current.joinRoom(room.id));
    await ready;
    await web.request("control.action", { agentId, action: "stop" });
    release(); await pendingJoin; t.mock.restoreAll();
    await until(() => current.state === "disconnected"); await assert.rejects(issue(worker), denied);
    assert.ok(!(await peer.members()).some(member => member.id === keys.identity.id), "an in-flight join cannot restore revoked membership");
    await peer.send("room still works after the cancelled join");
    await assert.rejects(native("reviewer", rotated.password, keys), /Password or identity/);
    await web.request("control.action", { agentId, action: "resume" });
    const resumed = await issue(worker); assert.equal(resumed.roomId, room.id, "resume uses the authorized room, not runner-published room metadata");
    const expired = await native("reviewer", resumed.password, keys); await expired.joinRoom(room.id);
    const afterExpiry: string[] = []; expired.onMessage(message => afterExpiry.push(message.text));
    t.mock.method(Date, "now", () => resumed.expiresAt + 1);
    await peer.send("must not reach expired reviewer"); await until(() => expired.state === "disconnected");
    assert.deepEqual(afterExpiry, [], "expiry is checked before pushing data, not only on inbound requests");
    await assert.rejects(native("reviewer", resumed.password, keys), /Password or identity/);
    await web.request("control.action", { agentId, action: "archive" }); await assert.rejects(issue(worker), denied);
  } finally { t.mock.restoreAll(); web.disconnect(); await Promise.all(clients.map(client => client.close())); await server.close(); }
});
