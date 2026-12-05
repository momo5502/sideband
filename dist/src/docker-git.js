import { execFile } from "node:child_process";
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { REQUEST_TIMEOUT_MS } from "./timeouts.js";
const inside = (root, path) => { const part = relative(root, path); return !!part && part !== ".." && !part.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(part); };
async function replace(path, text) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, text, { flag: "wx", mode: 0o600 });
    try {
        await rename(temporary, path);
    }
    finally {
        await unlink(temporary).catch(() => { });
    }
}
/** Reset persisted executable Git configuration without deleting checkout/history. */
export async function resetReviewGit(checkout, repository, env) {
    const root = await realpath(checkout), git = join(root, ".git"), info = await lstat(git).catch(() => undefined);
    if (!info)
        return;
    if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("Shared Git metadata must be a directory, not a link.");
    const ordinary = async (folder) => { for (const entry of ["commondir", "worktrees"])
        if (await lstat(join(folder, entry)).catch(() => undefined))
            throw new Error("Linked/common Git worktrees are unsupported in reviewer storage."); };
    await ordinary(git);
    const config = join(git, "config"), configInfo = await lstat(config).catch(() => undefined);
    if (configInfo && !configInfo.isFile() && !configInfo.isSymbolicLink())
        throw new Error("Invalid shared Git configuration.");
    // Ordinary clones only: custom object-format/partial-clone settings are not retained.
    await replace(config, `[core]\n repositoryformatversion = 0\n bare = false\n logallrefupdates = true\n[remote "origin"]\n url = ${JSON.stringify(repository)}\n fetch = +refs/heads/*:refs/remotes/origin/*\n`);
    const modules = join(git, "modules"), worktrees = new Map();
    let metadataEntries = 0;
    const sanitize = async (folder, depth = 0) => {
        if (depth > 32 || ++metadataEntries > 10000)
            throw new Error("Submodule metadata exceeds its startup limit.");
        const info = await lstat(folder).catch(() => undefined);
        if (!info)
            return;
        if (!info.isDirectory() || info.isSymbolicLink())
            throw new Error("Submodule metadata must not contain directory links.");
        await ordinary(folder);
        const config = join(folder, "config"), configInfo = await lstat(config).catch(() => undefined);
        if (configInfo) {
            if (!configInfo.isFile() || configInfo.isSymbolicLink())
                throw new Error("Submodule configuration must be a regular file.");
            const worktree = await new Promise((done, fail) => execFile("git", ["config", "--no-includes", "--file", config, "--get", "core.worktree"], { cwd: root, env, windowsHide: true, timeout: REQUEST_TIMEOUT_MS, maxBuffer: 8192 }, (error, stdout) => error ? fail(new Error("Submodule worktree configuration is invalid.")) : done(stdout.trim())));
            const path = resolve(folder, worktree), canonical = await realpath(path).catch(() => undefined);
            // tmpdir/volume aliases can have different lexical prefixes for the same
            // directory. Validate and retain the resolved target, as Git will use it.
            if (!worktree || !canonical || !inside(root, canonical) || canonical === git || inside(git, canonical))
                throw new Error("Submodule worktree must be an existing subdirectory of the shared checkout, outside Git metadata.");
            worktrees.set(await realpath(folder), canonical);
            await replace(config, `[core]\n bare = false\n worktree = ${JSON.stringify(canonical)}\n`);
        }
        for (const child of await readdir(folder, { withFileTypes: true })) {
            if (child.isSymbolicLink())
                throw new Error("Submodule metadata must not contain links.");
            if (child.isDirectory() && (!configInfo || !["objects", "refs", "logs"].includes(child.name)))
                await sanitize(join(folder, child.name), depth + 1);
        }
    };
    await sanitize(modules);
    let entries = 0;
    const deadline = Date.now() + 60000;
    const checkWorktrees = async (folder, depth = 0) => {
        if (depth > 100 || Date.now() > deadline)
            throw new Error("Checkout metadata validation exceeded its startup limit.");
        for (const entry of await readdir(folder, { withFileTypes: true })) {
            if (++entries > 250000)
                throw new Error("Checkout metadata validation exceeded its entry limit.");
            const path = join(folder, entry.name);
            if (path === git)
                continue;
            if (entry.name === ".git") {
                const info = await lstat(path);
                if (!info.isFile() || info.isSymbolicLink() || info.size > 4096)
                    throw new Error("Nested Git directories/links are unsupported; use a submodule gitfile.");
                const match = /^gitdir: ([^\r\n\x00]+)\r?\n?$/.exec(await readFile(path, "utf8"));
                const target = match ? await realpath(resolve(dirname(path), match[1])).catch(() => "") : "";
                if (!target || !inside(modules, target) || worktrees.get(target) !== await realpath(folder))
                    throw new Error("Submodule gitfile must point to its sanitized metadata under the shared .git/modules directory.");
            }
            else if (entry.isDirectory())
                await checkWorktrees(path, depth + 1);
        }
    };
    await checkWorktrees(root);
}
//# sourceMappingURL=docker-git.js.map