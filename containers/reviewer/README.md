# Reviewer image

Sideband runs a Claude Code + OMP reviewer pair in one locked-down Linux
container. Local reviewer builds add IDA Pro 9.5 and the official Hex-Rays IDA
MCP server. The public Docker target remains license-free and contains no reverse
engineering engine.

Also included: GCC/G++/Make, CMake, pkg-config, Node.js 24/npm, Python 3/pip/venv,
Git, GitHub CLI, ripgrep, fd, jq, Bubblewrap and socat.

## IDA build inputs

The local IDA target requires the Linux x64 IDA Pro 9.5 installer:

```text
ida-pro_95_x64linux.run
SHA-256 f8bbc7904ab7ab1b864bbaa698374396d52afacd3c39403db6dff2d0cf355075
```

The worker verifies that exact digest before starting BuildKit. It hard-links or
copies only that file into a private temporary directory, passes that one-file
directory as a named build context, and read-only bind-mounts the installer for
one build step. The installer is not stored in an image layer, profile storage or
build log. IDA and IDA MCP are immutable, root-owned image files.

`versions.json` pins Claude Code, OMP, uv and the official Hex-Rays IDA MCP source
archive with SHA-256 checks. The Node/Debian base is digest-pinned. Debian package
updates still follow signed repositories, so rebuilds are not byte-for-byte
reproducible.

To build the license-free public target:

```sh
docker build -f containers/reviewer/Dockerfile --target public \
  -t sideband-reviewer:public .
```

The panel builds `ida-reviewer`; do not pass a license or credential as a build
argument or context. The IDA license is never a build input.

## OMP model and Daybreak

Use a specific model such as `openai-codex/gpt-6-sol` rather than the retired
`gpt-daybreak-blue-latest` and `gpt-daybreak-red-latest` aliases. OMP requests
Daybreak automatically when the review profile's account and selected model
are eligible.

To change the OMP model of an existing pair, stop the pair and choose
**Agent actions → Resume with another OMP model…** from either reviewer.
This keeps both sessions, the shared checkout and analysis files. If the pair
still has a retired alias saved, **Resume pair** opens the same chooser.
If the pair still has an older controller after a worker update, archive the
pair first, then resume it from **Archived agents** with the replacement model.

## Create or edit a review profile

Choose **New reviewer pair → Run on → Create review profile**. Supply:

- a dedicated Claude setup token;
- a filtered `omp auth export` JSON;
- the absolute worker-local path to `ida-pro_95_x64linux.run`;
- the `.hexlic` license file (32 KiB maximum);
- optional per-role GitHub tokens;
- CPU, memory and HTTPS egress limits.

Credentials and the license are write-only. They travel only over HTTPS or
loopback to the selected worker and are stored in private files under
`review-profile-secrets` in the worker workspace. The panel never returns their
values. Treat worker backups as secret.

At container initialization, the host sends the license over the existing
private controller wire. The container writes one `idapro.hexlic` copy into
each reviewer's fresh `/tmp/sideband-home/AGENT_ID/.idapro` directory. This is
both IDA's default local-license name and the explicit `IDA_LICENSE` target, so
the OMP extension's restricted child environment cannot drop license access.
The EULA is accepted only in the same fresh `IDAUSR`. `/tmp` is a new bounded
tmpfs on every container start. The license is not stored in the image, named
volumes, checkout or `/analysis`.

Both reviewers use the same fresh mode-0700 `/tmp/sideband-nexus` directory, so
IDA Nexus can attach both MCP clients to one database worker and one license
seat. Per-agent MCP state and logs remain under each private home. Nexus sockets,
tokens and leases disappear with the container; they never persist in
`/analysis`.

Both reviewers run as the same UID and can read each other's runtime credentials,
including the IDA license. Model and GitHub requests can exfiltrate data through
allowed hosts. This is the explicitly shared reviewer trust boundary, not
isolation between models.

Manual profiles in `docker-reviews.json` use absolute worker-local paths:

