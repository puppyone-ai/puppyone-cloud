## 1. Stage A0 — Inventory & OpenSpec
- [x] 1.1 Audit all provider-name and provider-specific mode branches outside `sandbox/` and `config.py`, plus `getattr` provider-hook calls; write `~/project/artifact/cloud-platforms/INVENTORY.md`.
- [x] 1.2 Create OpenSpec change `add-multi-platform-computer-foundation` (`proposal.md`, `design.md`, `tasks.md`, `specs/agent-chat/spec.md`) and pass `openspec validate add-multi-platform-computer-foundation --strict`.

## 2. Stage A — Capabilities Replace Provider Names
- [x] 2.1 Extend `RuntimeCapabilities` (`port.py`), add resource-aware `capabilities_for`, `ProvisioningHooks` protocol, host-export hooks, and centralized DB/wire constants in `sandbox/`.
- [x] 2.2 Declare accurate capabilities across all four adapters (`sprites` v1 & v2, `fly`, `docker`, `e2b`) and add `host_export_endpoint` on `fly`.
- [x] 2.3 Replace every inventoried provider-name branch and `getattr` hook call in business modules (`access/`, `agent/`, `agent_compute/`, `workspace/`) with capability queries.
- [x] 2.4 Add architecture test forbidding provider names and provider-specific mode literals in `backend/src/platform/` (outside `sandbox/`) and add import-linter rule forbidding `src.platform.sandbox.providers` imports from business modules.
- [x] 2.5 Add adapter capability tests and verify architecture + existing test suites pass; commit Stage A.

## 3. Stage B — Declarative Computer Catalog
- [x] 3.1 Create `backend/src/platform/sandbox/catalog/` with `profiles.json`, `os_versions.json`, `offerings/{sprites,fly,docker,e2b}.json`, `placement.json`, typed `loader.py` with full referential validation, and `README.md`.
- [x] 3.2 Resolve transitional `setting:*` image refs identically to existing `profile_artifact` / `configured_artifact`; make `sandbox/catalog` preserve all existing public exports and `sandbox-profiles.json` parity.
- [x] 3.3 Add `platforms` (`["linux"]`, default `["linux"]`) to `agent-worker/layers/*/layer.json`, validate in `provisioning/layers.py`, and update `versions.lock.json` (`node layers/lock.mjs --check`).
- [x] 3.4 Add catalog validation tests and exhaustive image-resolution parity tests across all profiles × providers × Sprites versions; commit Stage B.

## 4. Stage C — Placement Layer & Additive Binding Metadata
- [x] 4.1 Create `backend/src/platform/sandbox/placement/` (`ComputerRequest`, `PlacementDecision`, `PlacementPolicy`, fixed `prefer` strategies, `select_computer`, `build_binding`, `read_binding_metadata`).
- [x] 4.2 Route `registry.py` (`default_provider`, `workspace_providers`, `project_provider`) and `lifecycle.py` (`new_binding`, `apply_profile`) through the placement layer preserving exact existing selection semantics.
- [x] 4.3 Write `platform`, `os_version`, `arch`, `offering`, `catalog_version` into new bindings and upgraded bindings; read legacy bindings as `linux`/`legacy` without DB writes.
- [x] 4.4 Add placement parity tests, new-binding field tests, and legacy-binding read tests; commit Stage C.

## 5. Stage D — Transport Layer Interface
- [x] 5.1 Create `backend/src/platform/sandbox/transport/` defining `ComputerTransport` for control channels and byte streams, implementing `ProviderExecTransport` over existing `RuntimeProvider` methods, and documenting future reverse-tunnel transport only.
- [x] 5.2 Route `workspace/execution/control_channel.py`, `workspace/screen/{vnc_bridge,webrtc_signaling}.py`, and `agent_compute/exec_bridge.py` through `sandbox.transport` with unchanged behavior.
- [x] 5.3 Add transport unit tests and verify existing channel/screen/exec tests; commit Stage D.

## 6. Architecture Decision Record & Verification
- [x] 6.1 Write `docs/architecture/20-multi-platform-computers.md` and commit.
- [ ] 6.2 Run targeted tests, full offline pytest suite (with baseline failure comparison), Node worker test suite + `layers/lock.mjs --check`, `lint-imports`, and `openspec validate --strict`.
- [ ] 6.3 Build test bundle and run live Sprite v1 regression (`accept_sprites1_layers.py`), confirming pass and deletion of temporary Sprite.
- [ ] 6.4 Rebase on latest `origin/qubits` if needed, push branch, open PR to `qubits` (do not merge), wait for green CI, and write `~/project/artifact/cloud-platforms/REPORT.md`.
