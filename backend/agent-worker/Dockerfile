# Ultra-lightweight native WebRTC H.264 streamer builder (multi-stage: Rust
# toolchain and -dev headers stay here and NEVER enter the runtime image).
FROM rust:1-slim-bookworm AS stream-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc libc6-dev libx264-dev libx11-dev libxext-dev libxtst-dev libxdamage-dev libxrandr-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY screen/stream/Cargo.toml screen/stream/Cargo.lock screen/stream/build.rs ./
COPY screen/stream/src/ ./src/
COPY screen/stream.sha256 ./stream.sha256
RUN sha256sum --strict -c stream.sha256 && cargo build --release --locked

# Pinned MIT-licensed Cua Driver binary fetcher (multi-stage: curl never enters
# the runtime image; skips optional AGPL perception extensions).
FROM debian:bookworm-slim AS cua-driver-fetcher
ARG TARGETARCH
ARG CUA_DRIVER_VERSION=0.73.1
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64|x86_64) \
        cua_arch="x86_64"; \
        cua_sha256="b0be52942719d9a06bf7cd62aded31cef4874a83ef0805685e132bc56e31f925" ;; \
      arm64|aarch64) \
        cua_arch="arm64"; \
        cua_sha256="e6839364751f5e49dc38fe0e9644175b567d74f1a5de82a75dc7b830b27f09f6" ;; \
      *) echo "Unsupported TARGETARCH: $arch" >&2; exit 1 ;; \
    esac; \
    asset="cua-driver-rs-${CUA_DRIVER_VERSION}-linux-${cua_arch}-binary.tar.gz"; \
    url="https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${asset}"; \
    curl -fsSL "$url" -o "/tmp/${asset}"; \
    echo "${cua_sha256}  /tmp/${asset}" | sha256sum -c -; \
    mkdir -p /out; \
    tar -xzf "/tmp/${asset}" -C /out cua-driver; \
    chmod 755 /out/cua-driver; \
    rm -f "/tmp/${asset}"

# The headless PuppyOne Host every new cloud computer carries (ADR-025 decision A),
# built for Linux by puppyone-ai/puppyone (.github/workflows/host-linux.yml) and
# pinned here by version and sha256 (the GitHub release must be published, not a
# draft, so this stage can download it). An image built without a version
# carries no Host, and the release gate (scripts/sandbox_image_release.py)
# refuses to pin it for any profile that declares `puppyone_host`.
# v0.1.3 predates the companion. Later Host releases must contain both programs.
FROM debian:bookworm-slim AS host-fetcher
ARG TARGETARCH
ARG PUPPYONE_HOST_VERSION=0.1.3
ARG PUPPYONE_HOST_SHA256_AMD64=ef8e66d09fab64c9d0b3d587969a3704caeca9d833662bf4d8db2d9c2e97f456
ARG PUPPYONE_HOST_SHA256_ARM64=6d5627ef393fabbec832e9035d3fa2731dd548696ce30b265ee37af42fec64a9
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    mkdir -p /out; \
    if [ -z "${PUPPYONE_HOST_VERSION}" ]; then echo "This image carries no PuppyOne Host."; exit 0; fi; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64|x86_64) host_arch="x86_64"; host_sha256="${PUPPYONE_HOST_SHA256_AMD64}" ;; \
      arm64|aarch64) host_arch="aarch64"; host_sha256="${PUPPYONE_HOST_SHA256_ARM64}" ;; \
      *) echo "Unsupported TARGETARCH: $arch" >&2; exit 1 ;; \
    esac; \
    [ -n "$host_sha256" ] || { echo "PUPPYONE_HOST_SHA256 for $arch is required" >&2; exit 1; }; \
    asset="puppyone-host-linux-${host_arch}.tar.gz"; \
    url="https://github.com/puppyone-ai/puppyone/releases/download/host-v${PUPPYONE_HOST_VERSION}/${asset}"; \
    curl -fsSL "$url" -o "/tmp/${asset}"; \
    echo "${host_sha256}  /tmp/${asset}" | sha256sum -c -; \
    tar -xzf "/tmp/${asset}" -C /out puppyone-host; \
    chmod 755 /out/puppyone-host; \
    if [ "$PUPPYONE_HOST_VERSION" != "0.1.3" ] || tar -tzf "/tmp/${asset}" | grep -qx puppyone; then \
      tar -xzf "/tmp/${asset}" -C /out puppyone; \
      chmod 755 /out/puppyone; \
    fi; \
    rm -f "/tmp/${asset}"