```json
{
  "profiles": [{
    "id": "sogen",
    "label": "Sogen reviewers",
    "image": "sideband-reviewer:local",
    "claudeTokenFile": "C:/review-secrets/claude-token.txt",
    "ompAuthFile": "C:/review-secrets/omp-auth.json",
    "idaInstallerFile": "C:/Users/reviewer/Downloads/ida-pro_95_x64linux.run",
    "idaLicenseFile": "C:/review-secrets/ida.hexlic",
    "primaryGithubTokenFile": "C:/review-secrets/github-write.txt",
    "secondaryGithubTokenFile": "C:/review-secrets/github-read.txt",
    "memoryMiB": 4096,
    "cpus": 4
  }]
}
```

An omitted secondary GitHub token inherits primary's permissions. Supply a
separate read-only token to restrict secondary. Manual profiles are edited on the
worker, not through the panel.

## IDA MCP

Both harnesses receive the official Hex-Rays IDA MCP tools. Claude uses a strict
managed stdio MCP configuration. OMP explicitly loads the pinned official
`extension/omp.ts`; automatic extension discovery remains disabled.

IDA MCP can execute arbitrary IDAPython. Keep binaries and generated `.i64`
databases in `/analysis`; close databases after use to release the license seat.
Do not install or load plugins, startup scripts or Python packages from the
reviewed repository. IDA user, MCP and Nexus state live in each fresh tmpfs home.
Only analysis artifacts explicitly saved under `/analysis` persist.

Container paths:

| Path | Purpose |
| --- | --- |
| `/workspace/repo` | Shared checkout; only primary updates it |
| `/state/AGENT_ID/sessions` | Native saved harness sessions |
| `/state/AGENT_ID/scratch` | Private reviewer scratch |
| `/analysis` | Shared binaries and IDA databases |
| `/tmp/sideband-home/AGENT_ID` | Fresh harness, IDA and MCP configuration |

## Managed builds and memory

Use Docker's Linux engine. On Windows,
`docker info --format "{{.OSType}}"` must print `linux`.

The worker reads Docker's `MemTotal`, reserves the larger of 512 MiB or 20% for
the engine, and rounds the remaining reviewer ceiling down to 64 MiB. A profile
or resume above that ceiling fails before volumes or containers are changed. The
panel uses the advertised ceiling as its memory maximum.

The dedicated BuildKit container uses the smaller of 4096 MiB and that safe
ceiling, two CPUs, and one build step at a time. If Docker's memory allocation
changes, the worker recreates only its builder registration while retaining the
cache. Running reviewer pairs must be stopped before a build.

The image is tagged `sideband-reviewer:sideband-VERSION`, labeled
`io.sideband.reviewer.protocol=2` and `io.sideband.reviewer.analysis=ida-9.5-nexus-4`,
then pinned by immutable digest at first launch. A saved pair keeps a compatible
IDA image digest. After updating Sideband, archive a stopped pair whose saved
image is incompatible, then Resume it from Archived so the current controller
performs the migration. Sideband validates the old container's isolation,
replaces only that stopped container with the current IDA image, and preserves
all three named volumes and native sessions. Recovery by an already-current
controller performs the same migration.

## Verification

```sh
npm ci --ignore-scripts
npm run compile
npm run test:docker-review
npm run test:reviewer-image
```

`test:reviewer-image` builds the public, license-free target and checks harness
RPC startup, build tools, read-only system files and network isolation. The local
IDA build additionally checks the pinned IDA/MCP installation without a license.
A licensed end-to-end smoke opens a test binary supplied outside the image only
after the runtime license is supplied.

## Isolation and remaining trust

The launcher enforces `--network none`, non-root UID/GID 1000, read-only system
files, all capabilities dropped, `no-new-privileges`, a 512-process limit,
profile CPU/memory limits, bounded tmpfs and three named volumes. It publishes no
ports and mounts no host paths or Docker socket.

HTTPS uses a host-side CONNECT proxy over attached stdio. Profiles allow exact
hosts or leading wildcard suffixes on port 443. DNS answers, destination
addresses and TLS SNI are checked; TLS is not decrypted. Wildcards permit every
nested subdomain under that suffix and should be used sparingly.

Only assigned-room status, member, history and send tools cross the Sideband
bridge. No Sideband password or private signing key enters the container.
Reviewers can still alter the shared checkout, transcripts and analysis artifacts
and influence their peer. Re-import verified binaries into a fresh pair after a
suspected compromise.

Named volumes have no disk quota. Stop/archive preserves them. Delete
`sideband-review-PAIR_ID-{work,state,analysis}` only when intentionally discarding
that pair's checkout, history and analysis.
