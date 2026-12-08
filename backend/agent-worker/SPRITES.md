# Fly Sprites Runtime Provider (`v1` / `v2` Router)

`sprites` implements `RuntimeProvider` (`backend/src/platform/sandbox/port.py`) for
both **Fly Sprites 1.0** (`api/v1.py`, GA today) and **Fly Sprites 2.0** (`api/v2.py`,
`Sprites-Api-Beta: 2026-12-01`). All legacy Fly Machine Projects remain frozen and
operable through `CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS=fly` without moving or
deleting any Fly resources.

Each Sprite pins its generation (`api_version: "v1" | "v2"`) in its persisted binding
and resource metadata so all three generations (`fly`, `sprites v1`, `sprites v2`)
coexist cleanly with zero DB migrations and zero breaking client API changes.

## Generation Router (`CLOUD_AGENT_SPRITES_API_MODE`)

### Mode `v1` — Sprites 1.0 (Single-Host + Layered Provisioning)
- **Single-Host Topology**: Each Project allocates **1** persistent 100 GB Ubuntu
  Sprite (`pw-<exec_id>`, `profile="desktop"`). Live Files, Git backup, Agent Chat,
  BYO Agent CLIs, and Cloud Computer Screen all execute directly on local
  `/workspace/repo` and persistent `/home/node` (zero cross-Sprite mount or relay;
  doubles effective concurrency under Sprites Level 10 limits).
- **Fast Base Boot + Create-Time Layers**: The backend ships a verified worker bundle
  (`/opt/runtime/worker.tar.gz` + `.sha256`, built automatically into the hosted
  backend image by `_environment-release.yml`) containing Node 22, `/opt/puppyone-agent`
  (including `layers/`), prebuilt `puppyone-stream`, `cua-driver`, and `git-gate.sh`,
  streamed via `exec stdin` with SHA256 verification. Immediately after bootstrap,
  `sandbox/provisioning/` writes `/opt/puppyone/layers/plan.json` (marking background
  layers `pending`), installs `create`-phase layers (`system-base`, `computer-use` —
  putting `cua-driver`, `puppyone-desktop`, and both `SKILL.md` paths in place at
  creation), and tags `resource.provisioning = "layers"` with receipt summaries in
  `resource.layers`.
- **Proactive Background + On-Demand Desktop (~4.5m once on Ubuntu 26.04, <1s wake)**:
  Once a new layered Sprite first becomes ready, the workspace layer evaluates desktop
  entitlement, rewrites `plan.json`, and schedules deduplicated background installation
  of the `desktop` layer (`screen/install-runtime-v1.sh`: TigerVNC, minimal XFCE4,
  non-snap Google Chrome Stable `.deb`, fonts, dark theme) without blocking workspace
  open or mutating DB rows from the background task. Opening Screen shares the same
  deduplicated task table and `/run/puppyone-layers/install.lock`. Inside the Sprite,
  `sprites-init.mjs` runs `layers/helper.mjs` on `/run/puppyone-layers/helper.sock`
  (`0666`) so `cua-driver` and `puppyone-desktop` can prepare or start the desktop on
  demand strictly within `plan.json` (waiting up to 100s, returning exit `75` while
  preparing or `77` when not entitled). Pre-existing v1 Sprites without
  `resource.provisioning = "layers"` remain on the legacy lazy-desktop path untouched.
- **Installs survive pauses**: `layers/run.mjs` holds the Sprite awake through the Tasks
  API (`puppyone-layers-install`, 5m, renewed) while an `install.sh` runs, because a
  Sprite pauses when no exec, console or connection is active. Interrupted installs
  are finished on the next attempt (`dpkg --configure -a`, `apt-get -f install`); the
  install lock and receipt record `install.sh`'s own pid and the boot id, so a killed
  runner never lets a second apt start and a cold wake never reads a stale pid as alive.
  Network failures are reported as failures (`cua-driver` exit `1`), never as "still
  being prepared".
- **Truthful Four-State Agent Reporting**: Built-in Agents (`runner.py` -> `loop.mjs`)
  and Cloud BYO CLIs (`execd/daemon.mjs`, `agent-compute/runs.mjs` via `layers/state.mjs`)
  always receive truthful computer-use state (`ready`, `preparing`, `failed`, or
  `not_enabled`) rather than silently dropping computer-use instructions or relying on
  env variables stripped by `sudo -n --`.
- **Services & Keep-Awake**: Registers `puppyone-files` via Sprites 1 `{cmd, args, dir, env}`
  schema with `sudo -n --`, seals `/.sprite/api.sock` to `/run/puppyone-sprites/api.sock`,
  starts `layers/helper.mjs`, and renews/releases 5m holds via `sprites-control.py hold|release`.

