import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { RoomError } from "./room-protocol.js";
import type { Registry } from "./persistence.js";

export type RoomGrant = { id: string; agentId: string; machineId: string; roomId: string; identityId: string; name: string; expiresAt: number };
export type RoomCredential = RoomGrant & { password: string };
type StoredGrant = RoomGrant & { digest: string; fingerprint: string };
export const MAX_ROOM_CREDENTIAL_TTL = 24 * 60 * 60;

/** Only token digests are durable. The administrator's credential is never delegated. */
export class RoomCredentials {
  private readonly grants = new Map<string, StoredGrant>();
  private operations = Promise.resolve();
  private readonly generations = new Map<string, number>();
  constructor(private readonly fingerprint: string, private readonly store: Registry | undefined, private readonly revoked: (id: string) => void) {
    for (const [id, grant] of store?.all<StoredGrant>("room-credential") ?? []) {
      if (grant.id === id && typeof grant.name === "string" && grant.fingerprint === fingerprint && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(grant.digest)) this.grants.set(id, grant);
    }
  }
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.operations.then(task); this.operations = operation.then(() => {}, () => {}); return operation;
  }
  valid(id: string): RoomGrant | undefined {
    const grant = this.grants.get(id); return grant && grant.expiresAt > Date.now() ? grant : undefined;
  }
  authenticate(id: string, secret: unknown, identityId: string): RoomGrant | undefined {
    const grant = this.valid(id);
    if (!grant || grant.identityId !== identityId || typeof secret !== "string") return;
    const digest = createHash("sha256").update(secret).digest();
    return timingSafeEqual(digest, Buffer.from(this.grants.get(id)!.digest, "hex")) ? grant : undefined;
  }
  issue(input: Omit<RoomGrant, "id" | "expiresAt">, ttlSeconds = MAX_ROOM_CREDENTIAL_TTL): Promise<RoomCredential> {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > MAX_ROOM_CREDENTIAL_TTL) throw new RoomError("INVALID_ARGUMENT", "Room credential lifetime must be 60-86400 seconds.");
    const generation = this.generations.get(input.agentId) ?? 0;
    return this.serial(async () => {
      if ((this.generations.get(input.agentId) ?? 0) !== generation) throw new RoomError("FORBIDDEN", "This job no longer permits room credentials.");
      const expired = [...this.grants.values()].filter(grant => grant.expiresAt <= Date.now() || grant.agentId === input.agentId);
      if (this.grants.size - expired.length >= 4096) throw new RoomError("CAPACITY", "Room credential capacity reached.");
      const secret = randomBytes(32).toString("base64url"), id = randomUUID();
      const grant: StoredGrant = { ...input, id, expiresAt: Date.now() + ttlSeconds * 1000, digest: createHash("sha256").update(secret).digest("hex"), fingerprint: this.fingerprint };
      await this.store?.change(() => {
        // Also prune credentials which expired while the server was offline.
        for (const [key, value] of this.store!.all<StoredGrant>("room-credential")) if (value.fingerprint !== this.fingerprint || value.expiresAt <= Date.now() || value.agentId === input.agentId) this.store!.remove("room-credential", key);
        this.store!.put("room-credential", id, grant);
      });
      for (const previous of expired) { this.grants.delete(previous.id); this.revoked(previous.id); }
      if ((this.generations.get(input.agentId) ?? 0) !== generation) throw new RoomError("FORBIDDEN", "This job no longer permits room credentials.");
      this.grants.set(id, grant);
      const { digest: _digest, fingerprint: _fingerprint, ...publicGrant } = grant;
      return { ...publicGrant, password: `sbr1.${this.fingerprint}.${id}.${secret}` };
    });
  }
  revokeAgent(agentId: string): Promise<void> {
    this.generations.set(agentId, (this.generations.get(agentId) ?? 0) + 1);
    // Fail closed immediately, even while SQLite is busy or another issuance is pending.
    for (const grant of this.grants.values()) if (grant.agentId === agentId) { this.grants.delete(grant.id); this.revoked(grant.id); }
    return this.serial(async () => {
      await this.store?.change(() => { for (const [id, grant] of this.store!.all<StoredGrant>("room-credential")) if (grant.agentId === agentId) this.store!.remove("room-credential", id); });
      // An issuance queued before this revocation may have completed during the await.
      for (const grant of this.grants.values()) if (grant.agentId === agentId) { this.grants.delete(grant.id); this.revoked(grant.id); }
    });
  }
  async idle(): Promise<void> { await this.operations; }
}
