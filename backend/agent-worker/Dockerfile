# Sandbox images by Profile (backend/src/platform/sandbox/catalog.py).
# The default build is "base"; `--target desktop` adds the Cloud Computer desktop.
FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752 AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates fd-find ripgrep rsync util-linux e2fsprogs python3 nftables \
      netbase kmod iproute2 nfs-common nfs-ganesha nfs-ganesha-vfs openssh-server openssh-client sshfs fuse3 \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && usermod -p '*' node \
    && useradd --system --no-create-home --home-dir /nonexistent --shell /bin/sh puppyone-export \
    && usermod -p '*' puppyone-export \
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
COPY desktop-supervisor.mjs desktop-relay.mjs ./
COPY sprites-init.mjs sprites-control.py ./
COPY providers/docker-recovery.mjs ./providers/
COPY runtime-contract.mjs write-runtime-manifest.mjs sandbox-profiles.json ./
COPY git-gate.sh /usr/local/bin/git
RUN chmod 755 /usr/local/bin/git
RUN node write-runtime-manifest.mjs
RUN mkdir -p /workspace /home/node/.pi && chown node:node /workspace /home/node/.pi
USER root
WORKDIR /workspace
ENV HOME=/home/node NODE_ENV=production
ENTRYPOINT ["sleep", "infinity"]

# Desktop: TigerVNC display, PuppyOne's dark minimal XFCE4 session (Grokbot-style
# single bottom panel, Arc-Dark + Papirus-Dark, dark silk wallpaper), container-safe
# Chromium, and GUI automation utilities. System files come from the image; user
# state lives in /home/node on the workspace disk.
FROM base AS desktop
RUN apt-get update && apt-get install -y --no-install-recommends \
      tigervnc-standalone-server dbus-x11 x11-xserver-utils xauth \
      xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfce4-terminal thunar \
      xfce4-whiskermenu-plugin arc-theme papirus-icon-theme librsvg2-common \
      chromium xdotool scrot xclip \
      fonts-inter fonts-jetbrains-mono fonts-noto-core fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
COPY desktop/ /opt/puppyone-agent/desktop/
RUN set -eu; \
    install -d /usr/share/backgrounds/puppyone /etc/chromium/policies/managed \
      /usr/share/xfce4/helpers /etc/xdg/gtk-3.0 /etc/xdg/xfce4/panel \
      /etc/xdg/xfce4/terminal /etc/xdg/xfce4/xfconf/xfce-perchannel-xml; \
    install -m 644 /opt/puppyone-agent/desktop/wallpaper-dark.png /usr/share/backgrounds/puppyone/wallpaper-dark.png; \
    if [ -d /usr/share/backgrounds/xfce ]; then \
      for bg in /usr/share/backgrounds/xfce/*; do \
        [ -e "$bg" ] && ln -sf /usr/share/backgrounds/puppyone/wallpaper-dark.png "$bg"; \
      done; \
    fi; \
    install -m 755 /opt/puppyone-agent/desktop/bin/puppyone-chromium /usr/local/bin/puppyone-chromium; \
    install -m 644 /opt/puppyone-agent/desktop/chromium/policy.json /etc/chromium/policies/managed/puppyone.json; \
    install -m 644 /opt/puppyone-agent/desktop/xfce4/helpers/puppyone-chromium.desktop /usr/share/xfce4/helpers/puppyone-chromium.desktop; \
    install -m 644 /opt/puppyone-agent/desktop/gtk-3.0/settings.ini /etc/xdg/gtk-3.0/settings.ini; \
    install -m 644 /opt/puppyone-agent/desktop/xfce4/helpers.rc /etc/xdg/xfce4/helpers.rc; \
    install -m 644 /opt/puppyone-agent/desktop/xfce4/terminal/terminalrc /etc/xdg/xfce4/terminal/terminalrc; \
    install -m 644 /opt/puppyone-agent/desktop/xfce4/xfconf/xfce-perchannel-xml/*.xml /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/; \
    install -m 644 /opt/puppyone-agent/desktop/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml /etc/xdg/xfce4/panel/default.xml; \
    chmod 755 /opt/puppyone-agent/desktop/xfce4/panel/launcher-*/*.desktop
RUN cd /opt/puppyone-agent && PUPPYONE_SANDBOX_PROFILE=desktop node write-runtime-manifest.mjs

# The last stage is the default build target.
FROM base AS workspace
