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
# Host-side launch/room bridge/stop/archive/resume tests (fake harnesses and credentials):
npm ci --ignore-scripts
npm run compile
npm run test:docker-review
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

## Launch from the web panel

Choose **New reviewer pair ? Run on ? Create review profile**. Paste a dedicated
Claude setup token and upload a filtered OMP auth export; optionally add separate
GitHub tokens for primary and secondary. Save, then **Build reviewer image**.
The profile appears immediately, without restarting the worker. Credentials are
write-only: the panel never returns them. They travel through the authenticated
server to the selected worker, so use HTTPS (or localhost). The worker saves them
in private files under `review-profile-secrets` in its workspace root; Windows
uses the worker account's inherited ACLs. Treat worker backups as secret.

Use **either reviewer > Agent actions > Edit review profile** (or **Edit selected
profile** in New reviewer pair) to replace credentials, remove optional GitHub tokens or change the label,
CPU/memory limits and allowed HTTPS domains. Blank fields keep saved credentials;
values are never returned. Claude and OMP credentials are required and can only be
replaced. Changes apply after **Stop pair > Resume pair**, keeping
the checkout, both sessions and pinned image. No image rebuild is needed for these
edits. This changes every pair using the profile. Manual JSON profiles remain
read-only in the panel.

**v0.36 token-sharing change:** for both panel and manual profiles, an omitted or
empty secondary GitHub token now inherits primary's token and posting permissions.
Provide a separate read-only token to restrict secondary's authenticated access.

For pairs started before v0.36, update the worker, then **Archive pair > Resume
pair** once to load the new host controller; sessions and volumes are retained.
Subsequent edits only need stop/resume. Profile deletion is not implemented yet.

The image is built from the installed Sideband package. The browser cannot supply
credential file paths, a Dockerfile, a build context or an image URL.

For local-only credential handling or custom egress domains/images, the manual
alternative remains `docker-reviews.json` in the worker's workspace root (default
`~/.sideband/workspaces`, or `worker --directory` / `server --worker-directory`).
Restart after editing that file. Manual and panel-created profiles share an
eight-profile limit; a manual profile takes precedence if IDs coincide. Only IDs,
labels and image readiness are advertised.

Example for a Windows worker running Docker's Linux engine:

```json
{
  "profiles": [{
    "id": "sogen",
    "label": "Sogen reviewers",
    "image": "sideband-reviewer:local",
    "claudeTokenFile": "C:/review-secrets/claude-token.txt",
    "ompAuthFile": "C:/review-secrets/omp-auth.json",
    "primaryGithubTokenFile": "C:/review-secrets/github-write.txt",
    "secondaryGithubTokenFile": "C:/review-secrets/github-read.txt",
    "memoryMiB": 12288,
    "cpus": 4
  }]
}
```

Use absolute local paths on Linux/macOS too. Protect those files with your OS's
file permissions; never commit them or put them in the image/build context.
Generate a dedicated Claude Code token with `claude setup-token`, and save just
the token in `claudeTokenFile`. `omp auth export` includes **all stored accounts**;
keep only the intended reviewer credentials in the export. For the Codex subscription
used by Daybreak Blue, run this yourself in PowerShell (the agent never reads your
interactive credential store):

```powershell
$reviewAuth = (omp auth export | Out-String) | ConvertFrom-Json
$reviewAuth.credentials = @($reviewAuth.credentials | Where-Object provider -eq 'openai-codex')
$reviewAuth | ConvertTo-Json -Depth 20 | Set-Content -Encoding utf8 C:/review-secrets/omp-auth.json
Remove-Variable reviewAuth
```

On Linux/macOS, use `jq` to retain the same provider entries and save UTF-8 JSON.
If that provider has several accounts, retain only the one(s) intended for review.
The export is a secret, not a settings file.
The worker reads only these explicitly configured files at launch/resume. It does
not inspect your interactive harness login stores. Optional GitHub files each hold
one dedicated token: restrict primary to the review repository's necessary PR/issue
write permissions. A separate secondary token overrides it; without one, secondary
reuses primary's token with the same permissions (including writes). Supply a
read-only override if desired. Removing that override restores inheritance.
Removing primary leaves no shared GitHub token. The workflow still limits which
reviewer should post; shared credentials do not enforce that division.
Never paste credentials into Sideband chat. Use only the dedicated profile form
over HTTPS or localhost, or the worker-local files above.

Supply your trusted workflow by pasting or uploading it in **New reviewer pair**.
An optional worker-profile `workflowFile` remains a fallback for older launch clients.
Workflow documents stay in the host worker database, outside the reviewed checkout,
with a 60 KiB limit and the latest 20 saved versions retained. Open **Workflow** on
either reviewer to edit the pair's document. Saving is the operator's authorization;
concurrent edits are checked before overwrite.

