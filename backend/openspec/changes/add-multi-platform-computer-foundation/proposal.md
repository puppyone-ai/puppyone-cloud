# Change: Add multi-platform, multi-provider Cloud Computer foundation (Stages A–D)

## Why
Cloud Computers currently assume Linux and branch on provider names and provider-specific mode strings in ~73 places across 12 business modules (plus ad-hoc `getattr` probes against provider-private methods). Profiles and images live in Python code tied to environment variable names (`sandbox/catalog.py`), provider selection is a single global deployment default (`sandbox/registry.py`), and callers invoke provider exec channels directly rather than through a transport abstraction. Before adding Windows, macOS, additional providers (Orgo, Daytona), reverse tunnels, or an image factory, the backend needs a clean data-driven foundation that keeps all current Linux / Sprites / Fly runtime behavior identical.

## What Changes
- **Stage A0 & A (Capabilities replace provider names)**:
  - Inventory every provider-name branch and provider-private `getattr` call outside `backend/src/platform/sandbox/` and `config.py`.
  - Extend `RuntimeCapabilities` (`sandbox/port.py`) with `platforms`, `topology`, `host_export_transport`, `billing_unit`, `pause_keeps_memory`, `auto_sleep`, `keep_awake`, `custom_images`, `provisioning_hooks`, and `in_place_upgrade`; add resource-aware `capabilities_for(binding=..., resource=...)` so multi-generation providers (Sprites v1 vs v2) resolve per resource without business code inspecting versions.
  - Introduce the `ProvisioningHooks` protocol (`run_layers`, `install_network`, `is_desktop_installed`, `ensure_desktop_installed`, `ensure_npm_installed`) and host-export provider hooks (`host_export_endpoint`, `ensure_host_export_grant`, `revoke_host_export_grant`) plus centralized DB/wire translation constants in `sandbox/`.
  - Replace all business-layer provider-name branches and `getattr` probes with capability queries and add an architecture test + import-linter rule forbidding provider-name literals and `src.platform.sandbox.providers` imports in business modules.
- **Stage B (Declarative Computer Catalog)**:
  - Add `backend/src/platform/sandbox/catalog/` containing `profiles.json`, `os_versions.json`, `offerings/{sprites,fly,docker,e2b}.json`, `placement.json`, typed `loader.py` with startup/test referential integrity validation, and `README.md`.
  - Keep image resolution reading existing environment variables via `setting:<VAR>` refs during transition so resolved artifacts match existing `profile_artifact` / `configured_artifact` identically.
  - Turn `sandbox/catalog.py` into a backward-compatible facade reading from `sandbox/catalog/`.
  - Add `platforms` (default `["linux"]`) to provisioning `layer.json` manifests and update `versions.lock.json`.
- **Stage C (Placement layer and additive binding metadata)**:
  - Add `backend/src/platform/sandbox/placement/` (`ComputerRequest`, `PlacementDecision`, `PlacementPolicy`, `select_computer`, `build_binding`, `read_binding_platform`) supporting fixed `prefer` strategies and project-host affinity.
  - Route `registry.py` (`default_provider`, `workspace_providers`, `project_provider`) and `lifecycle.py` (`new_binding`, `apply_profile`) through the placement layer while preserving exact provider selection semantics.
  - Record additive fields `platform`, `os_version`, `arch`, `offering`, `catalog_version` in newly written `cloud_workbenches.binding` jsonb; read legacy bindings without them as `platform="linux"`, `os_version="legacy"` without ever rewriting existing database rows.
- **Stage D (Transport layer interface)**:
  - Add `backend/src/platform/sandbox/transport/` defining the `ComputerTransport` contract for control channels and byte streams, backed initially by `ProviderExecTransport` wrapping existing `RuntimeProvider` channel/stream methods (leaving reverse-tunnel transport documented as a future interface only).
  - Route `workspace/execution/control_channel.py`, `workspace/screen/{vnc_bridge,webrtc_signaling}.py`, and `agent_compute/exec_bridge.py` through `sandbox.transport`.
- **Decision record**:
  - Add `docs/architecture/20-multi-platform-computers.md` documenting the five-dimension model, JSON catalog rationale, non-goals, and pointer to `puppy-docs`.

## Impact
- Affected spec: `agent-chat`
- Affected code:
  - `backend/src/platform/sandbox/` (`port.py`, `registry.py`, `catalog/` + `catalog.py`, `placement/`, `transport/`, `provisioning/layers.py`, `providers/{sprites,fly,docker,e2b}/`)
  - `backend/src/platform/workspace/` (`lifecycle.py`, `collaboration.py`, `service.py`, `execution/{control_channel,workbench_host}.py`, `screen/{session,vnc_bridge,webrtc_signaling}.py`)
  - `backend/src/platform/agent/runtime/control/` (`runner.py`, `shared_tasks.py`)
  - `backend/src/platform/agent_compute/exec_bridge.py`
  - `backend/src/platform/access/` (`grants.py`, `agent_links.py`, `adapters/ssh/hosted.py`, `adapters/api/workbench_router.py`)
  - `backend/agent-worker/layers/` (`*/layer.json`, `versions.lock.json`)
  - `backend/tests/architecture/`, `backend/tests/platform/sandbox/unit/`, `backend/pyproject.toml`, `docs/architecture/20-multi-platform-computers.md`
- Zero database schema migrations; zero changes to persisted DB strings (`collaboration_mode = 'fly_host_export'`, mount receipt `transport`), Railway variables, or existing running/paused computer bindings.
- Non-goals: Fly archival/deletion, reverse-tunnel implementation, Windows/macOS providers or workers, image factory, billing changes, production deployment.

## Authorization
Authorized by the user via `~/project/artifact/cloud-platforms/HANDOFF.md` (2026-12-09) and canonical target architecture `puppy-docs@5e53c75` (`puppyone/architecture-new/cloud/cloud-computer/platforms-and-providers.md`), executed in an isolated worktree (`~/project/puppyone-cloud-platform-foundation`, branch `agy/multi-platform-computer-foundation`). Pushing and opening a PR to `qubits` are authorized; merging requires reviewer approval.
