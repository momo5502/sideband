import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile, copyFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { dockerCommand, inspectReviewImage } from "./docker-session.js";
import { terminateTree } from "./process-tree.js";
const assets = ["package.json", ...['sideband.cjs', 'sideband-omp.cjs', 'sideband-pi.cjs', 'THIRD_PARTY_NOTICES.txt'].map(file => `dist/${file}`), ...["Dockerfile", "Dockerfile.dockerignore", "install-harnesses.mjs", "install-analysis.mjs", "analysis-fixture.c", "analysis-smoke.mjs", "ghidrasql", "reviewer-askpass", "versions.json", "sideband", "entrypoint", "smoke.mjs", "omp-schema.mjs", "claude-shell-smoke.mjs"].map(file => `containers/reviewer/${file}`)];
export async function reviewerPackage(entry) {
    let root = dirname(await realpath(entry));
    for (let i = 0; i < 6; i++) {
        try {
            const p = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
            if (p.name === "sideband" && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(p.version))
                return { root, version: p.version };
        }
        catch { }
        const parent = dirname(root);
        if (parent === root)
            break;
        root = parent;
    }
    throw new Error("Could not locate the installed Sideband build assets.");
}
export async function reviewerContext(root, parent) {
    root = await realpath(root);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const context = await mkdtemp(join(parent, "context-"));
    try {
        let total = 0;
        for (const name of assets) {
            const source = await realpath(join(root, name)), part = relative(root, source), info = await stat(source);
            if (part.startsWith("..") || isAbsolute(part) || !info.isFile() || info.size > 16 * 1024 * 1024 || (total += info.size) > 48 * 1024 * 1024)
                throw new Error("Invalid installed reviewer build asset.");
            const target = join(context, name);
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            await copyFile(source, target);
        }
        return context;
    }
    catch (error) {
        await rm(context, { recursive: true, force: true });
        throw error;
    }
}
export class ReviewerBuild {
    entry;
    cache;
    safe;
    done;
    settled;
    state = { phase: "idle", log: "" };
    task;
    abort;
    builderKnown = false;
    name;
    constructor(entry, machine, cache, safe, done, settled = async () => { }) {
        this.entry = entry;
        this.cache = cache;
        this.safe = safe;
        this.done = done;
        this.settled = settled;
        this.name = `sideband-review-build-${machine}`;
    }
    append(text) { this.state.log = (this.state.log + text).slice(-32768); }
    start(profile) {
        if (this.task)
            throw new Error("A reviewer image build is already running on this worker.");
        this.state = { phase: "building", profile, log: "Builder limit: 4 GiB, 2 CPUs. Building the installed Sideband package.\n" };
        this.abort = new AbortController();
        this.builderKnown = false;
        let phase = "done";
        this.task = this.build(profile).catch(error => { phase = this.abort?.signal.aborted ? "cancelled" : "failed"; this.state.error = phase === "cancelled" ? "Build cancelled; cache and existing images were preserved." : error instanceof Error ? error.message : "Reviewer image build failed."; this.append(`${this.state.error}\n`); }).finally(async () => { if (this.builderKnown)
            await this.command(["buildx", "stop", this.name]).catch(() => { }); await this.settled().catch(() => this.append("Could not clear the build marker; restart the worker before resuming reviews.\n")); this.state.phase = phase; this.task = undefined; });
        return this.state;
    }
    command(args, signal) { return dockerCommand(args, signal); }
    async run(args) {
        const signal = this.abort.signal;
        signal.throwIfAborted();
        return new Promise((resolve, reject) => {
            let output = "";
            const child = spawn("docker", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
            const abort = () => terminateTree(child), timer = setTimeout(abort, 45 * 60 * 1000);
            signal.addEventListener("abort", abort, { once: true });
            const data = (chunk) => { const text = chunk.toString("utf8"); output = (output + text).slice(-1024 * 1024); this.append(text); };
            child.stdout.on("data", data);
            child.stderr.on("data", data);
            const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
            child.once("error", () => { cleanup(); reject(new Error("Docker could not start. Check the Linux engine and buildx installation.")); });
            child.once("close", code => { cleanup(); code === 0 && !signal.aborted ? resolve(output) : reject(new Error("Reviewer image build failed. See the build log.")); });
        });
    }
    async build(profile) {
        await this.safe();
        this.abort.signal.throwIfAborted();
        const engine = (await this.command(["info", "--format", "{{.OSType}}"], this.abort.signal)).trim();
        if (engine !== "linux")
            throw new Error('Reviewer images require the Docker Linux container engine. In Docker Desktop choose "Switch to Linux containers", then retry. Verify docker info --format "{{.OSType}}" prints linux.');
        let contextName = "unknown";
        try {
            const name = (await this.command(["context", "show"], this.abort.signal)).trim();
            if (/^[a-zA-Z0-9._-]{1,128}$/.test(name))
                contextName = name;
        }
        catch { }
        this.abort.signal.throwIfAborted();
        this.append(`Worker Docker engine: linux; context: ${contextName}.\n`);
        const { root, version } = await reviewerPackage(this.entry), image = `sideband-reviewer:sideband-${version}`;
        this.state.image = image;
        const context = await reviewerContext(root, this.cache);
        try {
            let existing = "";
            try {
                existing = await this.command(["buildx", "inspect", this.name]);
            }
            catch { }
            const exists = !!existing;
            if (exists) {
                if (!/^Driver:\s+docker-container\s*$/m.test(existing))
                    throw new Error("Unexpected reviewer builder driver.");
                this.builderKnown = true;
            }
            // BuildKit is privileged: only the fixed, trusted package context may reach it.
            if (!exists) {
                const config = join(this.cache, "buildkitd.toml");
                await writeFile(config, "[worker.oci]\nmax-parallelism = 1\n", { mode: 0o600 });
                await this.run(["buildx", "create", "--name", this.name, "--driver", "docker-container", "--driver-opt", "memory=4g,cpu-quota=200000", "--buildkitd-config", config]);
                this.builderKnown = true;
            }
            try {
                await this.run(["buildx", "inspect", "--bootstrap", this.name]);
            }
            catch (error) {
                // Remove only our validated docker-container builder; retain its cache volume.
                try {
                    await this.command(["buildx", "rm", "--keep-state", "--force", this.name]);
                    this.builderKnown = false;
                    this.append("Removed the failed reviewer builder registration; cache and images were preserved. Retry the build after checking the Docker Linux engine.\n");
                }
                catch {
                    this.append("Could not remove the failed reviewer builder registration; its cache and images were kept.\n");
                }
                throw error;
            }
            const [builder] = JSON.parse(await this.command(["container", "inspect", `buildx_buildkit_${this.name}0`]));
            if (builder?.HostConfig?.Memory !== 4 * 1024 ** 3 || builder.HostConfig.CpuQuota !== 200000)
                throw new Error("The reviewer builder does not match its saved resource limits.");
            this.builderKnown = true;
            await this.run(["buildx", "build", "--builder", this.name, "--load", "--pull=false", "--progress", "plain", ...['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap(name => ['--build-arg', `${name}=`]), "-f", join(context, "containers/reviewer/Dockerfile"), "-t", image, context]);
            this.abort.signal.throwIfAborted();
            await inspectReviewImage(image, undefined, (args, signal) => this.command(args, signal));
            await this.done(profile, image);
        }
        finally {
            if (!relative(this.cache, context).startsWith("context-"))
                throw new Error("Unsafe build context cleanup.");
            await rm(context, { recursive: true, force: true });
        }
    }
    async cancel() { if (this.task) {
        this.abort.abort();
        if (this.builderKnown)
            await this.command(["buildx", "stop", this.name]).catch(() => { });
        await this.task;
    } return this.state; }
    idle() { return this.task ?? Promise.resolve(); }
}
//# sourceMappingURL=reviewer-build.js.map