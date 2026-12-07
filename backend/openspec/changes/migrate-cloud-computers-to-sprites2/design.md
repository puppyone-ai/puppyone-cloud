# Design: Cloud Computers on Fly Sprites 2

## Architecture & Layering (Levels 0–5)

```text
Level 0 · API & Gateway (routers / SSH gateway / screen / pi_worker / personal_agent_exec)
            │
            ▼
Level 1 · Workspace Orchestration (service.py, lifecycle.py, collaboration.py, workbench_host.py)
            │
            ▼
Level 2 · Sandbox Contract & Routing (port.py, registry.py, catalog.py, reaper.py)
            ├───────────────────────────────┐
            ▼                               ▼
Level 3 · providers/sprites/provider.py     [providers/fly/ (Frozen)]
            │
            ▼
Level 4 · naming | images | services | grants | policy | keepalive | streams | capacity
            │
            ▼
Level 5 · api/v2.py -> api/client.py (REST+NDJSON) & api/exec.py (Text+Byte WS)
          api/v1.py (Archived Sprites 1 fallback)
```

## Key Technical Invariants

1. **Zero DB Migration**: Keep `collaboration_mode = 'fly_host_export'` in Postgres;
   branch host-export network transport on `host_row.binding.provider` (`fly` -> 6pn
   IPv6, `sprites` -> `workspace--<host>.sprite.internal:2222`).
2. **Project-Scoped Provider Affinity**: New Project Hosts bind to the default
   provider (`sprites`). Any workbench with `host_workbench_id` inherits its Host's
   bound provider (`resolve_workbench_provider`), guaranteeing legacy Fly Projects
   stay cleanly on `fly` without cross-provider mount attempts.
3. **Unified OCI Image (`USER root`)**: Single digest-pinned `CLOUD_AGENT_SPRITES_IMAGE`
   for both Project Host and Personal Agent (`screen/supervisor.mjs` lazy-starts GUI
   on demand). Because custom OCI images execute as `root` without `sudo`, v2 exec
   invokes commands directly without `sudo -n --`.
4. **Per-Agent Exact `ServiceGrant` Revocation**: Instead of a broad cluster-wide
   label grant, create one exact `source_ref` grant per Agent Sprite targeting
   `<host>/workspace`. On member removal or Agent deletion, revoke both the Sprites 2
   `ServiceGrant` and the Host VM Ed25519 key / tunnel.
5. **Cold-Restart Avoidance & Pause Hygiene**:
   - Create Sprites with `start: false`, apply `NetworkPolicy` (`host` = `deny *`;
     `personal_agent` = `open` or `standard`), register services, then `POST /start`.
   - On `pause_resource`, stop `puppyone-mount` on Agent Sprites before deleting
     `keep-awake`, killing exec sessions, and calling `POST /stop`.
6. **Three Binary Streams**: `capabilities.streams` declares `screen`,
   `screen_signal`, and `agent_exec`. `ByteExecChannel` streams raw bytes without
   UTF-8 decoding and kills the remote exec session on `close()`.

## P0 Live Verification Gate (Staging Token Prerequisite)

`backend/tests/agent/workbench_acceptance/probe_sprites2_p0.py` verifies live against
a staging Sprites 2 org before flipping Railway `CLOUD_AGENT_SANDBOX_PROVIDER=sprites`:
1. Private OCI image pull (`config.image_url` + `image_auth`) and reuse latency.
2. `cluster_id` creation + exact `source_ref` TCP `ServiceGrant` (`workspace--<host>.sprite.internal:2222`) + auto-wake of sleeping Host.
3. Kernel `nfs4` vs `sshfs` (`/dev/fuse`) inside Sprites 2 microVMs.
4. Binary non-TTY WebSocket `/exec` throughput and explicit `/exec/{id}/kill`.
5. Lazy `Xvnc`/`XFCE`/`Chromium`/`puppyone-stream`/`cua-driver` + `nftables` + `/.sprite/api.sock` mask + `start: false` network policy behavior.
