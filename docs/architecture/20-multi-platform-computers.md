# 20 — Multi-Platform, Multi-Provider Cloud Computer Foundation (Stages A–D)

> Status:
> - **Implemented (Stages A–D)**: capability-driven business layer, declarative JSON computer catalog, placement layer with additive binding metadata, and transport layer interface (`ProviderExecTransport`).
> - **Implemented (plug-in slots, §2.6)**: guest platform slot with Linux available and Windows/macOS reserved, capability-selected transport, per-platform layer scripts, and the provider contract test.
> - **Runtime behavior**: unchanged for all existing Linux workloads (Sprites 1, Sprites 2, Fly, Docker, E2B) and all pre-existing persisted computer bindings.
> - **Target architecture reference**: `puppy-docs` (`origin/main`, commit `5e53c75`) — `puppyone/architecture-new/cloud/cloud-computer/platforms-and-providers.md`.

---

## 1. Background & Problem

PuppyOne Cloud Computers will expand beyond Linux-only sandboxes to support **Linux, Windows, and macOS**, multiple OS versions per family, multiple CPU architectures, and multiple compute providers (including per-second sandboxes and per-day reserved hosts).

Before this foundation, the backend coupled business workflows directly to provider names and hardcoded image settings:

1. **Provider-name leakage across business modules**: 12 files across `workspace/`, `agent/`, `agent_compute/`, and `access/` contained 73 lines branching on provider names (`"sprites"`, `"fly"`, `"docker"`, `"e2b"`) or provider-specific mode/wire strings (`"fly_host_export"`, `"sprites_internal"`, `"fly_6pn"`), plus 8 `getattr(runtime, ...)` calls invoking private provider hooks.
2. **Hardcoded catalog**: `sandbox/catalog.py` modeled only workload profiles and mapped provider image env vars directly inside Python code, with no representation of OS families, OS versions, architectures, or provider offerings.
3. **Single global provider selector**: `sandbox/registry.py` picked one global default provider and an existing-provider allowlist without structured placement rules or catalog provenance in bindings.
4. **Conflated compute & transport**: control channels (`ControlChannel`, `WorkbenchChannel`, `WorkspaceShell`) and raw byte streams (`workspace/screen/`, `agent_compute/exec_bridge.py`) called transport methods directly on `RuntimeProvider`.

---

## 2. Decisions

### 2.1 Five Orthogonal Dimensions of a Cloud Computer

Every Cloud Computer is uniquely described by five independent dimensions, each owned in one place:

| Dimension | Meaning | Where Defined |
| --- | --- | --- |
| **Workload Profile** (`profile`) | What the computer is used for (`base`, `desktop`, `personal_agent`), features, guest sizing, persisted paths, permitted OS families | `backend/src/platform/sandbox/catalog/profiles.json` |
| **OS Family** (`platform`) | `linux` \| `windows` \| `macos`; governs guest runtime and provisioning layer compatibility | `os_versions.json`, `agent-worker/layers/*/layer.json` (`platforms`) |
| **OS Version** (`os_version`) | Concrete OS release (`ubuntu-26.04`, `debian-12`, …), lifecycle status (`available`/`deprecated`/`retired`), runtime & computer-use support | `backend/src/platform/sandbox/catalog/os_versions.json` |
| **CPU Architecture** (`arch`) | `x86_64` \| `arm64` | `os_versions.json` & `offerings/<provider>.json` |
| **Provider** (`provider`) | Compute adapter and its per-version/per-arch catalog rows (`<provider>/<os_version>/<arch>`) | `backend/src/platform/sandbox/providers/<name>/` & `catalog/offerings/<name>.json` |

### 2.2 Business Code Queries Capabilities, Never Provider Names (Stage A)

