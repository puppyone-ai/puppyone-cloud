# Change: Migrate all new Cloud Computers to Fly Sprites 2

## Why
Fly Machines enforce a hard organization-wide total Machine limit where even stopped
Machines count toward the cap, causing `workbench_provider_capacity` (`422 machine
limit`) failures on staging when opening new Cloud Computers. Fly Sprites 2 removes
the total cold-machine cap (hibernated Sprites persist on FlyFS/S3 and only active
running/warm concurrency is bounded), while adding native OCI container images,
per-project clusters, internal TCP service grants, granular CPU/RAM sizing, and
native keep-awake leases.

## What Changes
- Refactor `backend/src/platform/sandbox/providers/sprites/` into layered Sprites 2
  modules (`api/{client,exec,v2,v1}.py` + `naming`, `images`, `services`, `grants`,
  `policy`, `keepalive`, `streams`, `capacity`, `provider`).
- Support all three binary in-machine stream services (`screen`, `screen_signal`,
  `agent_exec`) via un-decoded `ByteExecChannel` with explicit `POST /exec/{id}/kill`
  on close.
- Use one unified digest-pinned OCI image (`CLOUD_AGENT_SPRITES_IMAGE`) across
  Project Host (`1 vCPU / 1 GB`), Personal Agent (`2 vCPU / 4 GB`, lazy Screen +
  `cua-driver` pure CLI + Cloud Pi + BYO CLIs), and External Agent (`2 vCPU / 2 GB`).
- Route provider selection per Project Host in `registry.py` and `lifecycle.py`:
  all new Projects allocate on `sprites`, while existing Fly Projects (including
  subsequent member Personal Agents) remain frozen and untouched on `fly`.
- Reuse `cloud_workbenches.collaboration_mode = 'fly_host_export'` (zero database
  schema migrations) and dispatch transport by Host provider: Fly 6pn IPv6 for
  legacy Fly Projects vs. Sprites 2 Per-Project Cluster + Per-Agent exact
  `source_ref` `ServiceGrant` (`workspace--<host>.sprite.internal:2222`) for Sprites
  Projects, revoking both platform grant and Host SSH key on member offboarding.
- Update `sprites-init.mjs`, `workbench-host-export.mjs`, and add `sprites-mount.mjs`
  for root-default OCI Sprites, `/home/node` persistence, UID-1000 `nftables`
  isolation, and clean mount teardown before pause.
- Add `backend/scripts/sprites_image_release.py`, wire CI release workflow, and add
  comprehensive unit/contract tests plus hosted P0 probe and acceptance scripts.

## Impact
- Affected spec: `agent-chat`.
- Zero database schema changes (`supabase/migrations/` untouched).
- Zero public OpenAPI contract changes and zero required client changes.
- Legacy Fly Machines and `providers/fly/` remain frozen and untouched.

## Authorization
Explicitly approved by the user in this session (including keeping all existing Fly
Machines untouched, migrating all newly created machines to Fly Sprites 2 using the
fused best-practice architecture, completing Levels 0–5 in a fresh worktree, and
merging into `qubits`).
