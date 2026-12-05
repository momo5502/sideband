# Reviewer image

One common Linux image for Claude Code and OMP; run a separate container per reviewer.
It includes build-essential (GCC, G++, Make), CMake, pkg-config, Node.js 24/npm,
Python 3/pip/venv, Git, GitHub CLI, ripgrep, fd and jq. Bubblewrap and socat are
installed for later Claude sandbox configuration.

From the repository root, using Docker's Linux engine:

```sh
docker build -f containers/reviewer/Dockerfile -t sideband-reviewer:local .
```

The Node/Debian base is pinned by digest. `versions.json` pins Claude Code 2.1.337
and OMP 18.18.8 with separate amd64/arm64 SHA-256 checksums. Downloads are verified
before execution. Debian packages receive the repository's current security updates
at build time, so entire-image rebuilds are not byte-for-byte reproducible.
Change the version/checksum lock and rebuild to upgrade harnesses. Linux amd64
is tested; arm64 checksums are provided but that image has not yet been smoke-tested.

The image includes Sideband's committed standalone bundles, so building needs no
local `node_modules` or compilation. The Docker context allows only the required
image files, package metadata and runtime bundles. No checkout, login files or
credentials are included. Shell entrypoints use LF on Windows too.

## Verify it

```sh
npm run test:reviewer-image
# Repeat the smoke without rebuilding:
npm run test:reviewer-image -- --no-build
```

The test builds `sideband-reviewer:test`, then runs without external networking, real
credentials or host mounts. It checks both harnesses' RPC startup, Sideband and
the compilers/interpreters, executes a Claude Bash call against a local API fixture
(no model service), builds and executes C/C++ programs, and creates a
Python virtual environment. The container runs as UID/GID 1000 with a read-only
root filesystem, temporary writable home/workspace, dropped capabilities,
no-new-privileges and resource limits.

## Boundary and launcher contract

**This is an image, not the Docker launch integration or a complete sandbox policy.**
The web interface still launches host processes. Future trusted host controllers must:

- Start each reviewer as non-root with read-only system files, resource limits and
  no Docker socket, host home, host PID namespace or unrelated mounts.
- Supply a separate writable workspace and harness state for each reviewer. Never
  bake tokens into a build argument, image layer or the PR checkout. Supply only
  room-scoped Sideband access and the reviewer's signing key, never the worker's
  administrator profile. The Sideband worker and runner stay outside the container.
- Supply trusted harness configuration that prevents automatic project hooks, MCP
  servers, plugins and extensions from executing. The bundled Sideband CLI/extensions
  are available under `/opt/sideband/dist`; the image does not auto-install or
  activate plugins. Keep PR configuration files available as review evidence.
- Enforce network destinations outside the reviewer. Image environment variables
  and Docker's default network do not enforce an egress policy.

Claude's subprocess scrub and inner shell sandbox are **not enabled by default**.
On the tested Docker Desktop configuration, namespace creation is denied and
enabling `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` makes Bash fail. The smoke probes both
real bubblewrap namespace creation and the scrub's actual Bash behavior and reports
the result. Runtime model tokens remain potentially readable, as accepted in the
reviewer design. Do not silently fall back to weaker sandboxing or add `--privileged`
to make it work. Configuring and testing the actual harness sandbox remains part of
the launcher work.

The runtime flags in the smoke enforce its read-only/resource/network restrictions;
the Dockerfile alone cannot require those flags. The launcher must apply them too.
