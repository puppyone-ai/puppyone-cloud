# Slim hardened Linux sandbox image for Phase E Reverse Tunnel Docker E2E tests.
# Uses the exact same pinned Node 22 base image and production agent-worker runtime
# files (`workbench-machine`, `workbench-lifecycle`, `workbench-files`, `workbench-controller`,
# `workbench-shell`, `desktop-signal-relay`, `exec-relay`, `reverse-tunnel-client`) as
# `Dockerfile`, plus minimal git/python3/util-linux/e2fsprogs so every channel runs natively.
FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752
RUN apt-get update && apt-get install -y --no-install-recommends \
      git python3 util-linux e2fsprogs \
    && rm -rf /var/lib/apt/lists/* \
    && usermod -p '*' node
WORKDIR /opt/puppyone-agent
COPY controller.mjs protocol.mjs git.mjs git-relay.mjs worker.mjs loop.mjs attachments.mjs tool-execution.mjs tools.mjs filesystem.mjs execution.mjs ./
COPY workbench-shell.mjs workbench-shell.py ./
COPY workbench-controller.mjs workbench-task.mjs workbench-signals.mjs workbench-signals.py workbench-git.mjs ./
COPY shared-git.mjs workbench-git-layout.mjs workbench-state.mjs workbench-initialize.mjs workbench-lifecycle.mjs workbench-head-lock.mjs ./
COPY workbench-files.mjs workbench-files.py workbench-file-client.mjs workbench-files-supervisor.mjs workbench-machine.mjs workbench-host-export.mjs fly-init.mjs fly-egress.mjs fly-mount.mjs ./
COPY desktop-relay.mjs desktop-signal-relay.mjs exec-relay.mjs reverse-tunnel-client.mjs ./
COPY agent-compute/ /opt/puppyone-agent/agent-compute/
COPY execd/ /opt/puppyone-agent/execd/
COPY platform/ /opt/puppyone-agent/platform/
COPY layers/ /opt/puppyone-agent/layers/
COPY sprites-init.mjs sprites-control.py ./
COPY providers/docker-recovery.mjs ./providers/
COPY runtime-contract.mjs write-runtime-manifest.mjs sandbox-profiles.json ./
COPY screen/profile.json screen/profile.mjs screen/supervisor.mjs screen/relay.mjs screen/signal-relay.mjs /opt/puppyone-agent/screen/
COPY git-gate.sh /usr/local/bin/git
RUN chmod 755 /usr/local/bin/git \
    && mkdir -p /opt/puppyone/agents/bin /workspace /home/node/.pi \
    && chown node:node /workspace /home/node/.pi \
    && node write-runtime-manifest.mjs
USER root
WORKDIR /workspace
ENV HOME=/home/node NODE_ENV=production \
    NPM_CONFIG_PREFIX=/home/node/.local \
    NPM_CONFIG_CACHE=/home/node/.cache/npm \
    UV_TOOL_DIR=/home/node/.local/share/uv/tools \
    UV_TOOL_BIN_DIR=/home/node/.local/bin \
    PATH=/home/node/.local/bin:/opt/puppyone/agents/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENTRYPOINT ["sleep", "infinity"]
