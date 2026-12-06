# Ultra-lightweight native WebRTC H.264 streamer builder (multi-stage: Rust
# toolchain and -dev headers stay here and NEVER enter the runtime image).
FROM rust:1-slim-bookworm AS stream-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc libc6-dev libx264-dev libx11-dev libxext-dev libxtst-dev libxdamage-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY screen/stream/Cargo.toml screen/stream/Cargo.lock screen/stream/build.rs ./
COPY screen/stream/src/ ./src/
RUN cargo build --release --locked

# Unified Cloud Computer sandbox image (backend/src/platform/sandbox/catalog.py).
# Every workspace ships the same Debian 12 + Node 22 + TigerVNC + PuppyOne dark
# minimal XFCE4 (Grokbot-style single bottom panel, Arc-Dark + Papirus-Dark,
# dark silk wallpaper) + container-safe Chromium + GUI automation tools +
# stripped WebRTC H.264 streamer (~5.1 MB total: puppyone-stream 2.6MB + libx264-164).
# Xvnc/XFCE4 stay idle at boot (0 MB desktop RAM) and lazy-start on demand when
# an entitled viewer opens Screen or an entitled AI task uses the desktop.
FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752 AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates fd-find ripgrep rsync util-linux e2fsprogs python3 nftables \
      netbase kmod iproute2 nfs-common nfs-ganesha nfs-ganesha-vfs openssh-server openssh-client sshfs fuse3 \
      tigervnc-standalone-server dbus-x11 x11-xserver-utils xauth \
      xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfce4-terminal thunar \
      xfce4-whiskermenu-plugin arc-theme papirus-icon-theme librsvg2-common \
      chromium xdotool scrot xclip libx264-164 \
      fonts-inter fonts-jetbrains-mono fonts-wqy-microhei \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && usermod -p '*' node \
    && useradd --system --no-create-home --home-dir /nonexistent --shell /bin/sh puppyone-export \
    && usermod -p '*' puppyone-export \
    && rm -rf /usr/share/icons/Papirus-Light /usr/share/icons/ePapirus /usr/share/icons/ePapirus-Dark \
    && rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* \
    && find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en*' ! -name 'zh*' -exec rm -rf {} + \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/puppyone-agent
COPY package.json ./
COPY package-lock.json ./
COPY patch-dependencies.mjs ./
RUN npm ci --omit=dev --ignore-scripts && node patch-dependencies.mjs && npm cache clean --force
COPY controller.mjs protocol.mjs git.mjs git-relay.mjs worker.mjs loop.mjs attachments.mjs tool-execution.mjs tools.mjs filesystem.mjs execution.mjs ./
COPY workbench-shell.mjs workbench-shell.py ./
COPY workbench-controller.mjs workbench-task.mjs workbench-signals.mjs workbench-signals.py workbench-git.mjs ./
COPY shared-git.mjs workbench-git-layout.mjs workbench-state.mjs workbench-initialize.mjs workbench-lifecycle.mjs workbench-head-lock.mjs ./
COPY workbench-files.mjs workbench-files.py workbench-file-client.mjs workbench-files-supervisor.mjs workbench-machine.mjs workbench-host-export.mjs fly-init.mjs fly-egress.mjs fly-mount.mjs ./
COPY desktop-relay.mjs desktop-signal-relay.mjs exec-relay.mjs agent-host.mjs ./
COPY execd/ /opt/puppyone-agent/execd/
COPY --from=stream-builder /src/target/release/puppyone-stream /usr/local/bin/puppyone-stream
# BYO Agent CLIs (Claude Code, Codex, OpenCode, Pi) are installed on demand
# per user into persistent /home/node/.local via agent-host.mjs (`installAgent`)
# instead of bloating the base image by ~1.27 GB. Keep the optional system bin
# directory so PATH resolution stays backward-compatible.
RUN mkdir -p /opt/puppyone/agents/bin
COPY sprites-init.mjs sprites-control.py ./
COPY providers/docker-recovery.mjs ./providers/
COPY runtime-contract.mjs write-runtime-manifest.mjs sandbox-profiles.json ./
COPY screen/profile.json screen/profile.mjs screen/supervisor.mjs screen/relay.mjs screen/signal-relay.mjs screen/install.sh screen/verify.mjs /opt/puppyone-agent/screen/
COPY screen/assets/ /opt/puppyone-agent/screen/assets/
RUN chmod 755 /opt/puppyone-agent/screen/install.sh \
    && /opt/puppyone-agent/screen/install.sh \
    && node /opt/puppyone-agent/screen/verify.mjs --installed
COPY git-gate.sh /usr/local/bin/git
RUN chmod 755 /usr/local/bin/git
RUN node write-runtime-manifest.mjs
RUN mkdir -p /workspace /home/node/.pi && chown node:node /workspace /home/node/.pi
USER root
WORKDIR /workspace
ENV HOME=/home/node NODE_ENV=production \
    NPM_CONFIG_PREFIX=/home/node/.local \
    NPM_CONFIG_CACHE=/home/node/.cache/npm \
    UV_TOOL_DIR=/home/node/.local/share/uv/tools \
    UV_TOOL_BIN_DIR=/home/node/.local/bin \
    PATH=/home/node/.local/bin:/opt/puppyone/agents/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENTRYPOINT ["sleep", "infinity"]

# Backward-compatible `--target desktop` alias over the identical unified image.
FROM base AS desktop
RUN cd /opt/puppyone-agent && PUPPYONE_SANDBOX_PROFILE=desktop node write-runtime-manifest.mjs

# The last stage is the default build target.
FROM base AS workspace
