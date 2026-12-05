import { HANDSHAKE_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "./timeouts.js";
import { createServer } from "node:https";
import { createHash, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { createServer as createHttpServer } from "node:http";
import { statusPage } from "./status-page.js";
import { RoomCatalog, roomName } from "./room-catalog.js";
import { RoomCredentials } from "./room-credentials.js";
import { webPage } from "./web-page.js";
import { browserScript } from "./browser-bundle.js";
import { Registry } from "./persistence.js";
import { OrchestrationServer } from "./orchestration-server.js";
import { Webhooks, webhookText, MAX_WEBHOOK_BYTES } from "./webhooks.js";
import { createServerIdentity, loadServerIdentity, saveServerIdentity } from "./server-identity.js";
import { BrowserHttps } from "./browser-https.js";
import { VERSION, MAX_TEXT_BYTES, RoomError, agentName, fields, identityFor, loginProof, messageProof, text, validSignature, } from "./room-protocol.js";
/** Room metadata and identity labels use the registry; membership and messages are ephemeral. */
export class RoomServer {
    options;
    store;
    password;
    fingerprint;
    secret;
    webhooks;
    orchestration;
    webhookBudget = { tokens: 100, updated: Date.now() };
    http;
    plainHttp;
    browserHttps;
    ws;
    members = new Map();
    catalog;
    roomCredentials;
    credentialTimer;
    rooms = new Map();
    connections = new Map();
    tcpSockets = new Set();
    heartbeat;
    stopping = false;
    identityNames = new Map();
    identityOperations = Promise.resolve();
    localLogins = new Map();
    createLocalLogin() {
        if (!this.options.localMode || !this.statusPort)
            throw new Error("Automatic login is available only in sideband run.");
        const now = Date.now();
        for (const [token, expiry] of this.localLogins)
            if (expiry < now)
                this.localLogins.delete(token);
        while (this.localLogins.size >= 16)
            this.localLogins.delete(this.localLogins.keys().next().value);
        const token = randomBytes(32).toString("base64url");
        this.localLogins.set(token, now + 120000);
        return `http://127.0.0.1:${this.statusPort}/chat#local-login=${token}`;
    }
    roomChangeTimer;
    roomsChanged() {
        if (this.stopping || this.roomChangeTimer)
            return;
        this.roomChangeTimer = setTimeout(() => {
            this.roomChangeTimer = undefined;
            for (const [socket, connection] of this.connections)
                if (connection.browser && connection.member?.socket === socket)
                    this.send(socket, { event: "rooms.changed", data: {} });
        }, 40);
        this.roomChangeTimer.unref();
    }
    constructor(identity, options, store) {
        this.options = options;
        this.store = store;
        this.fingerprint = createHash("sha256").update(new X509Certificate(identity.certificate).raw).digest("base64url");
        this.catalog = new RoomCatalog(store);
        this.roomCredentials = new RoomCredentials(this.fingerprint, store, id => this.disconnectCredential(id));
        for (const [id, value] of store?.all("identity-name") ?? []) {
            const name = agentName(value.name);
            if (name)
                this.identityNames.set(id, name);
        }
        this.orchestration = new OrchestrationServer((socket, packet) => this.send(socket, packet), options.updater, store, {
            identity: id => { const member = this.members.get(id); return member?.socket?.readyState === WebSocket.OPEN ? member.identity : undefined; },
            renameIdentity: async (id, name, actor) => { const member = this.members.get(id); if (!member)
                throw new Error("This room identity is offline."); await this.renameIdentity(member, name, actor); },
            rememberName: (id, name) => {
                const operation = this.identityOperations.then(async () => {
                    await this.store?.change(() => this.store.put("identity-name", id, { name }));
                    this.identityNames.set(id, name);
                    const member = this.members.get(id);
                    if (member) {
                        member.identity = { ...member.identity, name };
                        if (member.socket)
                            this.send(member.socket, { event: "identity.changed", data: member.identity });
                    }
                });
                this.identityOperations = operation.then(() => { }, () => { });
                return operation;
            },
            room: (id, name) => this.catalog.resolve(id) ?? this.catalog.resolve(name),
            ensureRoom: name => this.catalog.ensure(name),
            issueRoomCredential: (input, ttlSeconds) => this.roomCredentials.issue(input, ttlSeconds),
            revokeRoomCredentials: id => this.roomCredentials.revokeAgent(id),
            renamed: (rename, actor, room) => { const target = this.catalog.resolve(room); const active = target && this.rooms.get(target.id); if (active)
                this.renamed(active, rename, actor); },
        });
        this.secret = createHash("sha256").update(identity.secret).digest();
        this.webhooks = new Webhooks(this.secret);
        // The one copyable password includes the certificate pin. No domain/CA setup or TOFU is needed.
        this.password = `sb1.${this.fingerprint}.${identity.secret}`;
        this.http = createServer({ key: identity.privateKey, cert: identity.certificate, minVersion: "TLSv1.2" }, (req, res) => this.httpRequest(req, res));
        if (options.browserHttps) {
            this.browserHttps = new BrowserHttps(options.browserHttps, { key: identity.privateKey, cert: identity.certificate }, (req, res) => this.httpRequest(req, res));
            this.browserHttps.https.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head, true));
        }
        if (options.statusPort !== undefined) {
            this.plainHttp = createHttpServer((req, res) => this.httpRequest(req, res));
            this.plainHttp.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head, false));
        }
        for (const listener of [this.http, this.plainHttp])
            if (listener) {
                listener.headersTimeout = HANDSHAKE_TIMEOUT_MS;
                listener.requestTimeout = REQUEST_TIMEOUT_MS;
                listener.maxConnections = (options.maxClients ?? 1024) * 2;
                listener.on("connection", socket => { this.tcpSockets.add(socket); socket.once("close", () => this.tcpSockets.delete(socket)); });
            }
        this.ws = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
        this.http.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head, true));
    }
    upgrade(req, socket, head, encrypted) {
        // Browser chat is a separate, same-origin endpoint. Native agents still require pinned TLS.
        const browser = req.url === "/browser-ws" && req.headers.origin === `${encrypted ? "https" : "http"}://${req.headers.host}`;
        const native = encrypted && req.url === "/ws" && !req.headers.origin;
        if ((!browser && !native) || this.stopping || this.connections.size >= (this.options.maxClients ?? 1024)) {
            socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            return;
        }
        this.ws.handleUpgrade(req, socket, head, client => this.accept(client, browser));
    }
    static async start(options = {}) {
        if (options.localMode && (options.host !== "127.0.0.1" || options.browserHttps || options.statusPort === undefined))
            throw new Error("Local mode requires loopback HTTP and HTTPS listeners.");
        if (options.rotatePassword && !options.credentialsFile)
            throw new Error("Password rotation requires a credentials file.");
        const existing = options.credentialsFile && !options.rotatePassword ? await loadServerIdentity(options.credentialsFile) : undefined;
        const identity = existing ?? await createServerIdentity();
        const store = options.databaseFile ? await Registry.open(options.databaseFile, "server") : undefined;
        const server = new RoomServer(identity, options, store);
        try {
            for (const [listener, port] of [[server.http, options.port ?? 8765], [server.plainHttp, options.statusPort]])
                if (listener) {
                    await new Promise((resolve, reject) => {
                        listener.once("error", reject);
                        listener.listen({ port, ...(options.host ? { host: options.host } : {}), ipv6Only: false }, () => { listener.off("error", reject); resolve(); });
                    });
                }
            await server.browserHttps?.listen(options.host);
        }
        catch (error) {
            await server.close();
            throw error;
        }
        // Bind first: a failed second startup must not rotate the credentials of a running server.
        if (options.credentialsFile && !existing) {
            try {
                await saveServerIdentity(options.credentialsFile, identity, !!options.rotatePassword);
            }
            catch (error) {
                await server.close();
                throw error;
            }
        }
        server.heartbeat = setInterval(() => {
            for (const [socket, connection] of server.connections) {
                if (!connection.alive) {
                    socket.terminate();
                    continue;
                }
                connection.alive = false;
                socket.ping();
            }
        }, options.heartbeatMs ?? 15_000);
        server.heartbeat.unref();
        server.credentialTimer = setInterval(() => {
            for (const member of server.members.values())
                if (member.credentialId && !server.roomCredentials.valid(member.credentialId))
                    server.disconnectCredential(member.credentialId);
        }, 1000);
        server.credentialTimer.unref();
        server.browserHttps?.start();
        return server;
    }
    get port() { const address = this.http.address(); if (!address || typeof address === "string")
        throw new Error("Server is not listening."); return address.port; }
    get runningAgentCount() { return this.orchestration.runningAgentCount; }
    get statusPort() { const address = this.plainHttp?.address(); return address && typeof address !== "string" ? address.port : undefined; }
    get browserUrl() { return this.browserHttps?.url; }
    get nativePort() { return this.browserHttps?.port ?? this.port; }
    get acmePort() { return this.browserHttps?.httpPort; }
    publicStatus() {
        let connectedParticipants = 0;
        for (const member of this.members.values())
            if (member.socket?.readyState === WebSocket.OPEN && !this.orchestration.isWorker(member.socket))
                connectedParticipants++;
        return { rooms: this.rooms.size, connectedParticipants };
    }
    httpRequest(req, res) {
        const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" };
        let path;
        try {
            path = new URL(req.url ?? "/", "https://sideband.invalid").pathname;
        }
        catch {
            res.writeHead(400, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
            res.end("Bad request.\n");
            return;
        }
        if (path === "/local-login") {
            const origin = `http://127.0.0.1:${this.statusPort}`;
            if (!this.options.localMode || req.method !== "POST" || req.headers.origin !== origin || req.headers.host !== new URL(origin).host || req.socket.remoteAddress !== "127.0.0.1" || req.headers["content-type"] !== "application/json") {
                res.writeHead(403, headers);
                res.end();
                req.resume();
                return;
            }
            let body = "", oversized = false;
            req.on("data", chunk => { if (oversized)
                return; body += chunk; if (Buffer.byteLength(body) > 256) {
                oversized = true;
                body = "";
            } });
            req.on("error", () => { });
            req.on("end", () => {
                let token;
                try {
                    token = JSON.parse(body).token;
                }
                catch { /* Invalid. */ }
                const expiry = typeof token === "string" ? this.localLogins.get(token) : undefined;
                if (token)
                    this.localLogins.delete(token);
                if (oversized || !expiry || expiry < Date.now()) {
                    res.writeHead(403, headers);
                    res.end();
                    return;
                }
                res.writeHead(200, { ...headers, "Content-Type": "application/json" });
                res.end(JSON.stringify({ password: this.password }));
            });
            return;
        }
        if (path === "/webhooks") {
            void this.webhookRequest(req, res, headers).catch(() => {
                if (!res.headersSent)
                    res.writeHead(500, { ...headers, "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
                res.end("Webhook delivery failed.\n");
            });
            return;
        }
        const chat = path === "/chat" || path === "/chat.js";
        const known = path === "/" || path === "/status.json" || chat;
        if (chat) {
            // Spell out the same-origin WebSocket URL for browsers that don't map CSP 'self' to ws/wss.
            const host = req.headers.host ?? "";
            const socketSource = /^(?:[a-zA-Z0-9_.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]+)?$/.test(host) ? ` ${req.socket.encrypted ? "wss" : "ws"}://${host}` : "";
            headers["Content-Security-Policy"] = `default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'${socketSource}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
        }
        const methodAllowed = req.method === "GET" || req.method === "HEAD";
        let code = 200;
        let body;
        let contentType = "text/plain; charset=utf-8";
        if (!known) {
            code = 404;
            body = "Not found.\n";
        }
        else if (!methodAllowed) {
            code = 405;
            headers.Allow = "GET, HEAD";
            body = "Method not allowed.\n";
        }
        else if (path === "/chat") {
            contentType = "text/html; charset=utf-8";
            body = webPage(this.options.updater?.build);
        }
        else if (path === "/chat.js") {
            contentType = "text/javascript; charset=utf-8";
            body = browserScript;
        }
        else if (path === "/status.json") {
            contentType = "application/json; charset=utf-8";
            body = `${JSON.stringify(this.publicStatus())}\n`;
        }
        else {
            contentType = "text/html; charset=utf-8";
            body = statusPage(this.publicStatus());
        }
        res.writeHead(code, { ...headers, "Content-Type": contentType, "Content-Length": String(Buffer.byteLength(body)) });
        res.end(req.method === "HEAD" ? undefined : body);
    }
    async webhookRequest(req, res, headers) {
        const respond = (code, body = "", extra = {}) => {
            res.writeHead(code, { ...headers, "Content-Type": "text/plain; charset=utf-8", Connection: "close", ...extra });
            res.end(body);
            req.resume();
        };
        if (req.method !== "POST") {
            respond(405, "Use POST with application/json.\n", { Allow: "POST" });
            return;
        }
        const target = this.webhooks.authorize(new URL(req.url, "https://sideband.invalid"));
        if (!target) {
            respond(403, "Invalid webhook URL.\n");
            return;
        }
        if (!/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
            respond(415, "Use application/json.\n");
            return;
        }
        const now = Date.now(), budget = this.webhookBudget;
        budget.tokens = Math.min(100, budget.tokens + (now - budget.updated) / 20);
        budget.updated = now;
        if (budget.tokens < 1) {
            respond(429, "Too many webhook deliveries.\n", { "Retry-After": "1" });
            return;
        }
        budget.tokens--;
        let payload;
        try {
            if (Number(req.headers["content-length"] ?? 0) > MAX_WEBHOOK_BYTES) {
                respond(413, "Webhook payload too large.\n");
                return;
            }
            const body = await new Promise((resolve, reject) => {
                const chunks = [];
                let size = 0, failed = false;
                req.on("data", (chunk) => {
                    if (failed)
                        return;
                    size += chunk.length;
                    if (size > MAX_WEBHOOK_BYTES) {
                        failed = true;
                        reject(new RoomError("PAYLOAD_TOO_LARGE", "Webhook payload too large."));
                        return;
                    }
                    chunks.push(chunk);
                });
                req.once("end", () => { if (!failed)
                    resolve(Buffer.concat(chunks)); });
                req.once("error", reject);
                req.once("aborted", () => reject(new Error("Request aborted.")));
            });
            payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
        }
        catch (error) {
            respond(error instanceof RoomError && error.code === "PAYLOAD_TOO_LARGE" ? 413 : 400, "Invalid or oversized JSON payload.\n");
            return;
        }
        let body;
        const githubEvent = req.headers["x-github-event"];
        try {
            body = webhookText(payload, typeof githubEvent === "string" ? githubEvent : undefined);
        }
        catch {
            respond(400, "JSON nesting is too deep.\n");
            return;
        }
        const targetRoom = this.catalog.legacy(target.room);
        const room = targetRoom && this.rooms.get(targetRoom.id);
        // A retained reconnecting member does not make an otherwise empty room an active destination.
        if (!room || ![...room.members].some(id => this.members.get(id)?.socket?.readyState === WebSocket.OPEN)) {
            respond(204);
            return;
        }
        if ([...this.members.values()].some(member => member.identity.name?.toLowerCase() === target.sender.toLowerCase())) {
            respond(409, "Webhook sender name is in use by a connected participant.\n");
            return;
        }
        const message = this.webhooks.message(target, room.id, body);
        this.broadcast(room, message);
        respond(204);
    }
    broadcast(room, message) {
        room.history.push(message);
        if (room.history.length > 50)
            room.history.shift();
        for (const peerId of room.members) {
            if (peerId === message.sender.id)
                continue;
            const peer = this.members.get(peerId);
            if (peer.socket)
                this.send(peer.socket, { event: "message", data: message });
        }
    }
    send(socket, packet) {
        const credentialId = this.connections.get(socket)?.member?.credentialId;
        if (credentialId && !this.roomCredentials.valid(credentialId)) {
            this.disconnectCredential(credentialId);
            return;
        }
        if (socket.readyState !== WebSocket.OPEN)
            return;
        if (socket.bufferedAmount > 1024 * 1024) {
            socket.terminate();
            return;
        }
        socket.send(JSON.stringify({ v: VERSION, ...packet }));
    }
    accept(socket, browser) {
        const connection = {
            browser, alive: true, challenge: randomBytes(32).toString("base64url"), tokens: 200, lastRefill: Date.now(),
            authTimer: setTimeout(() => socket.close(1008, "Authentication required"), this.options.authTimeoutMs ?? REQUEST_TIMEOUT_MS),
        };
        connection.authTimer.unref();
        this.connections.set(socket, connection);
        socket.on("pong", () => { connection.alive = true; });
        socket.on("error", () => { });
        socket.on("close", () => {
            clearTimeout(connection.authTimer);
            this.connections.delete(socket);
            this.orchestration.disconnect(socket);
            const member = connection.member;
            if (!member || member.socket !== socket)
                return;
            member.socket = undefined;
            if (this.stopping)
                return;
            this.presence(member, "disconnected");
            member.expiry = setTimeout(() => this.remove(member), this.options.graceMs ?? 15_000);
            member.expiry.unref();
        });
        socket.on("message", async (raw, binary) => {
            let id;
            try {
                if (binary)
                    throw new RoomError("INVALID_REQUEST", "Text JSON requests only.");
                const request = fields(JSON.parse(raw.toString()), ["v", "id", "method", "params"]);
                id = text(request.id, "request ID", 64);
                if (request.v !== VERSION)
                    throw new RoomError("VERSION", "Unsupported protocol version.");
                const now = Date.now();
                connection.tokens = Math.min(200, connection.tokens + (now - connection.lastRefill) / 20);
                connection.lastRefill = now;
                if (connection.tokens < 1)
                    throw new RoomError("RATE_LIMIT", "Too many requests; slow down.");
                connection.tokens--;
                const method = text(request.method, "method", 32);
                const result = await this.request(socket, connection, method, request.params ?? {});
                this.send(socket, { id, result });
                if (method === "logout")
                    socket.close(1000, "Logged out");
            }
            catch (error) {
                const code = error instanceof RoomError ? error.code : "INVALID_REQUEST";
                const message = error instanceof RoomError ? error.message : "Invalid request.";
                this.send(socket, { ...(id ? { id } : {}), error: { code, message } });
                if (!connection.member)
                    socket.close(1008, "Authentication failed");
            }
        });
    }
    async request(socket, connection, method, params) {
        if (method === "hello") {
            if (connection.member || connection.candidate)
                throw new RoomError("AUTH_STATE", "Handshake already started.");
            const args = fields(params, ["publicKey", "name"]);
            connection.candidate = identityFor(text(args.publicKey, "public key", 100), agentName(args.name));
            return { challenge: connection.challenge, fingerprint: this.fingerprint };
        }
        if (method === "authenticate") {
            const args = fields(params, ["secret", "signature", "credentialId"]);
            let candidate = connection.candidate;
            const digest = createHash("sha256").update(typeof args.secret === "string" ? args.secret : "").digest();
            const grant = typeof args.credentialId === "string" && candidate && !connection.browser ? this.roomCredentials.authenticate(args.credentialId, args.secret, candidate.id) : undefined;
            const authorized = args.credentialId === undefined ? timingSafeEqual(digest, this.secret) : !!grant;
            if (connection.member || !candidate || !authorized || !validSignature(candidate.publicKey, loginProof(connection.challenge, this.fingerprint, candidate), args.signature)) {
                throw new RoomError("AUTH_FAILED", "Password or identity proof is invalid.");
            }
            const renamed = this.identityNames.get(candidate.id) ?? (grant ? grant.name : undefined);
            if (renamed)
                candidate = { ...candidate, name: renamed };
            let member = this.members.get(candidate.id);
            if (member && member.credentialId !== (grant ? grant.id : undefined))
                throw new RoomError("AUTH_FAILED", "Identity is already connected with a different credential.");
            const resumed = !!member;
            if (!connection.browser && member && member.roomIds.size > 1)
                throw new RoomError("IDENTITY_MODE", "This identity is joined to multiple rooms in the browser.");
            if (member && member.identity.name !== candidate.name)
                throw new RoomError("IDENTITY_NAME", "An active identity cannot change its name.");
            if (!member) {
                if (this.members.size >= (this.options.maxClients ?? 1024))
                    throw new RoomError("CAPACITY", "Server client capacity reached.");
                member = { identity: candidate, roomIds: new Set(), ...(grant ? { credentialId: grant.id } : {}) };
                this.members.set(candidate.id, member);
            }
            if (member.expiry)
                clearTimeout(member.expiry);
            const prior = member.socket;
            member.socket = socket;
            connection.member = member;
            prior?.close(4001, "Reconnected elsewhere");
            clearTimeout(connection.authTimer);
            if (resumed && !prior)
                this.presence(member, "reconnected");
            return { identity: member.identity, room: member.roomId ? this.summary(this.rooms.get(member.roomId)) : null, resumed,
                ...(connection.browser ? { rooms: [...member.roomIds].map(id => this.summary(this.rooms.get(id))) } : {}) };
        }
        const member = connection.member;
        if (!member || member.socket !== socket)
            throw new RoomError("AUTH_REQUIRED", "Authenticate first.");
        if (member.credentialId) {
            const grant = this.roomCredentials.valid(member.credentialId);
            if (!grant) {
                this.disconnectCredential(member.credentialId);
                throw new RoomError("AUTH_FAILED", "Room credential expired or was revoked.");
            }
            // Deny by default, including browser methods and every control/credential operation.
            if (!["join", "leave", "logout", "members", "history", "send"].includes(method))
                throw new RoomError("FORBIDDEN", "This credential permits only its assigned room.");
            if (method === "join") {
                const args = fields(params, ["room"]), target = typeof args.room === "string" ? this.catalog.resolve(args.room) : undefined;
                if (target?.id !== grant.roomId)
                    throw new RoomError("FORBIDDEN", "This credential permits only its assigned room.");
            }
            if ([...member.roomIds].some(id => id !== grant.roomId))
                throw new RoomError("FORBIDDEN", "Room is outside this credential's scope.");
        }
        if (method === "local_browser_login") {
            fields(params, []);
            if (!this.options.localMode || connection.browser)
                throw new RoomError("FORBIDDEN", "Local browser login requires the local native client.");
            return { url: this.createLocalLogin() };
        }
        if (method.startsWith("control."))
            return this.orchestration.request(socket, connection.browser, method, params, member.identity).then(result => method === "control.list" ? { ...result, serverPort: this.nativePort, ...(this.options.localMode ? { localOnly: true } : {}) } : result).catch(error => {
                if (error instanceof RoomError)
                    throw error;
                throw new RoomError("CONTROL", error instanceof Error ? error.message : "Control request failed.");
            });
        if (["subscribe", "room_leave", "room_history", "room_send"].includes(method) && !connection.browser)
            throw new RoomError("UNKNOWN_METHOD", "This operation is available to browser clients only.");
        switch (method) {
            case "webhook": {
                const args = fields(params, ["room", "sender"]);
                if (typeof args.sender === "string" && [...this.members.values()].some(member => member.identity.name?.toLowerCase() === args.sender.toString().toLowerCase()))
                    throw new RoomError("NAME_IN_USE", "Choose a webhook sender name distinct from connected participants.");
                const target = await this.catalog.ensure(roomName(args.room));
                return this.webhooks.create(this.store ? target.id : target.name, args.sender);
            }
            case "rooms":
                fields(params, []);
                return [...this.rooms.values()].map((room) => this.summary(room));
            case "identity_rename": {
                const args = fields(params, ["name"]), name = agentName(args.name);
                if (!name)
                    throw new RoomError("INVALID_ARGUMENT", "Choose an agent name.");
                return this.renameIdentity(member, name);
            }
            case "room_rename": {
                if (!connection.browser)
                    throw new RoomError("FORBIDDEN", "Rename rooms through the web panel.");
                const args = fields(params, ["room", "name"]), room = this.memberRoom(member, args.room), oldName = room.name;
                const renamed = await this.catalog.rename(room.id, args.name);
                room.name = renamed.name;
                if (oldName !== room.name) {
                    await this.orchestration.roomRenamed(room.id, oldName, room.name);
                    this.renamed(room, { kind: "room", id: room.id, oldName, newName: room.name }, member.identity);
                    this.roomsChanged();
                }
                return this.summary(room);
            }
            case "room_events": {
                const args = fields(params, ["room"]);
                return this.memberRoom(member, args.room).events;
            }
            case "create": {
                const args = fields(params, ["name"]), name = roomName(args.name);
                if ([...this.rooms.values()].some(room => room.name.toLowerCase() === name.toLowerCase()))
                    throw new RoomError("ROOM_EXISTS", "Room name is in use; join it explicitly.");
                const metadata = await this.catalog.ensure(name);
                this.assertCurrentMember(socket, member);
                const room = this.activeRoom(metadata);
                this.join(member, room);
                return this.summary(room);
            }
            case "join":
            case "subscribe": {
                const args = fields(params, ["room"]), target = roomName(args.room);
                const metadata = await this.catalog.ensure(target);
                this.assertCurrentMember(socket, member);
                const room = this.activeRoom(metadata);
                if (method === "subscribe")
                    this.subscribe(member, room);
                else
                    this.join(member, room);
                return this.summary(room);
            }
            case "room_leave": {
                const args = fields(params, ["room"]);
                const room = this.memberRoom(member, args.room);
                this.leave(member, room.id);
                return { left: true };
            }
            case "leave":
                fields(params, []);
                this.leave(member);
                return { left: true };
            case "logout":
                fields(params, []);
                this.remove(member);
                connection.member = undefined;
                return { loggedOut: true };
            case "members":
                fields(params, []);
                return [...this.currentRoom(member).members].map((id) => ({ ...this.members.get(id).identity, connected: !!this.members.get(id).socket }));
            case "history":
            case "room_history": {
                const args = fields(params, method === "room_history" ? ["room", "limit"] : ["limit"]);
                const limit = args.limit ?? 50;
                if (!Number.isInteger(limit) || limit < 1 || limit > 50)
                    throw new RoomError("INVALID_ARGUMENT", "History limit must be 1-50.");
                return (method === "room_history" ? this.memberRoom(member, args.room) : this.currentRoom(member)).history.slice(-limit);
            }
            case "send":
            case "room_send": {
                const args = fields(params, method === "room_send" ? ["room", "id", "text", "signature"] : ["id", "text", "signature"]);
                const room = method === "room_send" ? this.memberRoom(member, args.room) : this.currentRoom(member);
                const id = text(args.id, "message ID", 64);
                const body = text(args.text, "message", MAX_TEXT_BYTES);
                if (!body.trim() || Buffer.byteLength(body) > MAX_TEXT_BYTES)
                    throw new RoomError("INVALID_ARGUMENT", "Message must be nonempty and at most 8192 UTF-8 bytes.");
                const message = { id, roomId: room.id, sender: member.identity, text: body, signature: text(args.signature, "signature", 100), createdAt: Date.now() };
                if (!validSignature(member.identity.publicKey, messageProof(message), message.signature))
                    throw new RoomError("INVALID_SIGNATURE", "Message signature is invalid.");
                const prior = room.history.find((item) => item.id === id);
                if (prior) {
                    if (prior.sender.id === member.identity.id && prior.signature === message.signature)
                        return { messageId: id };
                    throw new RoomError("MESSAGE_ID", "Message ID is already in use.");
                }
                this.broadcast(room, message);
                return { messageId: id };
            }
            default: throw new RoomError("UNKNOWN_METHOD", "Unknown method.");
        }
    }
    renameIdentity(member, name, actor = member.identity) {
        const operation = this.identityOperations.then(async () => {
            const previous = member.identity;
            if (previous.name === name)
                return previous;
            await this.store?.change(() => this.store.put("identity-name", previous.id, { name }));
            this.identityNames.set(previous.id, name);
            member.identity = { ...previous, name };
            if (member.socket)
                this.send(member.socket, { event: "identity.changed", data: member.identity });
            for (const id of member.roomIds) {
                const room = this.rooms.get(id);
                if (room)
                    this.renamed(room, { kind: "agent", id: previous.id, oldName: previous.name ?? previous.id, newName: name }, actor);
            }
            return member.identity;
        });
        this.identityOperations = operation.then(() => { }, () => { });
        return operation;
    }
    activeRoom(metadata) {
        let room = this.rooms.get(metadata.id);
        if (!room) {
            room = { ...metadata, members: new Set(), history: [], events: [] };
            this.rooms.set(room.id, room);
        }
        return room;
    }
    renamed(room, rename, participant) {
        const data = { id: randomUUID(), roomId: room.id, kind: "renamed", rename, participant, createdAt: Date.now() };
        room.events.push(data);
        if (room.events.length > 50)
            room.events.shift();
        for (const id of room.members) {
            const peer = this.members.get(id);
            if (peer?.socket)
                this.send(peer.socket, { event: "presence", data });
        }
    }
    summary(room) { return { id: room.id, name: room.name, members: room.members.size }; }
    assertCurrentMember(socket, member) {
        if (member.socket !== socket || this.members.get(member.identity.id) !== member || member.credentialId && !this.roomCredentials.valid(member.credentialId))
            throw new RoomError("AUTH_FAILED", "Connection or room credential is no longer active.");
    }
    memberRoom(member, value) {
        const id = text(value, "room ID", 64), room = this.rooms.get(id);
        if (!room || !member.roomIds.has(id))
            throw new RoomError("NO_ROOM", "Join that room first.");
        return room;
    }
    currentRoom(member) {
        const room = member.roomId ? this.rooms.get(member.roomId) : undefined;
        if (!room)
            throw new RoomError("NO_ROOM", "Join a room first.");
        return room;
    }
    join(member, room) {
        if (member.roomId === room.id && member.roomIds.size === 1)
            return;
        this.leave(member);
        this.rooms.set(room.id, room);
        this.subscribe(member, room);
    }
    subscribe(member, room) {
        member.roomId = room.id;
        if (member.roomIds.has(room.id))
            return;
        member.roomIds.add(room.id);
        room.members.add(member.identity.id);
        this.roomsChanged();
        this.presence(member, "joined", room.id);
    }
    presence(member, kind, roomId) {
        if (this.stopping)
            return;
        for (const target of roomId ? [roomId] : member.roomIds) {
            const room = this.rooms.get(target);
            if (!room)
                continue;
            const data = { id: randomUUID(), roomId: room.id, kind, participant: member.identity, createdAt: Date.now() };
            for (const id of room.members) {
                if (id === member.identity.id)
                    continue;
                const peer = this.members.get(id);
                if (peer?.socket)
                    this.send(peer.socket, { event: "presence", data });
            }
        }
    }
    leave(member, roomId) {
        for (const id of roomId ? [roomId] : [...member.roomIds]) {
            // A crashed peer was already announced on disconnect; expiry is not a second departure.
            if (member.socket)
                this.presence(member, "left", id);
            const room = this.rooms.get(id);
            room?.members.delete(member.identity.id);
            if (room?.members.size === 0)
                this.rooms.delete(room.id);
            member.roomIds.delete(id);
            if (member.roomId === id)
                member.roomId = undefined;
            this.roomsChanged();
        }
    }
    remove(member) {
        if (member.expiry)
            clearTimeout(member.expiry);
        this.leave(member);
        this.members.delete(member.identity.id);
    }
    disconnectCredential(id) {
        for (const member of this.members.values())
            if (member.credentialId === id) {
                const socket = member.socket;
                this.remove(member);
                member.socket = undefined;
                socket?.close(4003, "Room credential expired or revoked");
            }
    }
    async close() {
        this.options.updater?.close();
        this.stopping = true;
        if (this.heartbeat)
            clearInterval(this.heartbeat);
        if (this.credentialTimer)
            clearInterval(this.credentialTimer);
        await this.roomCredentials.idle();
        await this.browserHttps?.close();
        if (this.roomChangeTimer)
            clearTimeout(this.roomChangeTimer);
        await this.orchestration.close();
        for (const member of this.members.values())
            if (member.expiry)
                clearTimeout(member.expiry);
        for (const socket of this.connections.keys())
            socket.terminate();
        // Also close incomplete TLS/HTTP handshakes; shutdown must not wait on unauthenticated clients.
        for (const socket of this.tcpSockets)
            socket.destroy();
        await new Promise((resolve) => this.ws.close(() => resolve()));
        await new Promise((resolve) => this.http.close(() => resolve()));
        if (this.plainHttp)
            await new Promise(resolve => this.plainHttp.close(() => resolve()));
        this.members.clear();
        this.rooms.clear();
    }
}
//# sourceMappingURL=room-server.js.map