# Fly Sprites 2 Runtime Provider

`sprites` implements `RuntimeProvider` (`backend/src/platform/sandbox/port.py`) for
**Fly Sprites 2** (`https://api.sprites.dev`, `Sprites-Api-Beta: 2026-12-01`).
All newly created Cloud Computers (Project Host, Personal Agent, and External Agent
VMs) run on Sprites 2, while legacy Fly Machine Projects remain frozen and operable
through `CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS=fly` without moving or deleting any
Fly resources.

## Architecture Summary

- **Single unified OCI image**: `backend/agent-worker/Dockerfile` builds one
  digest-pinned `linux/amd64` image (`CLOUD_AGENT_SPRITES_IMAGE`) containing Node 22,
  `agent-worker`, TigerVNC, XFCE4, Chromium CDP (`127.0.0.1:9222`),
  `puppyone-stream` (WebRTC H.264), `cua-driver` pure CLI, `nfs-ganesha`,
  `openssh-server`, `sshfs`, and `fuse3`.
- **Per-Project Cluster**: Each Project receives a dedicated Sprites 2 `cluster_id`
  (`p-<hex>`). Project Host runs headless (`1 vCPU / 1 GB RAM`, `deny *` egress, no
  desktop, no Agent harnesses) and exports `/workspace/repo` over internal TCP
  service `workspace` (`port 2222`).
- **Per-Agent Exact `ServiceGrant` + Ed25519 Pinning**: Each Personal Agent (`2 vCPU / 4 GB RAM`)
  and External Agent (`2 vCPU / 2 GB RAM`) gets an exact `source_ref` grant targeting
  `<host>/workspace`, connects via `workspace--<host>.sprite.internal:2222`, and
  mounts `/workspace/repo` using Kernel NFSv4.1 over SSH tunnel (or `sshfs` fallback).
  Member offboarding revokes both the platform `ServiceGrant` and the Host SSH key.
- **Full Three-Stream Binary Exec**: `open_stream` supports `screen`,
  `screen_signal`, and `agent_exec` (`execd`) over un-decoded binary WebSocket `/exec`
  frames (`ByteExecChannel`), explicitly calling `POST /exec/{session_id}/kill` on
  close to prevent leaking the 32-session per-Sprite limit.
- **Cold-Restart-Safe Egress & Pause**: New Sprites are created with `start: false`,
  configured with `NetworkPolicy` prior to first start, and supervised via native
  `POST/DELETE /keep-awake` and `POST /stop`. On pause, Agent Sprites stop
  `puppyone-mount` before releasing `keep-awake` so the Host Sprite can idle cleanly.

## Configuration

| Variable | Description |
|---|---|
| `CLOUD_AGENT_SANDBOX_PROVIDER` | `sprites` for all new Projects |
| `CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS` | `fly` to keep legacy Fly Projects running untouched |
| `CLOUD_AGENT_SPRITES_TOKEN` | Fly Sprites 2 organization token (backend only; never enters Sprites) |
| `CLOUD_AGENT_SPRITES_API_VERSION` | Beta header value (default `2026-12-01`) |
| `CLOUD_AGENT_SPRITES_IMAGE` | Digest-pinned unified OCI image (`ghcr.io/...@sha256:...`) |
| `CLOUD_AGENT_SPRITES_IMAGE_AUTH` | Optional base64 `USER:TOKEN` read-only registry credential (backend only) |
| `CLOUD_AGENT_SPRITES_EGRESS_DEFAULT` | Default Agent network policy profile (`open` or `standard`) |
| `CLOUD_AGENT_SPRITES_CREATE_PER_MINUTE` | Token-bucket create rate limit (default `10`) |

Legacy Sprites 1 bundle settings (`CLOUD_AGENT_SPRITES_BUNDLE`,
`CLOUD_AGENT_SPRITES_SHA256`) remain accepted only by the archived `api/v1.py`
fallback when explicitly configured.

## Image Release

```sh
docker build --platform linux/amd64 -t puppyone-sandbox:local backend/agent-worker
python3 backend/scripts/sprites_image_release.py \
  --image puppyone-sandbox:local \
  --registry-repo ghcr.io/puppyone-ai/puppyone-sandbox
```

## Verification

Unit and contract tests (no hosted compute created):

```sh
cd backend && uv run pytest -q \
  tests/platform/sandbox/unit/ \
  tests/agent/runtime/test_sprites_provider.py \
  tests/agent/runtime/test_workspace_provider_cutover.py \
  tests/core/test_config_agent_provider.py
node --test agent-worker/workbench-host-export.test.mjs \
  agent-worker/sprites-mount.test.mjs \
  agent-worker/sprites-init.test.mjs
```

Hosted Phase 0 live capability probe (creates temporary Sprites in a staging org and
cleans them up):

```sh
CLOUD_AGENT_TEST_SPRITES=1 \
CLOUD_AGENT_SPRITES_TOKEN=... \
CLOUD_AGENT_SPRITES_IMAGE=ghcr.io/puppyone-ai/puppyone-sandbox@sha256:... \
uv run pytest -q -s tests/agent/workbench_acceptance/probe_sprites2_p0.py
```

Full hosted acceptance:

```sh
CLOUD_AGENT_TEST_SPRITES=1 \
CLOUD_AGENT_SPRITES_TEST_RECEIPT=/tmp/sprites2-acceptance.json \
uv run pytest -q -s tests/agent/workbench_acceptance/accept_sprites.py
```