- Extended `RuntimeCapabilities` in `backend/src/platform/sandbox/port.py` with `platforms`, `topology` (`single_host` | `host_and_agents`), `host_export_transport` (`none` | `private_network` | `provider_service`), `billing_unit`, `pause_keeps_memory`, `auto_sleep`, `keep_awake`, `custom_images`, `provisioning_hooks`, and `in_place_upgrade`.
- Multi-generation providers (such as Sprites v1 vs v2) resolve capabilities from the persisted `binding`/`resource` via `capabilities_for(binding=..., resource=...)`, never from mutable deployment settings.
- Optional provider hooks are typed protocols (`ProvisioningHooks`, `HostExportHooks`, `InPlaceUpgradeHooks`) dispatched through typed helpers in `sandbox/port.py` instead of ad-hoc `getattr` probes.
- Persisted DB/wire compatibility literals (`"fly_host_export"`, `"fly_6pn"`, `"sprites_internal"`, `"agent_collaboration_mode_requires_sprites_v2"`) live exclusively inside `sandbox/port.py` so existing rows remain unchanged without leaking provider strings into business code.
- Enforced by two automated gates:
  - `backend/tests/architecture/test_sandbox_capability_boundary.py` forbids provider names, provider mode strings, and `getattr` provider-hook calls across business modules (`workspace/`, `agent/`, `agent_compute/`, `access/`).
  - `backend/pyproject.toml` (`import-linter`) forbids business modules from importing `src.platform.sandbox.providers` directly.

### 2.3 Computer Specifications Live in Repository JSON (Stage B)

All mutable catalog specifications live under `backend/src/platform/sandbox/catalog/`:

