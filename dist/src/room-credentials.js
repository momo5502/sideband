import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { RoomError } from "./room-protocol.js";
export const MAX_ROOM_CREDENTIAL_TTL = 24 * 60 * 60;
/** Only token digests are durable. The administrator's credential is never delegated. */
export class RoomCredentials {
    fingerprint;
    store;
    revoked;
    grants = new Map();
    operations = Promise.resolve();
    generations = new Map();
    constructor(fingerprint, store, revoked) {
        this.fingerprint = fingerprint;
        this.store = store;
        this.revoked = revoked;
        for (const [id, grant] of store?.all("room-credential") ?? []) {
            if (grant.id === id && typeof grant.name === "string" && grant.fingerprint === fingerprint && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(grant.digest))
                this.grants.set(id, grant);
        }
    }
    serial(task) {
        const operation = this.operations.then(task);
        this.operations = operation.then(() => { }, () => { });
        return operation;
    }
    valid(id) {
        const grant = this.grants.get(id);
        return grant && grant.expiresAt > Date.now() ? grant : undefined;
    }
    authenticate(id, secret, identityId) {
        const grant = this.valid(id);
        if (!grant || grant.identityId !== identityId || typeof secret !== "string")
            return;
        const digest = createHash("sha256").update(secret).digest();
        return timingSafeEqual(digest, Buffer.from(this.grants.get(id).digest, "hex")) ? grant : undefined;
    }
    issue(input, ttlSeconds = MAX_ROOM_CREDENTIAL_TTL) {
        if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > MAX_ROOM_CREDENTIAL_TTL)
            throw new RoomError("INVALID_ARGUMENT", "Room credential lifetime must be 60-86400 seconds.");
        const generation = this.generations.get(input.agentId) ?? 0;
        return this.serial(async () => {
            if ((this.generations.get(input.agentId) ?? 0) !== generation)
                throw new RoomError("FORBIDDEN", "This job no longer permits room credentials.");
            const expired = [...this.grants.values()].filter(grant => grant.expiresAt <= Date.now() || grant.agentId === input.agentId);
            if (this.grants.size - expired.length >= 4096)
                throw new RoomError("CAPACITY", "Room credential capacity reached.");
            const secret = randomBytes(32).toString("base64url"), id = randomUUID();
            const grant = { ...input, id, expiresAt: Date.now() + ttlSeconds * 1000, digest: createHash("sha256").update(secret).digest("hex"), fingerprint: this.fingerprint };
            await this.store?.change(() => {
                // Also prune credentials which expired while the server was offline.
                for (const [key, value] of this.store.all("room-credential"))
                    if (value.fingerprint !== this.fingerprint || value.expiresAt <= Date.now() || value.agentId === input.agentId)
                        this.store.remove("room-credential", key);
                this.store.put("room-credential", id, grant);
            });
            for (const previous of expired) {
                this.grants.delete(previous.id);
                this.revoked(previous.id);
            }
            if ((this.generations.get(input.agentId) ?? 0) !== generation)
                throw new RoomError("FORBIDDEN", "This job no longer permits room credentials.");
            this.grants.set(id, grant);
            const { digest: _digest, fingerprint: _fingerprint, ...publicGrant } = grant;
            return { ...publicGrant, password: `sbr1.${this.fingerprint}.${id}.${secret}` };
        });
    }
    revokeAgent(agentId) {
        this.generations.set(agentId, (this.generations.get(agentId) ?? 0) + 1);
        // Fail closed immediately, even while SQLite is busy or another issuance is pending.
        for (const grant of this.grants.values())
            if (grant.agentId === agentId) {
                this.grants.delete(grant.id);
                this.revoked(grant.id);
            }
        return this.serial(async () => {
            await this.store?.change(() => { for (const [id, grant] of this.store.all("room-credential"))
                if (grant.agentId === agentId)
                    this.store.remove("room-credential", id); });
            // An issuance queued before this revocation may have completed during the await.
            for (const grant of this.grants.values())
                if (grant.agentId === agentId) {
                    this.grants.delete(grant.id);
                    this.revoked(grant.id);
                }
        });
    }
    async idle() { await this.operations; }
}
//# sourceMappingURL=room-credentials.js.map