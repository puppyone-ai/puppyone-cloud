# Released Desktop Client Compatibility Manifests

The active checks use the current Desktop candidate in `../desktop-qubits.json`
and the stable manifests directly in this directory. The candidate records the
Desktop commit, required HTTP operations and WebSocket routes. Regenerate it
from the Desktop API usage manifest and the matching Cloud OpenAPI when that
contract changes. Optional presence probes fall back locally on HTTP 404 or 405.

The major upgrade ends support for Desktop 0.5.0 and 0.5.1. Their original
manifests remain under `archive/` for reference. Neither CI nor deployment
acceptance loads that directory.

Each `desktop-<version>.json` file in this directory captures the Cloud HTTP and
WebSocket endpoints (along with baseline required query/header/body parameters)
called by a shipped Desktop stable release.

`../test_released_clients_supported.py` runs on every PR (via
`.github/workflows/hosts-and-architecture-tests.yml`, `fast` job) and fails if
any endpoint in any manifest is removed, changes HTTP method, or introduces new
required parameters or required JSON request-body fields.

## Adding a new released Desktop version

When a new Desktop stable version (e.g. `v0.6.0`) ships, the Desktop stable
publisher (`.github/workflows/desktop-stable-release-publish.yml`) attaches
`desktop-<version>-cloud-api-usage.json` to the GitHub Release.

1. Download `desktop-<version>-cloud-api-usage.json` from the GitHub Release.
2. Save it here as `desktop-<version>.json` (optionally stamping baseline
   `required_params`, `body_required`, and `required_body_fields` from the
   production OpenAPI snapshot at release time).
3. Run `uv run pytest -q tests/architecture/test_released_clients_supported.py`
   and commit the manifest on `qubits`.

Never edit or delete an existing `desktop-<version>.json` while users are still
running that version in production.
