# Previous-Stable Desktop Compatibility Checklist (`e2e/compat/`)

Before merging a backend release PR (`qubits` -> `main`), verify that the
**previous shipped Desktop stable version** still works end-to-end against
**staging** (`https://qubits-api.puppyone.ai` / `https://qubits.puppyone.ai`).

Static contract tests (`backend/tests/architecture/test_released_clients_supported.py`)
check route existence and required parameters on every PR, but cannot prove
end-to-end auth redirects, response envelope compatibility, WebSocket upgrades,
or Cloud Computer opening behavior on the real shipped binary. This manual
checklist bridges that gap until automated runner coverage is added.

## When to run

- **Required gate:** Before approving every `qubits` -> `main` release PR in
  `puppyone-cloud`, after staging deployment and acceptance have passed on the
  candidate commit.
- **Target backend:** Staging (`https://qubits-api.puppyone.ai/api/v1` and
  `https://qubits.puppyone.ai`). Never run this checklist against production
  with a test account or unapproved candidate code.

## Prerequisites

1. Identify the latest shipped Desktop stable version (e.g. `v0.5.1`) and its
   promoted Internal build tag (recorded in the stable GitHub Release notes,
   e.g. `v0.5.1-internal.N`).
   - Prefer the **promoted Internal build** of that stable version because it is
     already pointed at staging (`qubits-api.puppyone.ai` / `qubits.puppyone.ai`).
   - If testing on macOS/Windows with a clean state, use a fresh user profile /
     data directory so cached sessions do not mask sign-in regressions.
2. Have a staging test account ready (never use a production user account or
   paste tokens/passwords into PR comments).
3. Confirm staging is running the exact `qubits` commit that the release PR will
   merge into `main`.

## Manual Verification Steps

Run every step in order on the previous-stable Desktop build connected to
staging. Stop and block the `qubits` -> `main` merge if any step fails.

### 1. Sign in (Auth + Account Initialization)

- [ ] Launch the previous-stable Desktop app (fresh or signed-out state).
- [ ] Click **Sign in** -> browser opens `https://qubits.puppyone.ai/login?...`.
- [ ] Complete email sign-in in the browser and allow the loopback callback back
      to the Desktop app.
- [ ] Confirm the app lands in the signed-in state without error banners:
  - Account identity (email/avatar) renders.
  - Spaces / Organizations list loads (`GET /api/v1/organizations/`).
  - Existing projects list loads (`GET /api/v1/projects/`).
  - Balance / plan state loads without 4xx/5xx errors.

### 2. Open a Project

- [ ] Open an existing Cloud project (or create a disposable compatibility test
      project named `compat-check-<date>` and open it).
- [ ] Confirm the file tree loads (`GET /api/v1/content/{id}/ls` or live
      workbench listing) and selecting a Markdown file renders its contents.
- [ ] Open History / Commits for the project and confirm commits load cleanly
      (`GET /api/v1/content/{id}/commits`).

### 3. Open Cloud Computer (Workbench + Live Files)

- [ ] Trigger opening the project's Cloud Computer (workbench).
- [ ] Confirm open progress transitions cleanly (`queued` -> `allocating` /
      `connecting` -> `initializing` -> `checking_files` -> `running`) with no
      serialization or schema decode errors in Desktop diagnostics.
- [ ] Edit a file inside the running Cloud Computer, save it, close and reopen
      the file, and confirm the saved edit persists.
- [ ] Confirm live workspace file events arrive without disconnecting
      (`GET /api/v1/projects/{id}/workbench/events`).
- [ ] If the test project is disposable, delete it at the end and verify cleanup
      succeeds (`DELETE /api/v1/projects/{id}`).

### 4. Sign out & Clean Re-entry

- [ ] Sign out from Desktop Settings and confirm the app returns cleanly to the
      signed-out view.

## Evidence to Record on the `qubits` -> `main` PR

Paste a short summary block in the release PR comment (never include secrets,
tokens, or real user data):

```markdown
### Previous-Stable Desktop Compatibility Check
- Desktop build tested: `v<version>-internal.<build>` (commit `<sha>`)
- Staging backend commit: `<qubits-sha>`
- Platform: macOS arm64 / Windows x64
- [x] Sign in & space/project catalog
- [x] Open project & commit history
- [x] Open Cloud Computer & live file edit/readback
- [x] Sign out
- Notes / anomalies: None
```

## Failure Triage

- **404 / 405 / 422 on an endpoint called by the previous stable build:**
  Backend broke backward compatibility. Check
  `backend/tests/architecture/test_released_clients_supported.py` and confirm
  whether the endpoint is missing from `released_clients/desktop-<version>.json`.
- **200 OK but Desktop fails to decode response JSON:**
  A response field was renamed, removed, or changed type. Restore backward
  compatibility in the backend response serializer before merging to `main`.
- **Cloud Computer times out opening:**
  Check staging sandbox worker logs and the acceptance diagnostic phase to
  distinguish provider slowness (`allocating`/`connecting`) from an API or
  initialization regression (`queued`/`initializing`/`checking_files`).

## Future Automation Plan

Once Desktop headless sign-in (`e2e/desktop-login/`) and staging live tests
stabilize, automate this checklist in a pre-release workflow that downloads the
previous stable Internal artifact from R2, runs sign-in -> open project -> open
Cloud Computer -> live file round-trip against staging, and posts the receipt on
the `qubits` -> `main` release PR.
