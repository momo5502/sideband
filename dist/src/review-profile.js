import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rm, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fields, text } from "./room-protocol.js";
import { dockerProfile } from "./docker-profiles.js";
import { discoveryAuth } from "./reviewer-models.js";
const secretFiles = { claudeToken: "claude-token", ompAuth: "omp-auth.json", idaLicense: "ida-license.hexlic", primaryGithubToken: "github-primary", secondaryGithubToken: "github-secondary" };
export function reviewProfilePatch(input) {
    const v = fields(input, ["label", "memoryMiB", "cpus", "domains", "idaInstallerPath", ...Object.keys(secretFiles)]), placeholder = { label: "validation", claudeToken: "validation", ompAuth: '{"version":1,"credentials":[{"provider":"validation","credential":{"type":"api_key"}}]}', idaInstallerPath: join(process.cwd(), "ida-pro_95_x64linux.run"), idaLicense: "validation" };
    if (v.claudeToken === null || v.ompAuth === null || v.idaLicense === null)
        throw new Error("Claude, OMP and IDA credentials are required. Replace them instead of removing them.");
    const checked = reviewProfileInput({ ...placeholder, ...Object.fromEntries(Object.entries(v).filter(([, value]) => value !== null)) }), result = {};
    for (const key of Object.keys(v))
        result[key] = v[key] === null ? null : checked[key];
    if (["label", "memoryMiB", "cpus", "domains", "idaInstallerPath"].some(key => v[key] === null))
        throw new Error("Profile settings cannot be removed.");
    return result;
}
export function parseReviewProfileSettings(input) {
    const v = fields(input, ["id", "label", "memoryMiB", "cpus", "domains", "idaInstallerConfigured", "version", "editable", "secrets"]), secrets = fields(v.secrets, Object.keys(secretFiles));
    if (typeof v.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(v.id) || !Number.isSafeInteger(v.version) || Number(v.version) < 1 || typeof v.editable !== "boolean" || typeof v.idaInstallerConfigured !== "boolean" || Object.keys(secretFiles).some(key => typeof secrets[key] !== "boolean"))
        throw new Error("Invalid review profile settings.");
    const config = reviewProfilePatch({ label: v.label, memoryMiB: v.memoryMiB, cpus: v.cpus, domains: v.domains });
    return { id: v.id, label: config.label, memoryMiB: config.memoryMiB, cpus: config.cpus, domains: config.domains, idaInstallerConfigured: v.idaInstallerConfigured, version: Number(v.version), editable: v.editable, secrets: secrets };
}
export async function reviewProfileSettings(registry, profile) {
    const secrets = {};
    for (const key of Object.keys(secretFiles)) {
        const path = profile[`${key}File`];
        secrets[key] = !!path && await stat(path).then(info => info.isFile() && info.size > 0, () => false);
    }
    return { id: profile.id, label: profile.label, memoryMiB: profile.memoryMiB, cpus: profile.cpus, domains: profile.domains, idaInstallerConfigured: !!profile.idaInstallerFile, version: registry.get("docker-profile-version", profile.id) ?? 1, editable: !!registry.get("docker-profile", profile.id), secrets };
}
/** Called through the worker's serialized editor queue. Existing values are never returned. */
export async function editReviewProfile(root, registry, id, input, version) {
    const patch = reviewProfilePatch(input), stored = registry.get("docker-profile", id);
    if (!stored)
        throw new Error("Edit manual profiles in the worker's docker-reviews.json file.");
    if (!Number.isSafeInteger(version) || version < 1 || (registry.get("docker-profile-version", id) ?? 1) !== version)
        throw new Error("The profile changed. Reopen it before saving.");
    const canonical = await realpath(root), base = join(canonical, "review-profile-secrets"), directory = join(base, id);
    if (!/^review-[a-f0-9-]{36}$/.test(id))
        throw new Error("Invalid saved profile ID.");
    try {
        for (const path of [base, directory]) {
            const info = await lstat(path);
            if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path || process.platform !== "win32" && (info.mode & 0o077) !== 0)
                throw new Error("Unsafe profile storage.");
        }
    }
    catch {
        throw new Error("Profile storage is missing or unsafe. Check worker directory permissions.");
    }
    const settings = Object.fromEntries(Object.entries(patch).filter(([key]) => !(key in secretFiles) && key !== "idaInstallerPath"));
    const profile = dockerProfile({ ...stored, ...settings, ...("idaInstallerPath" in patch ? { idaInstallerFile: patch.idaInstallerPath } : {}) });
    try {
        for (const key of Object.keys(secretFiles)) {
            if (!(key in patch))
                continue;
            const path = join(directory, secretFiles[key]), property = `${key}File`;
            if (stored[property] && stored[property] !== path)
                throw new Error("Unsafe saved credential path.");
            profile[property] = path;
            const temporary = join(directory, `.${secretFiles[key]}-${randomUUID()}.tmp`);
            let handle;
            try {
                handle = await open(temporary, "wx", 0o600);
                await handle.writeFile(patch[key] ?? "", "utf8");
                await handle.sync();
                await handle.close();
                handle = undefined;
                await rename(temporary, path);
            }
            finally {
                await handle?.close().catch(() => { });
                await unlink(temporary).catch(() => { });
            }
        }
        await registry.change(() => { registry.put("docker-profile", id, profile); registry.put("docker-profile-version", id, version + 1); });
        return profile;
    }
    catch {
        throw new Error("Could not finish saving the profile. Check worker storage and retry the edit.");
    }
}
export const profileTransportSafe = (transport) => !!transport && (transport.encrypted === true || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(transport.remoteAddress ?? ""));
/** Shared validation at the server and worker. Never echo credential values in errors. */
export function reviewProfileInput(input) {
    const v = fields(input, ["label", "claudeToken", "ompAuth", "idaInstallerPath", "idaLicense", "primaryGithubToken", "secondaryGithubToken", "memoryMiB", "cpus", "domains"]);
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
    if (typeof v.idaLicense !== "string" || !v.idaLicense.trim() || Buffer.byteLength(v.idaLicense) > 32 * 1024)
        throw new Error("Use an IDA .hexlic file of at most 32 KiB.");
    const idaInstallerPath = text(v.idaInstallerPath, "IDA installer path", 4096);
    const result = { label: text(v.label, "profile label", 100), claudeToken, ompAuth: JSON.stringify(auth), idaInstallerPath, idaLicense: v.idaLicense };
    for (const key of ["primaryGithubToken", "secondaryGithubToken"]) {
        const value = token(key);
        if (value)
            result[key] = value;
    }
    // Reuse the local profile's bounds, path and hostname rules with inert credential paths.
    const checked = dockerProfile({ id: "validation", label: result.label, image: "sideband-reviewer:validation", claudeTokenFile: join(process.cwd(), "unused"), ompAuthFile: join(process.cwd(), "unused"), idaInstallerFile: result.idaInstallerPath, idaLicenseFile: join(process.cwd(), "unused.hexlic"), ...(v.memoryMiB !== undefined ? { memoryMiB: v.memoryMiB } : {}), ...(v.cpus !== undefined ? { cpus: v.cpus } : {}), ...(v.domains !== undefined ? { domains: v.domains } : {}) });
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
        for (const [key, file] of Object.entries(secretFiles)) {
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
        const profile = dockerProfile({ id, label: value.label, image, claudeTokenFile: paths.claudeTokenFile, ompAuthFile: paths.ompAuthFile, idaInstallerFile: value.idaInstallerPath, idaLicenseFile: paths.idaLicenseFile, primaryGithubTokenFile: paths.primaryGithubTokenFile, secondaryGithubTokenFile: paths.secondaryGithubTokenFile, memoryMiB: value.memoryMiB, cpus: value.cpus, domains: value.domains });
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