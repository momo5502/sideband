import { connect, isIP, BlockList } from "node:net";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
const idOk = (id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
const blocked = new BlockList();
for (const [address, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]])
    blocked.addSubnet(address, bits, "ipv4");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2001::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
export function publicAddress(address) {
    const family = isIP(address);
    return family === 4 ? !blocked.check(address, "ipv4") : family === 6 && global6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}
export function egressDomains(input) {
    if (!Array.isArray(input) || !input.length || input.length > 32)
        throw new Error("Use 1–32 HTTPS hostnames or leading *.domain rules; no bare *, IP addresses or URLs.");
    const rules = input.map(value => {
        if (typeof value !== "string" || value.length > 253 || /[^\x21-\x7e]/.test(value))
            throw new Error("Invalid HTTPS domain rule.");
        const rule = value.toLowerCase(), host = rule.startsWith("*.") ? rule.slice(2) : rule;
        if (!dnsHostname(host))
            throw new Error("Use HTTPS hostnames or leading *.domain rules; no bare *, IP addresses or URLs.");
        return rule;
    });
    return [...new Set(rules)];
}
function dnsHostname(host) { return host.length <= 253 && host.includes(".") && !/[^a-z0-9.-]/.test(host) && !isIP(host) && host.split(".").every(label => label.length > 0 && label.length <= 63 && !label.startsWith("-") && !label.endsWith("-")); }
/** A wildcard matches one or more complete subdomain labels, never the base name. */
export function egressHostAllowed(host, rules) {
    if (/[^\x21-\x7e]/.test(host))
        return false;
    host = host.toLowerCase();
    if (!dnsHostname(host))
        return false;
    return rules.some(rule => rule.startsWith("*.") ? host.endsWith(rule.slice(1)) : host === rule);
}
function data(packet) {
    if (typeof packet.data !== "string" || packet.data.length > 48 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(packet.data))
        return;
    return Buffer.from(packet.data, "base64");
}
/** Read the first TLS ClientHello without decrypting or terminating TLS. */
export function clientHelloHost(input) {
    if (input.length > 65536)
        throw new Error("TLS ClientHello exceeded its limit.");
    const parts = [];
    let offset = 0, total = 0;
    while (offset + 5 <= input.length) {
        if (input[offset] !== 22 || input[offset + 1] !== 3 || input[offset + 2] < 1 || input[offset + 2] > 3)
            throw new Error("Expected a TLS handshake.");
        const length = input.readUInt16BE(offset + 3);
        if (length > 18432)
            throw new Error("Invalid TLS record length.");
        if (offset + 5 + length > input.length)
            return;
        parts.push(input.subarray(offset + 5, offset + 5 + length));
        total += length;
        offset += 5 + length;
        const hello = Buffer.concat(parts, total);
        if (hello.length < 4)
            continue;
        if (hello[0] !== 1)
            throw new Error("Expected ClientHello.");
        const size = hello.readUIntBE(1, 3) + 4;
        if (size > 65536)
            throw new Error("ClientHello exceeded its limit.");
        if (hello.length < size)
            continue;
        let p = 4;
        const take = (length) => { if (p + length > size)
            throw new Error("Truncated ClientHello."); const value = hello.subarray(p, p + length); p += length; return value; };
        take(34);
        take(take(1)[0]);
        const cipherLength = take(2).readUInt16BE();
        if (!cipherLength || cipherLength % 2)
            throw new Error("Invalid TLS ciphers.");
        take(cipherLength);
        take(take(1)[0]);
        const extensionLength = take(2).readUInt16BE();
        if (p + extensionLength !== size)
            throw new Error("Invalid TLS extensions.");
        let host;
        while (p < size) {
            const type = take(2).readUInt16BE(), extension = take(take(2).readUInt16BE());
            if (type === 0xfe0d || type === 0xffce)
                throw new Error("Encrypted ClientHello is not allowed.");
            if (type === 0) {
                if (host || extension.length < 5 || extension.readUInt16BE(0) !== extension.length - 2 || extension[2] !== 0 || extension.readUInt16BE(3) !== extension.length - 5)
                    throw new Error("Invalid TLS server name.");
                host = extension.subarray(5).toString("ascii").toLowerCase();
                if (!/^[a-z0-9.-]+$/.test(host))
                    throw new Error("Invalid TLS server name.");
            }
        }
        if (!host)
            throw new Error("TLS server name is required.");
        return host;
    }
    return;
}
function stream(socket, id, send, closed) {
    let pending = Buffer.alloc(0);
    const next = () => {
        if (!pending.length) {
            socket.resume();
            return;
        }
        const chunk = pending.subarray(0, 32 * 1024);
        pending = pending.subarray(chunk.length);
        send({ type: "net.data", id, data: chunk.toString("base64") });
    };
    socket.on("data", chunk => { socket.pause(); pending = chunk; next(); });
    socket.on("sideband-net-ack", next);
    socket.on("end", () => send({ type: "net.end", id }));
    socket.once("close", () => { closed(); send({ type: "net.close", id }); });
    socket.on("error", () => socket.destroy());
    socket.setTimeout(10 * 60 * 1000, () => socket.destroy());
}
/** Runs only on the trusted host. The reviewer has no direct network at all. */
export class DockerEgress {
    domains;
    send;
    dial;
    sockets = new Map();
    opening = new Set();
    cancelled = new Set();
    connecting = new Map();
    hellos = new Map();
    stopped = false;
    window = Date.now();
    count = 0;
    constructor(domains, send, dial) {
        this.domains = domains;
        this.send = send;
        this.dial = dial;
        this.domains = egressDomains(domains);
    }
    async receive(packet) {
        if (this.stopped || !idOk(packet.id))
            return;
        const id = packet.id;
        if (packet.type === "net.close" && this.opening.has(id)) {
            this.cancelled.add(id);
            this.connecting.get(id)?.destroy();
            return;
        }
        if (packet.type === "net.open") {
            if (Date.now() - this.window > 60000) {
                this.window = Date.now();
                this.count = 0;
            }
            if (this.sockets.has(id) || this.opening.has(id) || this.sockets.size + this.opening.size >= 24 || ++this.count > 120 || typeof packet.host !== "string" || !egressHostAllowed(packet.host, this.domains)) {
                this.send({ type: "net.error", id });
                return;
            }
            const host = packet.host.toLowerCase();
            this.opening.add(id);
            try {
                let socket;
                if (this.dial)
                    socket = await this.dial(host);
                else {
                    const addresses = await lookup(host, { all: true });
                    if (!addresses.length || addresses.some(entry => !publicAddress(entry.address)))
                        throw new Error("Destination did not resolve exclusively to public addresses.");
                    if (this.stopped || this.cancelled.has(id))
                        return;
                    const address = addresses[0];
                    socket = connect({ host: address.address, port: 443, family: address.family });
                    this.connecting.set(id, socket);
                    await new Promise((resolve, reject) => { const timer = setTimeout(() => { socket.destroy(); reject(new Error("HTTPS connection timed out.")); }, 120000); socket.once("connect", () => { clearTimeout(timer); resolve(); }); socket.once("error", error => { clearTimeout(timer); reject(error); }); socket.once("close", () => { clearTimeout(timer); reject(new Error("HTTPS connection cancelled.")); }); });
                }
                if (this.stopped || this.cancelled.has(id)) {
                    socket.destroy();
                    return;
                }
                this.sockets.set(id, socket);
                this.hellos.set(id, { host, buffer: Buffer.alloc(0), verified: false });
                stream(socket, id, this.send, () => { this.sockets.delete(id); this.hellos.delete(id); });
                socket.setTimeout(120000, () => socket.destroy());
                this.send({ type: "net.ready", id });
            }
            catch {
                this.send({ type: "net.error", id });
            }
            finally {
                this.opening.delete(id);
                this.cancelled.delete(id);
                this.connecting.delete(id);
            }
            return;
        }
        const socket = this.sockets.get(id);
        if (!socket)
            return;
        if (packet.type === "net.ack")
            socket.emit("sideband-net-ack");
        else if (packet.type === "net.data") {
            let chunk = data(packet);
            if (!chunk || socket.writableLength > 1024 * 1024) {
                socket.destroy();
                return;
            }
            const hello = this.hellos.get(id);
            if (!hello.verified) {
                hello.buffer = Buffer.concat([hello.buffer, chunk]);
                try {
                    const name = clientHelloHost(hello.buffer);
                    if (name === undefined) {
                        this.send({ type: "net.ack", id });
                        return;
                    }
                    if (name !== hello.host)
                        throw new Error("TLS server name mismatch.");
                    hello.verified = true;
                    chunk = hello.buffer;
                    hello.buffer = Buffer.alloc(0);
                    socket.setTimeout(10 * 60 * 1000, () => socket.destroy());
                }
                catch {
                    socket.destroy();
                    return;
                }
            }
            socket.write(chunk, () => this.send({ type: "net.ack", id }));
        }
        else if (packet.type === "net.end")
            socket.end();
        else if (packet.type === "net.close")
            socket.destroy();
    }
    close() { this.stopped = true; for (const socket of this.connecting.values())
        socket.destroy(); for (const id of this.opening)
        this.cancelled.add(id); for (const socket of this.sockets.values())
        socket.destroy(); this.sockets.clear(); this.hellos.clear(); }
}
/** Loopback CONNECT proxy inside a network=none container; TLS stays end-to-end. */
export class ContainerProxy {
    send;
    server;
    sockets = new Map();
    pending = new Map();
    constructor(send) {
        this.send = send;
        this.server = createServer({ maxHeaderSize: 8192 }, (_request, response) => { response.writeHead(403); response.end("HTTPS CONNECT only"); });
        this.server.on("connect", (request, socket, head) => {
            const match = /^([a-z0-9.-]+):443$/i.exec(request.url ?? "");
            if (!match || this.sockets.size + this.pending.size >= 24) {
                socket.destroy();
                return;
            }
            const id = randomUUID();
            socket.pause();
            this.pending.set(id, { socket: socket, head });
            socket.once("close", () => { this.pending.delete(id); this.send({ type: "net.close", id }); });
            socket.on("error", () => socket.destroy());
            socket.setTimeout(120000, () => socket.destroy());
            this.send({ type: "net.open", id, host: match[1].toLowerCase() });
        });
    }
    async start() { await new Promise((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", () => resolve()); }); return this.server.address().port; }
    receive(packet) {
        if (!idOk(packet.id))
            return;
        const id = packet.id, pending = this.pending.get(id);
        if (packet.type === "net.ready" && pending) {
            this.pending.delete(id);
            this.sockets.set(id, pending.socket);
            pending.socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            stream(pending.socket, id, this.send, () => this.sockets.delete(id));
            if (pending.head.length)
                this.send({ type: "net.data", id, data: pending.head.toString("base64") });
            else
                pending.socket.resume();
            return;
        }
        const socket = this.sockets.get(id) ?? pending?.socket;
        if (!socket)
            return;
        if (packet.type === "net.ack")
            socket.emit("sideband-net-ack");
        else if (packet.type === "net.data") {
            const chunk = data(packet);
            if (!chunk || socket.writableLength > 1024 * 1024)
                socket.destroy();
            else
                socket.write(chunk, () => this.send({ type: "net.ack", id }));
        }
        else if (packet.type === "net.end")
            socket.end();
        else if (["net.error", "net.close"].includes(packet.type))
            socket.destroy();
    }
    async close() { for (const socket of this.sockets.values())
        socket.destroy(); for (const { socket } of this.pending.values())
        socket.destroy(); await new Promise(resolve => this.server.close(() => resolve())); }
}
//# sourceMappingURL=docker-egress.js.map