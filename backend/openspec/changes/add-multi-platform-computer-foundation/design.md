# Design: Multi-Platform, Multi-Provider Cloud Computer Foundation (Stages A–D)

## Context
PuppyOne Cloud Computers will grow from Linux-only providers (`sprites`, `fly`, `docker`, `e2b`) to multiple OS families (`linux`, `windows`, `macos`), multiple OS versions, multiple CPU architectures (`x86_64`, `arm64`), and multiple compute providers (`orgo`, `daytona`, etc.). Per `puppy-docs@5e53c75` (`platforms-and-providers.md`), a Cloud Computer is defined by five independent dimensions:
1. **Profile** (purpose / shape / features) — data (`catalog/profiles.json`)
2. **OS family** (`linux`, `windows`, `macos`) — code (`platforms/`, `agent-worker/`)
3. **OS version** (`ubuntu-26.04`, `debian-12`, ...) — data (`catalog/os_versions.json`)
4. **CPU architecture** (`x86_64`, `arm64`) — data (`os_versions.json`, `offerings/*.json`)
5. **Provider** (`sprites`, `fly`, `docker`, `e2b`, ...) — code (`providers/<name>/`) + data (`offerings/<name>.json`)

Stages A–D establish the control-plane foundation while preserving **100% identical runtime behavior** for all existing Sprites 1, Sprites 2, Fly, E2B, and Docker computers.

## Goals / Non-Goals
- **Goals**:
  - Eliminate all provider-name and provider-specific mode branches outside `backend/src/platform/sandbox/` and `config.py`, enforced by an architecture test and import-linter contract.
  - Move profile, OS version, offering, and placement policy definitions into validated JSON files under `backend/src/platform/sandbox/catalog/`.
  - Introduce `backend/src/platform/sandbox/placement/` to select offerings and write additive binding fields (`platform`, `os_version`, `arch`, `offering`, `catalog_version`) for new computers and explicit profile upgrades while reading legacy bindings seamlessly without DB writes.
  - Introduce `backend/src/platform/sandbox/transport/` with `ProviderExecTransport` wrapping existing control channels and byte streams.
  - Record architectural rationale in `docs/architecture/20-multi-platform-computers.md`.
- **Non-Goals**:
  - No Fly archival or removal (production currently runs on Fly).
  - No reverse-tunnel implementation, Windows/macOS adapters or workers, image factory, billing changes, DB schema migrations, or mutation of existing bindings.

## A0 Inventory Summary (Verified on `origin/qubits` `64fe1234`)
Full line-by-line inventory is recorded in `~/project/artifact/cloud-platforms/INVENTORY.md`. Summary of all 12 affected business files (73 grep matches + 8 `getattr` provider-hook probes):
- **`access/` (4 files, 6 sites)**: `workbench_router.py:84`, `adapters/ssh/hosted.py:279,373`, `agent_links.py:215,350`, `grants.py:38` — checking `"fly_host_export"` DB collaboration mode -> replaced by `sandbox` constants/helpers (`HOST_EXPORT_COLLABORATION_MODE`, `is_host_export_row`, `is_host_export_mode`).
- **`agent/runtime/control/` (2 files, 4 sites + 2 `getattr`)**: `runner.py:42,697,719,720` (`is_sprites_v1_binding`, `run_layers`, `is_desktop_installed`) and `shared_tasks.py:6,43` (`uses_sprites_v1_single_host`) -> replaced by `ProvisioningHooks` + `RuntimeCapabilities` (`provisioning_hooks`, `custom_images`, `topology`).
- **`agent_compute/exec_bridge.py` (2 sites)**: `uses_sprites_v1_single_host` -> replaced by `row_capabilities(host_row).topology == "single_host"`.
- **`workspace/collaboration.py` (14 sites)**: `"fly_host_export"`, `host_provider == "sprites"`, `"sprites_internal"`, `"fly_6pn"` -> replaced by `sandbox` constants + `resolve_host_export_endpoint(storage_row)` delegating to provider `host_export_endpoint()`.
- **`workspace/execution/workbench_host.py` (4 sites)**: `binding["provider"] == "sprites"`, `"fly_host_export"`, `"sprites_internal"`, `PUPPYONE_SPRITES_API_VERSION` -> replaced by `sandbox.workbench_mount_env(binding, resource, ...)`.
- **`workspace/lifecycle.py` (27 sites + 4 `getattr`)**: `_is_fly_host_export`, `is_sprites_v1_binding`, `sprites_api_mode`, `"sprites_internal"` / `"fly_6pn"` branches, `host_export_endpoint` / `ensure_host_export_grant` / `revoke_host_export_grant` / `replace_compute` `getattr` -> replaced by capabilities (`topology`, `host_export_transport`, `in_place_upgrade`), `is_host_export_row`, and (in Stage C) `sandbox.placement`.
- **`workspace/screen/session.py` (6 sites + 1 `getattr`)**: `is_sprites_v1_binding`, `uses_sprites_v1_single_host`, `ensure_desktop_installed` -> replaced by `topology == "single_host"`, `custom_images` / `provisioning_hooks`, and `ProvisioningHooks`.
- **`workspace/service.py` (9 sites + 1 `getattr`)**: `uses_sprites_v1_single_host`, `"fly_host_export"`, `ensure_npm_installed` -> replaced by `row_capabilities(...).topology == "single_host"`, `HOST_EXPORT_COLLABORATION_MODE`, and `ProvisioningHooks`.