# Unified Cloud Computer sandbox image (backend/src/platform/sandbox/catalog.py).
# Every workspace ships the same Debian 12 + Node 22 + TigerVNC + PuppyOne dark
# minimal XFCE4 (Grokbot-style single bottom panel, Arc-Dark + Papirus-Dark,
# dark silk wallpaper) + container-safe Chromium + AT-SPI/Cua Driver pure CLI +
# stripped WebRTC H.264 streamer (~5.1 MB total: puppyone-stream 2.6MB + libx264-164).
# Xvnc/XFCE4/cua-driver stay idle at boot (0 MB desktop RAM) and lazy-start on
# demand on Personal Agent VMs when an entitled viewer opens Screen or an Agent
# runs GUI/browser tasks. Files-only hosts never start desktop processes.
FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752 AS computer-core
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates fd-find ripgrep rsync util-linux e2fsprogs python3 nftables \
      netbase kmod iproute2 openssh-client \
      tigervnc-standalone-server dbus-x11 at-spi2-core libatspi2.0-0 libatk-adaptor \
      x11-xserver-utils xauth libxkbcommon0 libxi6 \
      xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfce4-terminal thunar \
      xfce4-whiskermenu-plugin arc-theme papirus-icon-theme librsvg2-common \
      chromium xdotool scrot xclip libx264-164 \
      fonts-inter fonts-jetbrains-mono fonts-wqy-microhei \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && usermod -p '*' node \
    && rm -rf /usr/share/icons/Papirus-Light /usr/share/icons/ePapirus /usr/share/icons/ePapirus-Dark \
    && rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* \
    && find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en*' ! -name 'zh*' -exec rm -rf {} + \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/puppyone-agent
COPY package.json ./
COPY controller.mjs protocol.mjs git.mjs git-relay.mjs ./
COPY workbench-shell.mjs workbench-shell.py ./
COPY workbench-controller.mjs workbench-task.mjs workbench-signals.mjs workbench-signals.py workbench-git.mjs ./
COPY shared-git.mjs workbench-git-layout.mjs workbench-state.mjs workbench-initialize.mjs workbench-lifecycle.mjs workbench-head-lock.mjs ./
COPY workbench-files.mjs workbench-files.py workbench-file-client.mjs workbench-files-supervisor.mjs workbench-machine.mjs sprites-egress.mjs ./
COPY desktop-relay.mjs desktop-signal-relay.mjs reverse-tunnel-client.mjs ./
COPY agent-compute/ /opt/puppyone-agent/agent-compute/
COPY platform/ /opt/puppyone-agent/platform/
COPY --from=stream-builder /src/target/release/puppyone-stream /usr/local/bin/puppyone-stream
COPY --from=cua-driver-fetcher /out/cua-driver /usr/local/libexec/cua-driver
COPY --from=host-fetcher /out/ /opt/puppyone-agent/host/bin/
# BYO Agent CLIs (Claude Code, Codex, Copilot) are installed on demand by the
# PuppyOne Host (`--cli-manifest /opt/puppyone-agent/agent-compute/catalog.json`)
# into persistent `/home/node/.local` instead of bloating the base image. Keep
# the optional system bin directory so PATH resolution stays backward-compatible.
RUN mkdir -p /opt/puppyone/agents/bin
COPY sprites-init.mjs host-supervisor.mjs sprites-control.py ./
COPY providers/docker-recovery.mjs ./providers/
COPY runtime-contract.mjs write-runtime-manifest.mjs verify-headless-cli.mjs sandbox-profiles.json ./
COPY screen/profile.json screen/profile.mjs screen/supervisor.mjs screen/relay.mjs screen/signal-relay.mjs screen/install.sh screen/install-runtime-v1.sh screen/verify.mjs /opt/puppyone-agent/screen/
COPY screen/assets/ /opt/puppyone-agent/screen/assets/
COPY layers/ /opt/puppyone-agent/layers/
RUN chmod 755 /opt/puppyone-agent/screen/install.sh /opt/puppyone-agent/screen/install-runtime-v1.sh \
    /opt/puppyone-agent/layers/*.mjs /opt/puppyone-agent/layers/*/*.sh \
    && /opt/puppyone-agent/screen/install.sh \
    && node /opt/puppyone-agent/screen/verify.mjs --installed
