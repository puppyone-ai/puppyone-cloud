## ADDED Requirements

### Requirement: Declarative Cloud Computer Provisioning Layers
The system SHALL define Cloud Computer software layers as declarative data (`backend/agent-worker/layers/<id>/layer.json`, idempotent root `install.sh`, read-only `check.sh`, and hash-locked `versions.lock.json`) orchestrated by `backend/src/platform/sandbox/provisioning/` using existing `catalog.py` Profiles and Features without modifying database schemas.

#### Scenario: Layer catalog validation and dependency ordering
- **WHEN** the backend loads provisioning layers from `agent-worker/layers/*/layer.json`
- **THEN** every layer declares valid `id`, positive integer `version`, acyclic `needs`, known `catalog.FEATURES` `feature` (or `null`), valid `when` (`create`, `background`, `on_demand`), `network` domain list, and positive `timeout_seconds`
- **AND** `order(ids)` returns dependencies before dependents
- **AND** automated tests fail if any layer script or metadata changes without incrementing `version` in `versions.lock.json`.

#### Scenario: Backend container image includes provisioning metadata
- **WHEN** the hosted backend Docker image is built from `backend/`
- **THEN** `agent-worker/layers/*/layer.json`, `agent-worker/layers/versions.lock.json`, and `agent-worker/agent-compute/catalog.json` are present inside `/app/agent-worker/` and loadable at runtime.

### Requirement: Five-Moment Layered Reconciliation on New Sprites 1 Computers
The system SHALL reconcile provisioning layers for newly created Sprites 1.0 computers tagged with `resource.provisioning = "layers"` across allocation, post-creation readiness, resume, Agent run start, and on-demand use while leaving pre-existing v1 Sprites, Fly Machines, local Docker, and Sprites 2 completely unchanged.

#### Scenario: New Sprites 1 computer ships computer-use CLI at creation and installs desktop in the background
- **WHEN** a new Sprites 1.0 computer is allocated
- **THEN** `_allocate_v1` writes an initial `/opt/puppyone/layers/plan.json` (marking background layers `allowed: false, reason: "pending"`), installs `create`-phase layers (`system-base`, `computer-use`), sets `resource.provisioning = "layers"`, and records `resource.layers`
- **AND** once the workspace first becomes ready, the workspace layer evaluates desktop entitlement, rewrites `plan.json`, and schedules deduplicated background installation of `desktop` when entitled without writing to `cloud_workbenches` from the background task.

#### Scenario: Pre-existing v1 Sprites and other providers remain unaffected
- **WHEN** a computer lacks `resource.provisioning == "layers"` (pre-existing v1 Sprites, Fly, Docker, Sprites 2)
- **THEN** allocation, resume, Screen opening, and Agent runs execute their existing legacy paths with unchanged behavior
- **AND** `.sprites-artifact` and `resource.image_id` remain untouched.

#### Scenario: Screen opening deduplicates with background desktop installation
- **WHEN** an entitled user opens Screen while background `desktop` layer installation is already running for that computer
- **THEN** `screen/session.py` shares the same in-process task table and in-VM global install lock so `desktop` is installed only once.

### Requirement: Bounded Local On-Demand Desktop Ensure Helper
The system SHALL run a root local helper (`layers/helper.mjs` on `/run/puppyone-layers/helper.sock`, started by `sprites-init.mjs` on v1 computers) that allows `cua-driver` and `puppyone-desktop` wrappers to prepare or start the desktop on demand strictly within the allowance written by the backend in `/opt/puppyone/layers/plan.json`.

#### Scenario: Entitled computer prepares or wakes desktop on first CLI call
- **WHEN** an Agent executes `cua-driver call ...` or `puppyone-desktop ...` while `/run/puppyone-desktop/cua-driver.sock` is absent and `/run/puppyone-layers/helper.sock` exists
- **THEN** the wrapper invokes `ensure-client.mjs desktop --wait 100`
- **AND** if `desktop` is installed, `helper.mjs` starts the screen supervisor and exits `0` once `cua-driver.sock` is ready
- **AND** if `desktop` is still installing past the wait window, `ensure-client.mjs` exits `75` with an actionable retry message on stderr rather than letting the CLI time out and kill the tool call.

#### Scenario: Non-entitled computer refuses on-demand desktop installation
- **WHEN** `plan.json` marks `desktop` as `allowed: false` with `reason: "not_entitled"`
- **THEN** `helper.mjs` refuses installation without running `install.sh`
- **AND** `ensure-client.mjs` exits `77` instructing the Agent that computer use is not enabled for this project.

#### Scenario: Concurrent requests coalesce and recent failures honor cooldown
- **WHEN** multiple callers request `ensure` for `desktop` concurrently or repeatedly after a failure
- **THEN** concurrent callers attach to the single in-flight installation under `/run/puppyone-layers/install.lock`
- **AND** repeated requests within 5 minutes of a failure return the cached failure immediately without re-running `install.sh`
- **AND** status transitions back to retryable after 10 minutes.

### Requirement: Truthful Four-State Computer-Use Reporting to Agents
The system SHALL always inform built-in Agents and Cloud BYO CLIs of the true computer-use state (`ready`, `preparing`, `failed`, or `not_enabled`) rather than silently omitting desktop guidance or guessing from stripped environment variables.

#### Scenario: Built-in Agent receives state-specific system prompt with legacy compatibility
- **WHEN** `runner.py` starts a built-in Agent on a `resource.provisioning == "layers"` computer
- **THEN** it writes the current `plan.json`, reads layer receipts, computes `computer_use` (`state`, `eta_seconds`, `reason`), passes both `computer_use` and backward-compatible `desktop_enabled` (`true` for `ready` or `preparing`), and schedules background installation if entitled and missing
- **AND** `loop.mjs` selects the corresponding guidance constant for `ready`, `preparing`, `failed`, or `not_enabled`
- **AND** `workbench-controller.mjs` only pre-starts `ensureScreenRunning()` when `computer_use.state === "ready"`.

#### Scenario: Cloud BYO CLIs read disk-backed layer state instead of stripped env vars
- **WHEN** `execd/daemon.mjs` or `agent-compute/runs.mjs` launches Claude Code or Codex
- **THEN** it reads desktop state via `layers/state.mjs` from `/opt/puppyone/layers/plan.json` and receipts
- **AND** sets `DISPLAY` / `PUPPYONE_DESKTOP` when state is `ready` or `preparing`, appends the state-appropriate prompt in `runs.mjs`, and starts `ensureScreenRunning()` only when `ready`.
