# Cloud Computer Catalog (`sandbox/catalog/`)

This directory is the single declarative source of truth for Cloud Computer specifications:

- `profiles.json` — Workload profiles (`base`, `desktop`, `personal_agent`): features, CPU/RAM shape, persisted paths, and allowed OS families. Never hardcodes provider image env vars.
- `os_versions.json` — Supported OS versions (`ubuntu-26.04`, `debian-12`, …): OS family, architectures, lifecycle status (`available` / `deprecated` / `retired`), runtime & computer-use support, and known issues.
- `offerings/<provider>.json` — Provider catalog rows (`<provider>/<os_version>/<arch>`): image source (`oci` / `template` / `snapshot` / `bundle`), regions, billing metadata, and enabled status. Runtime capabilities are **not** duplicated here; each provider adapter's `capabilities` / `capabilities_for` is the single source of truth.
  - Note on `regions: ["auto"]` (e.g. Sprites 1): indicates the region is determined automatically by the provider (Sprites 1 allocates in the region closest to the creator; exact region codes have not been verified).
- `placement.json` — Per-OS-family provider ordering and fixed tie-breaking policy (`listed_order`, `nearest_region_then_cheapest`, `cheapest`).

`loader.py` loads all JSON files into frozen typed dataclasses, validates cross-file referential integrity at startup and in unit tests, and computes a deterministic `catalog_version` SHA-256 digest recorded in new computer bindings.

## What to Change to Add X

| Change | Edit Here | Untouched |
| --- | --- | --- |
| Add a new OS version | `os_versions.json` + matching row(s) in `offerings/<provider>.json` + build image | All business code |
| Add a new CPU architecture | Add to `os_versions.json` `arch` + offering row in `offerings/<provider>.json` + runtime/image build | All other code |
| Enable an OS version on an existing provider | Add row to `offerings/<provider>.json` | All code |
| Update price, regions, or provider order | `offerings/<provider>.json`, `placement.json` | All code |
| Retire an OS version | Set `status: "retired"` in `os_versions.json` and `status: "disabled"` on its offerings | Existing running/paused computers |
| Add software to a computer | `backend/agent-worker/layers/<layer>/` (bump version + run `node layers/lock.mjs`) | Business & catalog code |
| Add a new provider | `sandbox/providers/<name>/` + register in `REGISTERED_PROVIDERS` + `offerings/<name>.json` + `placement.json`; checklist in `sandbox/providers/README.md`; must pass `test_provider_contract.py` | Business, workspace, agent, access layers |
| Add a Windows / macOS provider | Same as a new provider, once `platforms/<family>.py` is `available` and the adapter's `capabilities.transport` is implemented | Business, workspace, agent, access layers, other providers |
| Make an OS family usable (`windows` / `macos`) | Guest runtime for that family + `platforms/<family>.py` set to `available` + provisioning layers declaring `platforms: ["<family>"]` with that platform's scripts (`install.ps1`/`check.ps1` on Windows) + `os_versions.json` | Business, workspace, agent, access layers |
| Add a transport (e.g. `reverse_tunnel`) | `transport/<kind>.py` + `IMPLEMENTED_TRANSPORTS` + `computer_transport()` | Providers that keep `provider_exec`; business code |

## Validation Rules Enforced by `loader.py`

1. Every offering's provider is registered and its `os_version` exists in `os_versions.json`.
2. Every offering's `arch` is listed in that OS version's `arch`.
3. Offering IDs (`<provider>/<os_version>/<arch>`) are unique.
4. No `retired` OS version may have an `enabled` offering.
5. Every `available` OS version has at least one `enabled` offering (unless explicitly marked `not_offered: true`).
6. Every active OS family has at least one provisioning layer declaring that family in `agent-worker/layers/*/layer.json`.
7. `placement.json` only names registered providers and fixed `prefer` rule identifiers (no expressions).
8. Offerings must not declare a `capabilities` object (adapter `capabilities` / `capabilities_for` is the sole source of truth).
9. An `enabled` offering must sit on an OS family whose guest platform (`sandbox/platforms/<family>.py`) is `available`. Windows and macOS are `reserved` today, so nothing can be sold on them yet.