Both reviewers receive the current document when they are idle and room input has
been quiet for ten seconds. Reminders repeat about every four hours and after
resume, with delivery timestamps persisted on the worker. They carry the complete
workflow and verified role/operator IDs, and tell the reviewers to preserve their
current phase and pending handoffs. They do not restart sessions or replay webhook
events. A continuously busy pair defers reminders until both reviewers are idle;
Sideband cannot infer a semantic PR-review boundary from model output.

The image's immutable ID is pinned at first launch. The image must carry
`io.sideband.reviewer.protocol=2`. Existing pairs retain their original image and
named volumes. Launch a new pair to adopt a different image.
Keep the original image available for old pairs. Moving a credential database
between OMP image versions is unsupported: re-export auth into a fresh pair instead
of bypassing a schema mismatch.

Choose **New reviewer pair**, then machine, profile, pair name, HTTPS repository,
room (for example `sogen-review`) and workflow document. Existing webhooks keep
posting to that room unchanged. This creates `NAME-primary`
(Claude Code) and `NAME-secondary` (OMP). Both have individual output, prompt,
interrupt and rename controls. Claude defaults to the `opus` alias. OMP's available
catalog is queried in a disposable, offline, resource-limited container. Discovery
uses only provider names/types from the export and supplies placeholder credentials,
so real tokens never enter that probe and expiry does not require network refresh.
No model prompt is sent. Daybreak Blue is selected when
it is present. If it is absent, enter an available `provider/model` selector; no
model ID is guessed. The fresh home does not inherit interactive model settings.
**Stop, Resume and Archive apply to both.** The worker
and independent pair controller stay on the host; restarting the worker does not
stop a running pair. Archive stops the container and preserves its data. Resume
reopens native sessions with the same room identities. Missing storage fails
without recreating empty volumes or silently replacing the saved conversation.
For pairs started before 0.34, archive and resume once after updating the worker
to activate the workflow scheduler in their host controller; saved sessions remain.

Container paths:

| Path | Purpose |
| --- | --- |
| `/workspace/repo` | One shared checkout; only primary fetches/switches it |
| `/state/AGENT_ID/sessions` | Native saved sessions and managed room-tool bootstrap |
| `/state/AGENT_ID/scratch` | Per-reviewer scratch |
| `/analysis` | Shared binaries, PDBs and Ghidra projects |
| `/tmp/sideband-home/AGENT_ID` | Fresh harness home/configuration on each container start |

Harness startup uses the trusted temporary home, not the PR directory. The trusted
instructions point commands at `/workspace/repo`. Claude uses user settings only,
strict managed MCP configuration and disabled auto-memory; OMP disables automatic
extensions, skills, rules, context files and language servers. Persistent Git configs
are reset at startup, including submodules; primary may need
`git submodule sync --recursive` before updating them. Only ordinary Git clones are
supported, not linked worktrees, custom object formats, nested independent repositories or
administrator-supplied partial-clone config. Submodule gitfiles must point to
their sanitized metadata under the shared `.git/modules` directory.
Saved submodule worktrees must exist; missing or broken targets fail closed until
the checkout is repaired.
Git hooks and fsmonitor are disabled through environment overrides as well, and
implicit bare-repository discovery is disabled with `safe.bareRepository=explicit`.
OMP's credential database survives token refresh, but its settings, cache and
model/command metadata are cleared at every start and
unexpected persisted tables fail closed. The build records the pinned native
OMP schema using fake credentials and no model calls. Runtime validation checks
tables, indexes, views and trigger definitions against that read-only snapshot,
so a planted or replaced trigger cannot restore discarded settings. Other OMP
configuration is discarded.

The launcher does not yet start/import a particular Ghidra program automatically.
Primary runs the shared-analysis commands above when the workflow needs a binary;
both can query the SQL HTTP interface with their shell tools. The MCP server is
available for an explicitly configured analysis client, but is not auto-registered
in these isolated harnesses. Pause both reviewers before changing the checkout or
restarting analysis. Secondary verifies the announced head/base before reviewing
and before agreement. Those review rules are instructions, not filesystem isolation.

## Isolation and remaining trust

The launcher uses `--network none`, non-root UID/GID 1000, read-only system files,
no-new-privileges, all capabilities dropped, a 512-process limit, profile CPU/memory
limits and three named Docker volumes. It publishes no ports and mounts no host
paths or Docker socket. It rechecks these settings when resuming an existing
container. The Docker daemon, worker and host controller remain trusted.

Only four assigned-room tools cross the host bridge: status, members, history and
send. **No Sideband password or private signing key enters the container.** The
host runner owns room membership; reviewers cannot list other rooms, browse
machines, launch agents or call administration methods. This backend therefore
does not need to put even a scoped Sideband credential inside the container.