- `profiles.json` (with hardcoded image env names removed; kept in lockstep with `backend/agent-worker/sandbox-profiles.json`)
- `os_versions.json` (`ubuntu-26.04` for Sprites 1, `debian-12` for unified OCI image providers)
- `offerings/{sprites,fly,docker,e2b}.json` (transitional `setting:*` and `bundle:sprites_v1` image refs resolved identically to legacy `profile_artifact` / `configured_artifact`; runtime capabilities live solely on provider adapters' `capabilities` / `capabilities_for` and are intentionally not duplicated in offering JSON; Sprites 1 uses `regions: ["auto"]` because the provider selects the region nearest to the creator)
- `placement.json` (per-OS-family provider lists and fixed allowlisted `prefer` strategies: `listed_order`, `nearest_region_then_cheapest`, `cheapest` — no JSON expressions)

Why repository JSON instead of database tables:

1. Every catalog change goes through Git code review and automated cross-reference tests.
2. Catalog metadata ships atomically with the code and runtime that understand it.
3. It matches existing repository conventions (`agent-worker/sandbox-profiles.json`, `agent-worker/layers/*/layer.json`, `agent-worker/layers/versions.lock.json`, `agent-worker/agent-compute/catalog.json`).
4. `catalog/loader.py` eagerly validates all cross-file references at import/startup (provider & version existence, arch compatibility, no `enabled` offerings on `retired` versions, every `available` version covered unless explicitly `not_offered: true`, and provisioning layer coverage per active OS family) and computes a deterministic SHA-256 `catalog_version`.

Provisioning layers (`backend/agent-worker/layers/*/layer.json`) now declare `"platforms": ["linux"]` (defaulting to `["linux"]` when omitted) and lock hashes are verified by `node layers/lock.mjs --check`.

### 2.4 Placement Layer & Additive Binding Metadata (Stage C)

- Added `backend/src/platform/sandbox/placement/` with provider-free `ComputerRequest`, `PlacementDecision`, fixed ranking (`sort_offerings`), `select_computer`, and `read_binding_metadata`.
- `sandbox/registry.py` (`default_provider`, `workspace_providers`, `project_provider`) delegates to `placement` with identical selection semantics (including deployment default, `CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS`, staging/production Docker prohibition, and Project-Host provider affinity).
- `workspace/lifecycle.py` (`new_binding` and `apply_profile`) delegates selection to `placement` and writes five additive fields into `cloud_workbenches.binding` JSONB: `platform`, `os_version`, `arch`, `offering`, and `catalog_version` (alongside existing `provider`, `profile`, `artifact`, and optional `api_version`).
- **Immutability of existing computers**: bindings are only written on new computer creation or explicit user-initiated profile/version upgrades (`update_binding_and_resource`). Pre-existing bindings without `platform`/`os_version` are read via `read_binding_metadata` as `platform="linux"`, `os_version="legacy"` with zero database writeback.

### 2.5 Transport Layer Interface (Stage D)

- Added `backend/src/platform/sandbox/transport/` defining the `ComputerTransport` protocol for framed control channels (`open_channel`, `open_service`, `send`, `disconnect`, `close_channel`) and authenticated raw byte streams (`open_stream`, `aclose`).
- `ProviderExecTransport` wraps existing `RuntimeProvider` exec/SSH/WebSocket channel methods with unchanged runtime behavior.
- `ControlChannel`, `WorkbenchChannel`, `PiWorker`, `WorkbenchTask`, `WorkspaceShell`, `workspace/screen/` (`vnc_bridge.py`, `webrtc_signaling.py`), and `agent_compute/exec_bridge.py` all communicate through `ComputerTransport`.
- Reverse-tunnel transport over `platform/hosts/` is documented as a Stage E interface slot only and intentionally not implemented here.

### 2.6 Provider Plug-in Slots: Guest Platform, Transport Choice, Contract Test

Goal: a new provider for an existing OS family (including a future Windows one) is one adapter folder, one `offerings/<name>.json`, one `REGISTERED_PROVIDERS` line and one `placement.json` entry. Work shared by every provider of an OS family lives once, outside providers:

- **Guest platform slot** — `sandbox/platforms/` (`port.py` `GuestPlatform`, `linux.py`, `windows.py`, `macos.py`). It owns the in-machine layout: runtime directory, interpreter, repository root and per-platform layer script names. `WorkbenchChannel`, `WorkspaceShell`, `PiWorker`, `WorkbenchTask` and the stream relays build their argv with `guest_platform_for(binding).agent_command(...)`; Linux argv is byte-identical to before. Windows and macOS are `status="reserved"`.
- **Transport choice** — adapters declare `RuntimeCapabilities.transport` (`provider_exec` default, `reverse_tunnel` reserved). `computer_transport()` picks by that capability and raises `TransportUnavailable` for kinds outside `IMPLEMENTED_TRANSPORTS`; it never falls back silently.
- **Per-platform layer scripts** — a layer ships the scripts of every platform it declares (`install.sh`/`check.sh` on Linux and macOS, `install.ps1`/`check.ps1` on Windows). Hashes cover only declared platforms' scripts, so Linux-only layers keep their locked hashes. `provisioning/layers.py` and `agent-worker/layers/lock.mjs` share the table, and a test compares them.
- **Guards** — catalog rule 9 refuses an enabled offering on a reserved platform; `tests/platform/sandbox/unit/test_provider_contract.py` runs against every registered adapter (protocol methods, capability-gated methods, hooks, platforms, transport, placement); an architecture test keeps in-machine runtime paths inside `sandbox/platforms/` and `sandbox/providers/`.
- Checklist for adding a provider: `backend/src/platform/sandbox/providers/README.md`.

---

## 3. Explicit Non-Goals (Out of Scope for Stages A–D)

- **Fly archival or deletion**: production currently runs on Fly; Fly remains a first-class capability-declaring provider until a separate cutover plan is approved.
- **Reverse-tunnel transport implementation** (Stage E), **Windows support** (Stage F), **macOS / per-day `reserved_hosts` pool** (Stage G), and **golden image factory** (Stage H).
- **Database schema migrations**: all new binding metadata fits inside existing `cloud_workbenches.binding` JSONB.
- **Billing changes, Railway environment edits, production deployments, or mutations to any existing computer binding or provider resource.**
