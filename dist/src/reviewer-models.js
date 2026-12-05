import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { reviewerPackage } from "./reviewer-build.js";
import { boundedFile } from "./docker-profiles.js";
import { dockerCommand, inspectReviewImage } from "./docker-session.js";
import { modelEntries } from "./model-discovery.js";
/** Native getAvailable filters on configured provider auth, not an inference call.
 * Use placeholders so discovery needs neither token refresh nor real tokens. */
export function discoveryAuth(input) {
    const value = input;
    if (!value || value.version !== 1 || !Array.isArray(value.credentials) || value.credentials.length > 256)
        throw new Error("Use an OMP auth export (version 1) for model discovery.");
    const credentials = [], seen = new Set();
    for (const entry of value.credentials) {
        if (!entry || typeof entry.provider !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(entry.provider))
            continue;
        const type = entry.credential?.type, key = `${entry.provider}:${type}`;
        if (!["api_key", "oauth"].includes(String(type)) || seen.has(key))
            continue;
        seen.add(key);
        credentials.push({ provider: entry.provider, credential: type === "api_key" ? { type, key: "sideband-offline-catalog-placeholder" } : { type, access: "sideband-offline-catalog-placeholder", refresh: "sideband-offline-catalog-placeholder", expires: Date.now() + 86400000, accountId: "sideband-offline-catalog" } });
    }
    if (!credentials.length)
        throw new Error("The OMP export contains no supported provider credentials.");
    return JSON.stringify({ version: 1, credentials });
}
export async function reviewerModels(entry, profile, signal) {
    const image = await inspectReviewImage(profile.image, signal);
    const { root } = await reviewerPackage(entry), script = await readFile(join(root, "containers/reviewer/probe-models.mjs"), "utf8"), auth = await boundedFile(profile.ompAuthFile, 128 * 1024), name = `sideband-models-${randomUUID()}`;
    let parsed;
    try {
        parsed = JSON.parse(auth);
    }
    catch {
        throw new Error("The OMP auth export is not valid JSON.");
    }
    const providers = discoveryAuth(parsed);
    try {
        const output = await new Promise((resolve, reject) => {
            const child = execFile("docker", ["run", "--pull", "never", "--rm", "--interactive", "--name", name, "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000", "--memory", "768m", "--cpus", "1", "--pids-limit", "128", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=128m,mode=1777", ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"].flatMap(name => ["--env", `${name}=`]), image, "node", "--input-type=module", "-e", script], { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, signal }, (error, stdout) => error ? reject(new Error("OMP model discovery failed. Check this profile's auth export and reviewer image.")) : resolve(stdout));
            child.stdin.on("error", () => { });
            child.stdin.end(providers);
        });
        let catalog;
        try {
            catalog = JSON.parse(output);
        }
        catch {
            throw new Error("OMP returned an invalid model catalog.");
        }
        return { models: modelEntries("omp", catalog?.models), at: Date.now() };
    }
    finally {
        await dockerCommand(["rm", "--force", name]).catch(() => { });
    }
}
//# sourceMappingURL=reviewer-models.js.map