# Reviewer image

A Linux image for a Claude Code + OMP reviewer pair, with headless Ghidra,
GhidraSQL and its SQL HTTP and MCP servers. Both reviewers can query one analysis
instead of importing the same binary twice. No IDA installation or license is needed.

Also included: GCC/G++/Make, CMake, pkg-config, Node.js 24/npm, Python 3/pip/venv,
Git, GitHub CLI, ripgrep, fd and jq. Bubblewrap and socat are installed for later
Claude sandbox configuration.

From the repository root, using Docker's Linux engine:

```sh
docker build -f containers/reviewer/Dockerfile -t sideband-reviewer:local .
```

The Node/Debian base is pinned by digest. `versions.json` pins Claude Code 2.1.337
and OMP 18.18.8, GhidraSQL 0.0.8 (including LibGhidraHost and its companion skills),
Ghidra 12.1.2 and Temurin JDK 21.0.12+8. Every downloaded archive/binary has a pinned
SHA-256, verified before unpacking or execution. Debian packages receive current security updates
at build time, so entire-image rebuilds are not byte-for-byte reproducible.
Change the version/checksum lock and rebuild to upgrade harnesses. Linux amd64
is tested; arm64 checksums are provided but that image has not yet been smoke-tested.
The tested filesystem occupies about 2.84 GB. Docker Desktop reports about 4.29 GB
of local disk usage (1.44 GB content size); allow additional space for downloads,
build cache and analysis projects.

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
no-new-privileges and a 4 GiB memory limit. A synthetic Windows executable and matching
PDB are compiled in a separate build stage (LLVM is not installed in the final image).
The smoke analyzes that pair on Linux, checks decompilation, caller xrefs and exact
PDB struct offsets, authenticates SQL and MCP calls, and reopens the saved project
without another import. It verifies the actual JVM heap argument and that annotations
made in `--readonly` mode are discarded at shutdown. The Windows fixture is never executed.

## Shared analysis

The `ghidrasql` command selects the installed JDK/Ghidra automatically. Keep binaries,
PDBs and projects in writable scratch/cache volumes; `/opt/analysis` stays read-only.
Import each binary build once, with its matching PDB beside it:

```sh
ghidrasql --binary /scratch/target.exe \
  --project /analysis --project-name build \
  --max-runtime 0 --format json -q 'SELECT COUNT(*) AS functions FROM funcs;'
```

Then reopen that program and serve both interfaces from a single process:

```sh
ghidrasql --project /analysis --project-name build --program /target.exe \
  --no-analyze --readonly --http --port 8081 --mcp 8082 --bind 127.0.0.1
```

- SQL: `POST http://127.0.0.1:8081/query` with a SQL body.
- MCP: `http://127.0.0.1:8082/sse` (SSE transport, tool `ghidrasql_query`).
- Readiness: `GET /health/deep` on the SQL listener, after import/analysis completes.
- Cancellation: `POST /cancel` with an empty body on the SQL listener.
- Shutdown: `POST /shutdown` with an empty body; wait for exit before reopening a project.

Keep listeners inside the container; no Docker port publication is needed for two
local reviewers. `--auth TOKEN` enables bearer authentication on both interfaces
when needed. Supply MCP configuration from the trusted launcher; merely installing
this image does not register tools in either harness. Companion skills are available
under `/opt/analysis/ghidrasql/ghidrasql-skills` for trusted launcher configuration.

Use separate cache entries for different binary hashes, matching PDB identities,
tool versions and analysis settings. One process owns each project; don't open the
same Ghidra project concurrently in two servers.

**GhidraSQL 0.0.8's `--readonly` mode does not reject live annotations.** The offline
test confirmed that a rename through SQL is visible to a second MCP client, but
discarded after normal shutdown/reopen. That default shutdown behavior does not protect
reviewers from misleading one another during a shared session. It is not a query authorization
boundary, an OS sandbox or protection against another same-user process rewriting
project files. Use this image with the explicitly accepted shared trust boundary;
do not expose the SQL/MCP services as a tamper-resistant analysis service. A launcher
can restart the server at each review boundary to discard live annotations, without
re-importing the binary. Keep each harness's settings and scratch separate.
Primary prepares the shared checkout; secondary only reads it. Freeze the checkout
at the announced commit during review, and pause both reviewers before changing it.
If the launcher can enforce a read-only review phase, use it; a workflow rule alone
does not make the filesystem immutable. Large Windows binaries require
more time and memory than this tiny smoke fixture; size the container accordingly.
Ghidra's headless launcher defaults to a 2 GiB maximum Java heap; override it with
`GHIDRA_HEADLESS_MAXMEM`, not just Docker's memory limit. For example, a 12 GiB
reviewer-pair container could allocate a 6 GiB heap with
`--memory=12g -e GHIDRA_HEADLESS_MAXMEM=6G`, leaving capacity for both harnesses,
native analysis and other processes. This is a starting configuration, not a measured
requirement for every kernel build. The tiny smoke uses a 1 GiB heap under its
4 GiB container limit. Bound analysis time/resources in the trusted launcher;
`--max-runtime 0` in the examples lets an explicitly started import/server keep running.

## Boundary and launcher contract

**This is an image, not the Docker launch integration or a complete sandbox policy.**
The web interface still launches host processes. Future trusted host controllers must:

- Start each reviewer as non-root with read-only system files, resource limits and
  no Docker socket, host home, host PID namespace or unrelated mounts.
- Supply separate harness state and writable scratch for each reviewer, plus one shared
  checkout prepared by primary at the announced commit and one shared analysis cache.
  Coordinate checkout changes with both reviewers; secondary does not fetch or switch it. Never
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

## Upstream attribution

This image includes unmodified **GhidraSQL**, **LibGhidraHost/libghidra** and
**ghidrasql-skills** by **Elias Bachaalany (0xeb)**. Sideband packages their released
runtime as a dependency; it does not fork or reimplement their SQL/MCP services.
The setup and interoperability tests were developed with AI assistance using upstream
documentation and interface inspection. Original licenses, skills and seed provenance
are retained under `/opt/analysis/ghidrasql`; Ghidra and Temurin retain their own
licenses in their installation directories. Corresponding sources:

- [GhidraSQL 0.0.8](https://github.com/0xeb/ghidrasql/tree/8c525e377402fdd441bcb05cb94b5ce27cc87465)
  ([Human-Origin Source License](https://github.com/0xeb/ghidrasql/blob/8c525e377402fdd441bcb05cb94b5ce27cc87465/LICENSE)).
- [libghidra](https://github.com/0xeb/libghidra/tree/d4c399b0ab85e509cf2b17de2872b193defb5b3e)
  ([license](https://github.com/0xeb/libghidra/blob/d4c399b0ab85e509cf2b17de2872b193defb5b3e/LICENSE)).
- [ghidrasql-skills](https://github.com/0xeb/ghidrasql-skills/tree/cc6a0748c2a661f9470765e11d51becf3c13ff3d)
  ([license](https://github.com/0xeb/ghidrasql-skills/blob/cc6a0748c2a661f9470765e11d51becf3c13ff3d/LICENSE)).
- [Ghidra 12.1.2](https://github.com/NationalSecurityAgency/ghidra/tree/Ghidra_12.1.2_build),
  [Temurin 21.0.12+8](https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.12%2B8).