## Key Decisions

### Decision 1: Resource-Aware `RuntimeCapabilities` & `ProvisioningHooks`
- `RuntimeCapabilities` adds: `platforms`, `topology` (`"single_host" | "host_and_agents"`), `host_export_transport` (`"none" | "private_network" | "provider_service"`), `billing_unit` (`"second" | "day"`), `pause_keeps_memory`, `auto_sleep`, `keep_awake` (`"none" | "api" | "in_machine"`), `custom_images`, `provisioning_hooks`, `in_place_upgrade`.
- Because `SpritesRuntimeProvider` serves both Sprites 1 (single-host, bundle, `provisioning_hooks=True`, `custom_images=False`, `host_export_transport="none"`, `keep_awake="in_machine"`) and Sprites 2 (host-and-agents, OCI image, `provisioning_hooks=False`, `custom_images=True`, `host_export_transport="provider_service"`, `keep_awake="api"`), providers may implement `capabilities_for(binding=None, resource=None) -> RuntimeCapabilities`.
- Helper functions in `sandbox/port.py` / `sandbox/registry.py` (`provider_capabilities`, `binding_capabilities`, `row_capabilities`, `default_capabilities`) evaluate capabilities from persisted binding/resource first, falling back to deployment defaults only for retired/unbound rows, and tolerate lightweight test fakes gracefully.
- `ProvisioningHooks` is a `@runtime_checkable Protocol` declaring `run_layers`, `install_network`, `is_desktop_installed`, `ensure_desktop_installed`, and `ensure_npm_installed`.
- `HOST_EXPORT_COLLABORATION_MODE = "fly_host_export"` and wire transport translation (`private_network <-> fly_6pn`, `provider_service <-> sprites_internal`) live strictly inside `sandbox/` so existing DB rows and worker scripts remain untouched.

