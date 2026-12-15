# End-to-end tests

Each suite here needs several parts of the product running together. A test that
covers only the backend, frontend or database belongs in `backend/tests/`,
`frontend/tests/` or `supabase/tests/`.

| Suite | What it proves | Runs in CI on |
|---|---|---|
| [`auth/`](auth/README.md) | Web email signup, sign-in, password reset, invite deep-links, and session expiry hold in a real browser | Auth-touching PRs to `qubits` or `main`, and pushes to `qubits` or `main` |
| [`compat/`](compat/README.md) | Current Desktop candidate signs in, opens a project and accesses a Cloud Computer on staging | Manual pre-release checklist before every `qubits` -> `main` merge |
| [`desktop-login/`](desktop-login/README.md) | Desktop signs in with email through the Cloud `/login` page | Cloud PRs and pushes to `qubits` or `main`, and Desktop PRs |
| `install/` | A self-hosted install signs in, handles files and survives a restart | PRs and pushes to `main` |
| `organization/` | Organization roles and invitations hold in a real browser | PRs and pushes to `main` |
| `ade/` | Web ADE browser flows (computer grid, Markdown edit & auto-save, chat, remote screen + WebRTC→RFB fallback, Chinese IME) against staging | Nightly & manual (`web-ade-staging-e2e.yml`, job `web-ade-e2e`); requires `staging` secrets/vars `WEB_ADE_STAGING_URL`, `WEB_ADE_STAGING_EMAIL`, `WEB_ADE_STAGING_PASSWORD` (optional vars: `WEB_ADE_STAGING_PROJECT_ID`, `WEB_ADE_STAGING_MARKDOWN_PATH`, `WEB_ADE_STAGING_CHAT_AGENT`, `WEB_ADE_STAGING_CHAT_MODEL`) |

## Setup

`ade/`, `install/` and `organization/` share this directory's dependencies:

```bash
cd e2e
npm ci
npx playwright install chromium
```

`desktop-login/` has its own dependencies and setup in
[its README](desktop-login/README.md).

## Run a suite

### `install/`

Needs Docker. Run from the repository root:

```bash
python3 scripts/test_self_hosted_install.py --variant default --artifacts /tmp/install-results
```

The variants are `default`, `custom`, `upgrade`, `legacy` and `release`.
`release` also needs `--upgrade-base <commit>`.

### `organization/`

Needs PostgreSQL 17, Docker and a production frontend build. The exact
preparation is in
[`organization-workspace-acceptance.yml`](../.github/workflows/organization-workspace-acceptance.yml).
Then run from `backend/`:

```bash
PUPPYONE_TEST_ORG_BROWSER=1 uv run pytest tests/platform/organization/integration/test_browser_acceptance.py
```

### `ade/`

Targets a staging deployment with a dedicated test account and real Cloud
Computers. Missing credentials, skipped cases or missing tests fail the staging
suite. The complete suite needs a disposable project with an editable Markdown
file and an account with live Screen access. Set `ADE_E2E_SPEC` to one of the
workflow's file names for a targeted local run. The post-deploy check defaults
to `screen-locked.smoke.mjs` for the restricted account. Set both
`WEB_ADE_RESTRICTED_EMAIL` and `WEB_ADE_RESTRICTED_PASSWORD` to isolate it
from the full suite's account. Set
`WEB_ADE_DEPLOY_SPEC=screen.spec.mjs` for an entitled account. Only the latter
proves a live frame and transport fallback. The report contains file names,
line numbers, outcomes and timings without traces or credentials.

GitHub runs the scheduled suite and deployment listener from the default branch.
On a Qubits-only rollout, use the staging workflow's manual dispatch on
`qubits` until the workflow reaches the default branch. A successful Qubits
deployment triggers the separate Screen check once the listener is active.

```bash
cd e2e
WEB_ADE_BASE_URL=https://<staging-web-url> \
WEB_ADE_TEST_EMAIL=<test-email> \
WEB_ADE_TEST_PASSWORD=<test-password> \
npx playwright test --config ade/staging.config.mjs
```
