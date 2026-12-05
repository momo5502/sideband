import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fields, text } from "./room-protocol.js";
import { dockerProfile } from "./docker-profiles.js";
import { discoveryAuth } from "./reviewer-models.js";
export const profileTransportSafe = (transport) => !!transport && (transport.encrypted === true || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(transport.remoteAddress ?? ""));
/** Shared validation at the server and worker. Never echo credential values in errors. */
export function reviewProfileInput(input) {
    const v = fields(input, ["label", "claudeToken", "ompAuth", "primaryGithubToken", "secondaryGithubToken", "memoryMiB", "cpus", "domains"]);
    if (Buffer.byteLength(JSON.stringify(v)) > 192 * 1024)
        throw new Error("Review profile input exceeds 192 KiB.");
    const token = (key, required = false) => { const value = v[key]; if (value === undefined && !required)
        return undefined; if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 16384 || /\s/.test(value.trim()))
        throw new Error(`Use one token for ${key}, at most 16 KiB.`); return value.trim(); };
    const claudeToken = token("claudeToken", true);
    if (typeof v.ompAuth !== "string" || Buffer.byteLength(v.ompAuth) > 96 * 1024)
        throw new Error("Use an OMP auth export of at most 96 KiB.");
    let auth;
    try {
        auth = JSON.parse(v.ompAuth.replace(/^\uFEFF/, ""));
    }
    catch {
        throw new Error("The OMP auth export is not valid JSON.");
    }
    discoveryAuth(auth);
    const result = { label: text(v.label, "profile label", 100), claudeToken, ompAuth: JSON.stringify(auth) };
    for (const key of ["primaryGithubToken", "secondaryGithubToken"]) {
        const value = token(key);
        if (value)
            result[key] = value;
    }
    // Reuse the local profile's bounds and hostname rules, with inert internal paths.
    const checked = dockerProfile({ id: "validation", label: result.label, image: "sideband-reviewer:validation", claudeTokenFile: join(process.cwd(), "unused"), ompAuthFile: join(process.cwd(), "unused"), ...(v.memoryMiB !== undefined ? { memoryMiB: v.memoryMiB } : {}), ...(v.cpus !== undefined ? { cpus: v.cpus } : {}), ...(v.domains !== undefined ? { domains: v.domains } : {}) });
    return { ...result, memoryMiB: checked.memoryMiB, cpus: checked.cpus, domains: checked.domains };
}
export function storedReviewProfiles(registry) { return registry.all("docker-profile").map(([, profile]) => dockerProfile(profile)); }
export async function createReviewProfile(root, registry, input, image, existing) {
    const value = reviewProfileInput(input), id = `review-${randomUUID()}`, canonical = await realpath(root), base = join(canonical, "review-profile-secrets"), directory = join(base, id);
    let created = false;
    try {
        await mkdir(base, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST")
            throw error; });
        const info = await lstat(base);
        if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== "win32" && (info.mode & 0o077) !== 0 || await realpath(base) !== base)
            throw new Error("Unsafe profile storage.");
        await mkdir(directory, { mode: 0o700 });
        created = true;
        const paths = {};
        for (const [key, file] of [["claudeToken", "claude-token"], ["ompAuth", "omp-auth.json"], ["primaryGithubToken", "github-primary"], ["secondaryGithubToken", "github-secondary"]]) {
            const secret = value[key];
            if (!secret)
                continue;
            const path = join(directory, file), handle = await open(path, "wx", 0o600);
            try {
                await handle.writeFile(secret, "utf8");
                await handle.sync();
            }
            finally {
                await handle.close();
            }
            paths[`${key}File`] = path;
        }
        const profile = dockerProfile({ id, label: value.label, image, claudeTokenFile: paths.claudeTokenFile, ompAuthFile: paths.ompAuthFile, primaryGithubTokenFile: paths.primaryGithubTokenFile, secondaryGithubTokenFile: paths.secondaryGithubTokenFile, memoryMiB: value.memoryMiB, cpus: value.cpus, domains: value.domains });
        await registry.change(() => { if (new Set([...existing, ...storedReviewProfiles(registry)].map(row => row.id)).size >= 8)
            throw new Error("Profile limit reached."); registry.put("docker-profile", id, profile); });
        return profile;
    }
    catch {
        const inside = relative(canonical, directory);
        if (created && inside && !inside.startsWith("..") && !isAbsolute(inside))
            await rm(directory, { recursive: true, force: true }).catch(() => { });
        throw new Error("Could not save the review profile. Check worker storage permissions and the eight-profile limit.");
    }
}
//# sourceMappingURL=review-profile.js.map