### Decision 2: JSON Computer Catalog (`sandbox/catalog/`)
- Note: moving `sandbox/catalog.py` to package `sandbox/catalog/__init__.py` preserves every existing import (`from src.platform.sandbox.catalog import ...` and `from src.platform.sandbox import ...`) without changing external import paths, while placing `profiles.json`, `os_versions.json`, `offerings/<provider>.json`, `placement.json`, `loader.py`, and `README.md` cleanly inside `sandbox/catalog/`.
- Wait: verify Python import precedence — when `sandbox/catalog/` is a package (`__init__.py`), `sandbox/catalog.py` cannot coexist alongside it. Putting the compatibility facade in `sandbox/catalog/__init__.py` (re-exporting `PROFILES`, `FEATURES`, `profile`, `binding_profile`, `resolve_features`, `enabled_features`, `profile_provider`, `profile_artifact`, etc.) ensures `src.platform.sandbox.catalog` continues to work identically for all callers and `monkeypatch.setattr("src.platform.sandbox.catalog.FEATURES", ...)` tests!
- Offerings during transition use `image.ref` with `setting:<ENV_VAR>` (and `sprites_v1_bundle` / `setting:CLOUD_AGENT_IMAGE` fallback matching current `configured_artifact` and `profile_artifact`). Every offering row explicitly specifies `os_version`, `arch`, `image`, `regions`, `billing`, `capabilities`, `status`, and optional `profiles` / `api_version` scope so Sprites v1 (`ubuntu-26.04`) and Sprites v2 / Fly / Docker / E2B (`debian-12` from `node:22.22.3-bookworm-slim`) map unambiguously to current artifacts.
- `catalog_version` is a deterministic SHA-256 digest of the canonical catalog JSON files.
- `agent-worker/layers/*/layer.json` add `"platforms": ["linux"]` (defaulting to `["linux"]` when omitted in older files), `provisioning/layers.py` validates `platforms`, and `node layers/lock.mjs` updates `versions.lock.json` (and layer version bump rules are honored cleanly).

### Decision 3: Placement Layer (`sandbox/placement/`)
- `ComputerRequest(profile, platform="linux", os_version=None, arch=None, region=None, host_row=None, default_provider_name=None, configured_providers=None)` produces a `PlacementDecision(provider, offering_id, offering, profile, platform, os_version, arch, artifact, catalog_version, binding_extras)`.
- Fixed `prefer` strategies implemented: `"listed_order"`, `"nearest_region_then_cheapest"`, `"cheapest"`.
- Project-host affinity: when `host_row` carries an active persisted provider, placement pins that provider (preserving legacy Fly coexistence and Sprites v1/v2 consistency).
- New bindings include: `provider`, `profile`, `artifact`, `platform`, `os_version`, `arch`, `offering`, `catalog_version` (plus `api_version: "v1"` for Sprites v1).
- Legacy bindings lacking `platform`/`os_version` are read via `read_binding_metadata(binding)` as `platform="linux"`, `os_version="legacy"`, never written back to PostgreSQL.

### Decision 4: Transport Interface (`sandbox/transport/`)
- Defines `ComputerTransport(Protocol)` with `open_control_channel(host)` / `open_service_channel(host, service)` / `send(host, data, *, timeout)` / `disconnect(host)` / `close_channel(host)` / `open_stream(host, service)` / `prepare_connection(host)` / `running_connection(host)` / `connect_task(host, resource, connection)`.
- `ProviderExecTransport` wraps `RuntimeProvider`'s existing channel and stream methods so `ControlChannel`, `bridge_vnc`, `bridge_signal`, and `PersonalAgentExecBridge` communicate through `sandbox.transport` with zero behavioral change.
- Future reverse-tunnel transport (`device_gateway`) is documented in `sandbox/transport/README.md` and protocol docstrings only; not implemented in Stages A–D.

## Risks / Trade-offs
- **Unit test monkeypatching**: Existing tests monkeypatch `src.platform.sandbox.catalog.FEATURES`, `settings.CLOUD_AGENT_*`, and inject `SimpleNamespace` provider fakes. Keeping `sandbox/catalog/__init__.py` as the live module for `FEATURES`/`PROFILES` and making capability helpers resilient to fakes prevents regressions.
- **Layer version lock**: Adding `"platforms": ["linux"]` to `layer.json` changes its SHA-256; we will check `test_provisioning_layers.py` / `run.test.mjs` rules for `versions.lock.json` to ensure strict lock alignment without unintended runtime reinstalls.
- **Exact-dict binding tests**: Existing unit tests asserting exact dict equality on `new_binding(...)` will be updated in Stage C to include the 5 new additive binding fields alongside dedicated backward-compatibility tests for legacy 3-key bindings.

## Migration Plan
Zero database migration; four atomic commits (Stages A, B, C, D) plus OpenSpec + ADR commits, validated via unit tests, full non-e2e/non-network suite, Node worker tests, architecture tests, `openspec validate --strict`, and a live temporary Sprite v1 acceptance run (`accept_sprites1_layers.py`).