HTTPS travels through a loopback CONNECT proxy over Docker's attached stdio. The
host permits configured exact hostnames or leading wildcard rules on port 443, checks all DNS
results, connects to the checked address, and requires matching TLS SNI (no ECH).
TLS is not terminated or decrypted. Defaults allow Anthropic, OpenAI authentication/
inference, GitHub and Microsoft's symbol service. A `domains` array in the profile
**replaces** those defaults. Exact names and leading wildcards such as
`*.microsoft.com` or `*.windows.net` are accepted (case-insensitive). A wildcard
matches one or more subdomain labels, including nested names like
`symbols.blob.core.windows.net`, but not the base name `windows.net`; add that
separately if needed. Bare `*`, partial/multiple wildcards, IP literals and private
addresses remain rejected. Wildcards permit every subdomain under that suffix.
Broad cloud rules such as `*.windows.net` also include customer-owned Azure
[storage endpoints](https://learn.microsoft.com/en-us/azure/storage/common/storage-account-overview#standard-endpoints).
Edit domains through the profile editor; existing pairs need one archive/resume
after updating to v0.37 to load the new host matcher. No image rebuild is needed
for a saved pair. Workers without wildcard support must be updated before saving
wildcard rules from the panel.
Each reviewer's startup output shows the host proxy's loaded domain list. Later
profile edits apply on stop/resume; controllers started before v0.36 need an
archive/resume once, since stopping a pair keeps its host controller alive.
Connections, framing, buffering and request rates are bounded.

Microsoft symbol downloads were verified to redirect from `msdl.microsoft.com` to
`vsblobprodscussu5shard55.blob.core.windows.net`, which is included. Other files may
use other shards. Those fail closed: inspect the public symbol URL's redirect on
the trusted host and add the exact Microsoft destination (or an operator-chosen
wildcard such as `*.blob.core.windows.net`) to `domains`; don't open
all of Azure Blob storage. Keep every other required default host in that array.

This limits destinations, not information disclosure through allowed services.
GitHub comments and model requests can carry data out; encrypted HTTP routing on
an allowed CDN is not inspected. A compromised reviewer can read model/GitHub
tokens, alter the shared checkout, tamper with saved transcripts and saved analysis,
and influence its peer. Resume explicitly trusts that saved history. Reopening
a Ghidra project discards unsaved annotations but cannot detect on-disk tampering;
re-import verified binaries for decisive checks after a suspected compromise.
Use a new pair for a fresh session/trust boundary. This is the accepted shared
reviewer boundary, not isolation between the two models.

Volumes have no disk quota: monitor Docker storage as well as CPU/RAM. Stop/archive
never deletes them. Names are `sideband-review-PAIR_ID-{work,state,analysis}`; remove
them explicitly only when you intend to discard that pair's checkout, history and
analysis. A lost host controller closes the transport; the container also has a
heartbeat watchdog. Host agents with broader privileges should not share reviewer
rooms.

## Managed image builds

Use Docker's **Linux container engine**. On Windows, choose **Switch to Linux
containers** from Docker Desktop's menu. `docker info --format "{{.OSType}}"`
must print `linux`; Sideband checks before creating or starting BuildKit.
A failed BuildKit bootstrap removes only its dedicated builder registration,
keeping its cache volume and existing images for retry.

The panel builds the installed Sideband package into
`sideband-reviewer:sideband-VERSION`, using a fixed allowlist of shipped assets.
Credentials, workspaces, `.git`, browser uploads and arbitrary host paths never
enter the build context. Stop running reviewer pairs on the selected worker first.
Launch/resume requests are refused while its build is active.

BuildKit uses a dedicated docker-container builder capped at 4 GiB, two CPUs and
one build step at a time. Build logs are bounded and cancellation stops that builder.
BuildKit itself runs privileged, so the trusted-context restriction is essential.
The builder stops after completion; its cache and all existing images are retained.
No saved pair is silently switched to the new image or deprived of its pinned ID.
Manual cache cleanup is an explicit Docker administration task.

Base images are digest-pinned and downloaded harness/analysis archives are hash
checked. Builds use `--pull=false`; Debian package updates still float with the
signed repositories, so rebuilding is not claimed to be bit-for-bit reproducible.

Claude's subprocess scrub and inner shell sandbox are **not enabled by default**.
On the tested Docker Desktop configuration, namespace creation is denied and
enabling `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` makes Bash fail. The smoke probes both
real bubblewrap namespace creation and the scrub's actual Bash behavior and reports
the result. Runtime model tokens remain potentially readable, as accepted in the
reviewer design. Do not silently fall back to weaker sandboxing or add `--privileged`
to make it work. The enforced boundary here is Docker plus the host-side bridge,
not an inner per-folder shell sandbox.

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