### Mode `v2` — Sprites 2.0 (Dual-VM Isolated + Unified OCI Image)
Flipping `CLOUD_AGENT_SPRITES_API_MODE=v2` + `CLOUD_AGENT_SPRITES_IMAGE=ghcr.io/...@sha256:...`
routes all newly created Projects to the full Sprites 2.0 stack without affecting
existing `fly` or `sprites v1` Projects:
- **Single Unified OCI Image**: Pre-baked Debian 12 + Node 22 + TigerVNC + XFCE4 +
  Chromium CDP (`127.0.0.1:9222`) + `puppyone-stream` + `cua-driver` + `nfs-ganesha`
  (0s desktop startup, native `USER root` with no `sudo`).
- **Dual-VM Cluster Isolation**: Per-Project `cluster_id` (`p-<hex>`), thin Project
  Host (`1C/1G`, `deny *` egress, internal TCP `workspace` on port `2222`), per-member
  Personal Agent (`2C/4G`), and per-Agent exact `source_ref` `ServiceGrant` + Ed25519
  pinning (`workspace--<host>.sprite.internal:2222`).
- **Native Keep-Awake & Pre-Start Policy**: `start: false`, pre-start `NetworkPolicy`,
  and native `POST/DELETE /keep-awake` + `POST /stop`.

### Shared Across Both `v1` and `v2`
- **Full Three-Stream Binary Exec**: `open_stream` supports `screen`, `screen_signal`,
  and `agent_exec` (`execd`) over un-decoded binary WebSocket `/exec` frames
  (`ByteExecChannel`), explicitly calling `POST /exec/{session_id}/kill` on close.

## Configuration

| Variable | Mode | Description |
|---|---|---|
| `CLOUD_AGENT_SANDBOX_PROVIDER` | both | `sprites` for all new Projects |
| `CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS` | both | `fly` to keep legacy Fly Projects running untouched |
| `CLOUD_AGENT_SPRITES_API_MODE` | both | `v1` (Sprites 1.0 single-host) or `v2` (Sprites 2.0 dual-VM, default `v2`) |
| `CLOUD_AGENT_SPRITES_TOKEN` | both | Fly Sprites organization token (backend only; never enters Sprites) |
| `CLOUD_AGENT_SPRITES_BUNDLE` | `v1` | Optional path override (defaults to image-baked `/opt/runtime/worker.tar.gz`) |
| `CLOUD_AGENT_SPRITES_SHA256` | `v1` | Optional 64-hex digest override (defaults to `/opt/runtime/worker.sha256`) |
| `CLOUD_AGENT_SPRITES_API_VERSION` | `v2` | Beta header value (default `2026-12-01`; never sent on `v1`) |
| `CLOUD_AGENT_SPRITES_IMAGE` | `v2` | Digest-pinned unified OCI image (`ghcr.io/...@sha256:...`) |
| `CLOUD_AGENT_SPRITES_IMAGE_AUTH` | `v2` | Optional base64 `USER:TOKEN` read-only registry credential (backend only) |
| `CLOUD_AGENT_SPRITES_EGRESS_DEFAULT` | both | Default egress profile (`open` or `standard`) |
| `CLOUD_AGENT_SPRITES_CREATE_PER_MINUTE` | both | Token-bucket create rate limit (default `10`) |

## Verification

Unit and contract tests (no hosted compute created):

```sh
cd backend && uv run pytest -q \
  tests/platform/sandbox/unit/ \
  tests/agent/runtime/test_sprites_provider.py \
  tests/agent/runtime/test_sprites_bundle.py \
  tests/agent/runtime/test_workspace_provider_cutover.py \
  tests/core/test_config_agent_provider.py
node --test agent-worker/workbench-host-export.test.mjs \
  agent-worker/sprites-mount.test.mjs \
  agent-worker/sprites-init.test.mjs \
  agent-worker/screen/tests/profile.test.mjs
```

Live Sprites 1.0 Phase 0 capability probe (creates one temporary Sprite in staging and cleans it up):

```sh
CLOUD_AGENT_TEST_SPRITES=1 \
CLOUD_AGENT_SPRITES_API_MODE=v1 \
CLOUD_AGENT_SPRITES_TOKEN=... \
CLOUD_AGENT_SPRITES_BUNDLE=/tmp/worker.tar.gz \
CLOUD_AGENT_SPRITES_SHA256=... \
uv run pytest -q -s tests/agent/workbench_acceptance/probe_sprites1_p0.py
```

Live Sprites 2.0 Phase 0 probe:

```sh
CLOUD_AGENT_TEST_SPRITES=1 \
CLOUD_AGENT_SPRITES_API_MODE=v2 \
CLOUD_AGENT_SPRITES_TOKEN=... \
CLOUD_AGENT_SPRITES_IMAGE=ghcr.io/puppyone-ai/puppyone-sandbox@sha256:... \
uv run pytest -q -s tests/agent/workbench_acceptance/probe_sprites2_p0.py
```
