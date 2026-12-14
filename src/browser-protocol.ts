import { HANDSHAKE_TIMEOUT_MS, REQUEST_TIMEOUT_MS, CONTROL_TIMEOUT_MS } from "./timeouts.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { AgentIdentity, Room, SignedMessage, PresenceEvent, Login } from "./room-protocol.js";

const encode = (value: string) => new TextEncoder().encode(value);
export const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unbase64 = (value: string): Uint8Array => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
export const randomId = (): string => base64(crypto.getRandomValues(new Uint8Array(24)));
const prefix = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
export function browserIdentity(key: Uint8Array, name?: string): AgentIdentity {
  const der = new Uint8Array(44); der.set(prefix); der.set(ed25519.getPublicKey(key), 12);
  return { id: `agent-${base64(sha256(der))}`, ...(name ? { name } : {}), publicKey: base64(der) };
}
const proof = (m: Pick<SignedMessage, "id" | "roomId" | "sender" | "text">) => JSON.stringify(["sideband.message", 1, m.id, m.roomId, m.sender.id, m.sender.name ?? null, m.text]);
export function browserVerify(message: SignedMessage): boolean {
  try {
    const der = unbase64(message.sender.publicKey);
    return der.length === 44 && prefix.every((byte, i) => byte === der[i]) &&
      message.sender.id === `agent-${base64(sha256(der))}` && Number.isFinite(message.createdAt) &&
      typeof message.id === "string" && typeof message.roomId === "string" && typeof message.text === "string" && encode(message.text).length <= 8192 &&
      ed25519.verify(unbase64(message.signature), encode(proof(message)), der.slice(12), { zip215: false });
  } catch { return false; }
}
export class BrowserRoomClient {
  identity: AgentIdentity;
  room: Room | null = null;
  readonly joinedRooms = new Map<string, Room>();
  onMessage: (message: SignedMessage) => void = () => {};
  onPresence: (event: PresenceEvent) => void = () => {};
  onClose: (event?: CloseEvent) => void = () => {};
  onError: (error: Error) => void = () => {};
  onControl: (event: string, data: any) => void = () => {};
  onRoomsChanged: () => void = () => {};
  private socket?: WebSocket;
  private authenticated = false;
  private multiRoom = false;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private connecting?: { socket: WebSocket; cancel: () => void };
  constructor(private readonly endpoint: string, private readonly password: string, name: string,
    private readonly key: Uint8Array = crypto.getRandomValues(new Uint8Array(32)), private readonly makeSocket = (url: string) => new WebSocket(url)) {
    if (!/^sb1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(password)) throw new Error("Copy the complete sb1. password from the server.");
    if (name && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) throw new Error("Names use letters, digits, underscores and hyphens (up to 64 characters).");
    this.identity = browserIdentity(key, name || undefined);
  }
  private release(socket: WebSocket): boolean {
    if (this.socket !== socket) return false;
    this.socket = undefined; this.authenticated = false;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error("Connection lost. Check history before resending.")); }
    this.pending.clear(); return true;
  }
  /** Abandon a transport synchronously; late events from it cannot affect the replacement. */
  resetConnection(): void {
    const socket = this.socket; if (!socket) return;
    this.release(socket);
    if (this.connecting?.socket === socket) { const cancel = this.connecting.cancel; this.connecting = undefined; cancel(); }
    try { socket.close(); } catch { /* The transport is already unusable. */ }
  }
  async connect(): Promise<void> {
    if (this.socket) throw new Error("Already connected.");
    const socket = this.makeSocket(this.endpoint); this.socket = socket;
    socket.addEventListener("message", event => {
      if (this.socket !== socket) return;
      try {
        const packet = JSON.parse(String(event.data));
        if (packet.v !== 1) throw new Error("Unsupported server protocol.");
        const pending = this.pending.get(packet.id);
        if (pending) {
          clearTimeout(pending.timer); this.pending.delete(packet.id);
          if (packet.error) pending.reject(Object.assign(new Error(packet.error.message), { code: packet.error.code })); else pending.resolve(packet.result);
        } else if (this.authenticated && packet.event === "message") {
          if (!browserVerify(packet.data)) throw new Error("Rejected a message with an invalid signature.");
          if (this.joinedRooms.has(packet.data.roomId) && packet.data.sender.id !== this.identity.id) this.onMessage(packet.data);
        } else if (this.authenticated && packet.event === "presence" && this.joinedRooms.has(packet.data.roomId) && (packet.data.participant.id !== this.identity.id || packet.data.kind === "renamed")) {
          if (packet.data.rename?.kind === "room") {
            const room = this.joinedRooms.get(packet.data.roomId)!;
            this.joinedRooms.set(room.id, { ...room, name: packet.data.rename.newName });
            if (this.room?.id === room.id) this.room = this.joinedRooms.get(room.id)!;
          }
          this.onPresence(packet.data);
        } else if (this.authenticated && typeof packet.event === "string" && packet.event.startsWith("control.")) {
          this.onControl(packet.event, packet.data);
        } else if (this.authenticated && packet.event === "identity.changed") {
          if (packet.data.id !== this.identity.id || packet.data.publicKey !== this.identity.publicKey) throw new Error("Invalid renamed identity.");
          this.identity = { ...this.identity, name: packet.data.name };
        } else if (this.authenticated && packet.event === "rooms.changed") {
          this.onRoomsChanged();
        }
      } catch (error) { this.onError(error instanceof Error ? error : new Error("Invalid server message.")); }
    });
    socket.addEventListener("close", event => {
      if (!this.release(socket)) return;
      this.onClose(event);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => { socket.close(); done(new Error("Connection timed out.")); }, HANDSHAKE_TIMEOUT_MS);
        const done = (error?: Error) => {
          if (settled) return; settled = true; clearTimeout(timer);
          if (this.connecting?.socket === socket) this.connecting = undefined;
          error ? reject(error) : resolve();
        };
        this.connecting = { socket, cancel: () => done(new Error("Connection replaced.")) };
        socket.addEventListener("open", () => done(), { once: true });
        socket.addEventListener("error", () => done(new Error("Cannot connect to this server.")), { once: true });
        socket.addEventListener("close", () => done(new Error("Connection closed.")), { once: true });
      });
      const [, fingerprint, secret] = this.password.split(".");
      const hello = await this.request<{ challenge: string; fingerprint: string }>("hello", { publicKey: this.identity.publicKey, ...(this.identity.name ? { name: this.identity.name } : {}) });
      if (hello.fingerprint !== fingerprint) throw new Error("The saved password belongs to a different server certificate. Enter this server's current password.");
      if (!/^[A-Za-z0-9_-]{43}$/.test(hello.challenge)) throw new Error("Invalid server challenge.");
      const signature = base64(ed25519.sign(encode(JSON.stringify(["sideband.login", 1, hello.challenge, fingerprint, this.identity.id, this.identity.name ?? null])), this.key));
      const login = await this.request<Login>("authenticate", { secret, signature });
      if (login.identity.id !== this.identity.id || login.identity.publicKey !== this.identity.publicKey) throw new Error("Invalid server identity response.");
      this.identity = { ...this.identity, name: login.identity.name };
      this.authenticated = true; this.room = login.room; this.joinedRooms.clear();
      for (const room of login.rooms ?? (login.room ? [login.room] : [])) this.joinedRooms.set(room.id, room);
      this.multiRoom = !!login.rooms?.length;
    } catch (error) { socket.close(); throw error; }
  }
  request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = method.startsWith("control.") ? CONTROL_TIMEOUT_MS + 60_000 : REQUEST_TIMEOUT_MS): Promise<T> {
    if (this.socket?.readyState !== 1) return Promise.reject(new Error("Disconnected."));
    const id = randomId();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Request timed out. Check history before resending.")); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.send(JSON.stringify({ v: 1, id, method, params }));
    });
  }
  async probe(timeoutMs = 4000): Promise<void> { await this.request("rooms", {}, timeoutMs); }
  rooms(): Promise<Room[]> { return this.request("rooms"); }
  async join(room: string): Promise<Room> {
    const joined = await this.request<Room>("join", { room }); this.room = joined; this.multiRoom = false;
    this.joinedRooms.clear(); this.joinedRooms.set(joined.id, joined); return joined;
  }
  async subscribe(room: string): Promise<Room> {
    let joined: Room;
    try { joined = await this.request<Room>("subscribe", { room }); }
    catch (error) {
      if ((error as { code?: string }).code === "UNKNOWN_METHOD") throw new Error("Update the Sideband server to support multiple browser rooms.");
      throw error;
    }
    this.multiRoom = true;
    this.joinedRooms.set(joined.id, joined); this.room = joined; return joined;
  }
  async leave(): Promise<void> {
    const room = this.room; if (!room) return;
    await this.request(this.multiRoom ? "room_leave" : "leave", this.multiRoom ? { room: room.id } : {});
    if (this.multiRoom) this.joinedRooms.delete(room.id); else this.joinedRooms.clear();
    if (this.room?.id === room.id) this.room = null;
  }
  async history(): Promise<SignedMessage[]> {
    const room = this.room; if (!room) throw new Error("Join a room first.");
    const messages = await this.request<SignedMessage[]>(this.multiRoom ? "room_history" : "history", this.multiRoom ? { room: room.id } : {});
    if (!Array.isArray(messages) || !messages.every(message => message.roomId === room.id && browserVerify(message))) throw new Error("Invalid history signatures.");
    return messages;
  }
  async send(text: string): Promise<SignedMessage> {
    if (!this.room) throw new Error("Join a room first.");
    if (!text.trim() || encode(text).length > 8192) throw new Error("Message must be nonempty and at most 8192 UTF-8 bytes.");
    const unsigned = { id: randomId(), roomId: this.room.id, sender: this.identity, text };
    const message = { ...unsigned, signature: base64(ed25519.sign(encode(proof(unsigned)), this.key)), createdAt: Date.now() };
    await this.request(this.multiRoom ? "room_send" : "send", { ...(this.multiRoom ? { room: message.roomId } : {}), id: message.id, text, signature: message.signature }); return message;
  }
  disconnect(): void {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify({ v: 1, id: randomId(), method: "logout", params: {} }));
    this.resetConnection(); this.room = null; this.joinedRooms.clear();
  }
}
