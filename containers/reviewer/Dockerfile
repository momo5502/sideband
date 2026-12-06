FROM node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS base

# Build a small PE/PDB pair for the offline smoke, without adding LLVM to the image.
FROM base AS fixture
RUN apt-get update && apt-get install -y --no-install-recommends clang lld \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /fixture
COPY containers/reviewer/analysis-fixture.c ./
RUN clang --target=x86_64-pc-windows-msvc -g -gcodeview -O0 -c analysis-fixture.c -o fixture.obj \
    && lld-link /entry:entry /subsystem:console /nodefaultlib /debug:full /pdb:fixture.pdb /out:fixture.exe fixture.obj

FROM base AS reviewer

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       build-essential ca-certificates cmake curl fd-find gh git jq pkg-config \
       python3 python3-pip python3-venv python-is-python3 ripgrep \
       bubblewrap socat tini unzip \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd

# Download release binaries as data, verify pinned hashes, then install them.
# No login, plugin installer, project code or mutable curl|sh installer runs here.
COPY containers/reviewer/install-harnesses.mjs containers/reviewer/versions.json /usr/local/share/sideband-reviewer/
RUN node /usr/local/share/sideband-reviewer/install-harnesses.mjs


# Standalone bundles need no npm dependency install and carry the room-tool bridge.
COPY dist/sideband.cjs dist/sideband-omp.cjs dist/sideband-pi.cjs dist/THIRD_PARTY_NOTICES.txt /opt/sideband/dist/
COPY package.json /opt/sideband/
COPY --chmod=0755 containers/reviewer/sideband containers/reviewer/entrypoint containers/reviewer/reviewer-askpass /usr/local/bin/
COPY containers/reviewer/smoke.mjs containers/reviewer/claude-shell-smoke.mjs containers/reviewer/omp-schema.mjs containers/reviewer/versions.json /usr/local/share/sideband-reviewer/
COPY --from=fixture /fixture/fixture.exe /fixture/fixture.pdb /usr/local/share/sideband-reviewer/fixtures/
RUN node /usr/local/share/sideband-reviewer/omp-schema.mjs && mkdir -p /workspace /state /analysis && chown node:node /workspace /state /analysis
LABEL io.sideband.reviewer.protocol="2" \
      io.sideband.reviewer.analysis="none"

ENV HOME=/home/node \
    DISABLE_AUTOUPDATER=1 \
    DISABLE_UPDATES=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    GIT_TERMINAL_PROMPT=0
USER node:node
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint"]
CMD ["bash"]

FROM reviewer AS ida-reviewer
USER root
COPY containers/reviewer/install-ida.mjs containers/reviewer/ida-smoke.mjs /usr/local/share/sideband-reviewer/
RUN --mount=type=bind,from=ida-installer,source=ida-pro_95_x64linux.run,target=/run/ida-installer,ro \
    node /usr/local/share/sideband-reviewer/install-ida.mjs \
    && node /usr/local/share/sideband-reviewer/ida-smoke.mjs \
    && chown -R root:root /opt/ida /opt/ida-mcp /usr/local/bin/uv \
    && chmod -R go-w /opt/ida /opt/ida-mcp
LABEL io.sideband.reviewer.analysis="ida-9.5"
ENV IDADIR=/opt/ida \
    IDAPYTHON_VENV_EXECUTABLE=/opt/ida-mcp/.venv/bin/python \
    IDA_NEXUS_IDALIB_ONLY=1 \
    TVHEADLESS=1 \
    PATH=/opt/ida:/opt/ida-mcp/.venv/bin:$PATH
USER node:node

# Public CI and published images remain license-free. The worker explicitly builds
# ida-reviewer with a verified one-file installer context.
FROM reviewer AS public
