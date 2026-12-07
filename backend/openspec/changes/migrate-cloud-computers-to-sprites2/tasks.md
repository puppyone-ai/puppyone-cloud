## Tasks

### Phase 1 — Core Sprites 2 Migration (Levels 0–5)
- [x] 1.1 Update `docs/architecture/19-cloud-workspace-and-agent-topology.md` and `backend/agent-worker/SPRITES.md` with the fused Sprites 2 architecture diagram and codebase layer hierarchy.
- [x] 1.2 Author OpenSpec change `migrate-cloud-computers-to-sprites2` (`proposal.md`, `design.md`, `tasks.md`, `specs/agent-chat/spec.md`).
- [x] 2.1 Implement Level 5 Sprites API layer (`api/client.py`, `api/exec.py`, `api/v2.py`, archived `api/v1.py`) with NDJSON error inspection, Beta header, 429 backoff, and raw binary `ByteExecChannel` + kill-on-close.
- [x] 2.2 Implement Level 4 Sprites domain submodules (`naming.py`, `images.py`, `services.py`, `grants.py`, `policy.py`, `keepalive.py`, `streams.py`, `capacity.py`).
- [x] 2.3 Refactor Level 3 `SpritesRuntimeProvider` (`provider.py`) with `start: false` policy ordering, `open_stream` for `screen`/`screen_signal`/`agent_exec`, native `keep-awake`/`stop`, and clean pause unmount ordering.
- [x] 3.1 Update Level 2 sandbox contract & routing (`port.py`, `registry.py`, `catalog.py`, `reaper.py`, `config.py`) for project-host provider affinity, unified single Sprites image, and `cluster` identity.
- [x] 3.2 Update Level 1 workspace & access orchestration (`collaboration.py`, `lifecycle.py`, `service.py`, `execution/workbench_host.py`, `access/adapters/ssh/hosted.py`) for zero-DB-migration Sprites 2 host-export + Per-Agent `ServiceGrant` grant/revoke.
- [x] 3.3 Update Level 0 in-sandbox runtime (`agent-worker/Dockerfile`, `sprites-init.mjs`, `sprites-mount.mjs`, `workbench-host-export.mjs`, `sprites-control.py`).
- [x] 4.1 Add `backend/scripts/sprites_image_release.py`, update `.github/workflows/_environment-release.yml` and `.github/workflows/agent-runtime-contracts.yml`.
- [x] 4.2 Add unit, contract, worker, P0 live probe, and hosted acceptance tests; verify all backend + worker + architecture + security suites pass.
- [ ] 4.3 Open PR, pass all GitHub CI checks, and merge into `qubits`.

### Phase 2 — Post-Cutover Hardening (Deferred)
- [ ] 5.1 Run `probe_sprites2_p0.py` and `accept_sprites.py` against the staging Sprites 2 org and switch Railway staging `CLOUD_AGENT_SANDBOX_PROVIDER=sprites`.
- [ ] 5.2 Add in-place worker release hot-upgrade (`runtime_release.py` / `runtime-release.mjs`) and scheduled checkpoints (`checkpoints.py`).
