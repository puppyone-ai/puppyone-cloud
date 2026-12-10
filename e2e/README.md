# End-to-end tests

Each suite here needs several parts of the product running together. A test that
covers only the backend, frontend or database belongs in `backend/tests/`,
`frontend/tests/` or `supabase/tests/`.

| Suite | What it proves | Runs in CI on |
|---|---|---|
| [`auth/`](auth/README.md) | Web email signup, sign-in, password reset, invite deep-links, and session expiry hold in a real browser | Auth-touching PRs to `qubits` or `main`, and pushes to `qubits` or `main` |
| [`compat/`](compat/README.md) | Previous shipped Desktop stable build still signs in, opens a project, and opens a Cloud Computer against staging | Manual pre-release checklist before every `qubits` -> `main` merge |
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
Computers (specs skip automatically when required env vars are unset):

```bash
cd e2e
WEB_ADE_BASE_URL=https://<staging-web-url> \
WEB_ADE_TEST_EMAIL=<test-email> \
WEB_ADE_TEST_PASSWORD=<test-password> \
npx playwright test --config ade/playwright.config.mjs
```
