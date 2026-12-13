# Desktop candidate and Cloud staging checks

Use the current internal Desktop build with the candidate Cloud commit deployed
to staging. Record both commit IDs and the platform. The 0.5 releases are
outside this upgrade’s support window.

Run these checks with a staging account and a disposable project. Never put
credentials in the test report. Use the staging API at
`https://qubits-api.puppyone.ai` and the staging web app at
`https://qubits.puppyone.ai`.

### 1. Sign in (Auth + Account Initialization)

- [ ] Launch the Desktop candidate (fresh or signed-out state).
- [ ] Click **Sign in** -> browser opens `https://qubits.puppyone.ai/login?...`.
- [ ] Complete email sign-in in the browser and allow the loopback callback back
      to the Desktop app.
- [ ] Confirm the app lands in the signed-in state without error banners.
  - Account identity (email/avatar) renders.
  - Spaces / Organizations list loads (`GET /api/v1/organizations/`).
  - Existing projects list loads (`GET /api/v1/projects/`).
  - Balance / plan state loads without 4xx/5xx errors.

### 2. Open a Project

- [ ] Open an existing Cloud project (or create a disposable test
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

Record the result of each step and any redacted diagnostics. Investigate
failures against the candidate API manifest and the staging deployment before
promoting the release.