COPY git-gate.sh /usr/local/bin/git
RUN chmod 755 /usr/local/bin/git
# Sprites 2 images use the same pinned launcher as the v1 layer.
RUN if [ -x /opt/puppyone-agent/host/bin/puppyone-host ]; then \
      /opt/puppyone-agent/layers/host/install.sh; \
    fi
# Install before the first persistent HOME is seeded, even for headless profiles.
# Run the new client as the Agent user, never as the image builder's root.
RUN set -eu; if [ -x /opt/puppyone-agent/host/bin/puppyone ]; then \
      install -m 755 /opt/puppyone-agent/host/bin/puppyone /usr/local/bin/puppyone; \
      runuser -u node -- env HOME=/home/node /usr/local/bin/puppyone skill install --all && \
      test -s /home/node/.agents/skills/puppyone/SKILL.md && \
      test -s /home/node/.claude/skills/puppyone/SKILL.md && \
      runuser -u node -- env HOME=/home/node node /opt/puppyone-agent/verify-headless-cli.mjs; \
    fi
# Publication reuses tags by build_id. Include recipe-only changes (such as
# cache ownership) and the Git wrapper installed outside the agent directory.
RUN --mount=type=bind,source=Dockerfile,target=/tmp/puppyone.Dockerfile \
    sha256sum /tmp/puppyone.Dockerfile /usr/local/bin/git > image-recipe.sha256
RUN node write-runtime-manifest.mjs --installed-root /
# A root build step using HOME=/home/node (including Rosetta under
# linux/amd64 emulation) must not create the user's XDG cache as root.
RUN mkdir -p /workspace /home/node && chown node:node /workspace /home/node \
    && install -d -o node -g node -m 0700 /home/node/.cache
USER root
WORKDIR /workspace
ENV HOME=/home/node NODE_ENV=production \
    NPM_CONFIG_PREFIX=/home/node/.local \
    NPM_CONFIG_CACHE=/home/node/.cache/npm \
    UV_TOOL_DIR=/home/node/.local/share/uv/tools \
    UV_TOOL_BIN_DIR=/home/node/.local/bin \
    PATH=/home/node/.local/bin:/opt/puppyone/agents/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENTRYPOINT ["sleep", "infinity"]

# Opt-in Single has no export account, remote mount tools or grant handlers.
FROM computer-core AS sprites_v2_single
ENV PUPPYONE_SINGLE_IMAGE=1
RUN test -x /usr/local/bin/puppyone-host-start \
    && test ! -e /opt/puppyone-agent/workbench-host-export.mjs \
    && cd /opt/puppyone-agent && PUPPYONE_SANDBOX_PROFILE=desktop node write-runtime-manifest.mjs --installed-root /

# Preserve the existing image targets for split workspaces and old bindings.
FROM computer-core AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
      nfs-common nfs-ganesha nfs-ganesha-vfs openssh-server sshfs fuse3 \
    && useradd --system --no-create-home --home-dir /nonexistent --shell /bin/sh puppyone-export \
    && usermod -p '*' puppyone-export \
    && rm -rf /var/lib/apt/lists/*
COPY workbench-host-export.mjs sprites-mount.mjs /opt/puppyone-agent/
RUN cd /opt/puppyone-agent && node write-runtime-manifest.mjs --installed-root /

# Backward-compatible `--target desktop` alias over the identical unified image.
FROM base AS desktop
RUN cd /opt/puppyone-agent && PUPPYONE_SANDBOX_PROFILE=desktop node write-runtime-manifest.mjs --installed-root /

# The last stage is the default build target.
FROM base AS workspace
