# Change: Add layered provisioning orchestration for Cloud Computers (Sprites 1 first)

## Why
On newly created Fly Sprites 1.0 Cloud Computers, both the built-in Agent and Cloud BYO CLIs (Claude Code / Codex) cannot take screenshots or control the desktop/browser unless someone has manually opened the Screen viewer first. The `cua-driver` binary is installed to `/usr/local/libexec/cua-driver` at bootstrap, while its CLI wrapper (`/usr/local/bin/cua-driver`), `puppyone-desktop`, `SKILL.md` files, and desktop daemon (`Xvnc` + `XFCE4` + `cua-driver serve`) are only installed and started on first Screen open. Furthermore, the backend silently strips the entire computer-use prompt whenever `.desktop-installed` is absent, and `execd` / `agent-compute/runs.mjs` lose `PUPPYONE_SANDBOX_FEATURES` across `sudo -n --`.

## What Changes
- Introduce declarative software layers (`backend/agent-worker/layers/`: `system-base`, `computer-use`, `desktop`) with `layer.json`, idempotent `install.sh`, fast `check.sh`, and hash-checked `versions.lock.json`.
- Add an in-VM root executor (`run.mjs`), root local helper (`helper.mjs` on `/run/puppyone-layers/helper.sock`), shared disk-backed state reader (`state.mjs`), and CLI pre-check client (`ensure-client.mjs`).
- Split `computer-use` (CLI wrappers, skills, telemetry config; installed at creation) from `desktop` (Xvnc, XFCE4, Chrome; installed in the background after creation for entitled orgs and on-demand on first `cua-driver` / `puppyone-desktop` / Screen use).
- Add backend orchestration package `backend/src/platform/sandbox/provisioning/` (`layers.py`, `reconcile.py`, `status.py`) reading `layer.json` and existing `catalog.py` Profiles/Features with strict boundary isolation (never importing Workspace, Access, Agent, or entitlement modules).
- Wire the five reconciliation moments for newly created Sprites 1.0 computers tagged `resource.provisioning = "layers"`:
  1. Allocation (`_allocate_v1`)
  2. First ready (`opening.py` for single-host `is_default` computers and `lifecycle.py` for non-default workbenches)
  3. Resume (`_start_v1`)
  4. Agent run start (`runner.py`)
  5. First on-demand use (`cua-driver`/`puppyone-desktop` -> `helper.mjs`, plus `screen/session.py` sharing one deduplicated task table).
- Report truthful four-state computer-use status (`ready`, `preparing`, `failed`, `not_enabled`) to built-in Agents (`loop.mjs`) and BYO CLIs (`execd/daemon.mjs`, `agent-compute/runs.mjs`) while retaining `desktop_enabled` for backward compatibility with older workers.
- Update `backend/.dockerignore` so the hosted backend image ships `agent-worker/layers/*/layer.json`, `agent-worker/layers/versions.lock.json`, and `agent-worker/agent-compute/catalog.json`.
- Keep all pre-existing v1 Sprites (lacking `resource.provisioning = "layers"`), Fly Machines, local Docker, and Sprites 2 completely unchanged in P1. P2 (in-place upgrade of existing v1 Sprites) and P3 (image build reuse for Fly/Docker/Sprites 2) remain separately gated.

## Impact
- Affected spec: `agent-chat`
- Affected code:
  - `backend/agent-worker/layers/`, `sprites-init.mjs`, `loop.mjs`, `workbench-controller.mjs`, `agent-compute/runs.mjs`, `execd/daemon.mjs`, `screen/supervisor.mjs`, `screen/assets/bin/cua-driver`, `screen/assets/bin/puppyone-desktop`, `screen/assets/skills/computer-use/SKILL.md`, `Dockerfile`, `write-runtime-manifest.mjs`, `SPRITES.md`
  - `backend/src/platform/sandbox/provisioning/`, `backend/src/platform/sandbox/providers/sprites/provider.py`, `bootstrap.py`, `policy.py`
  - `backend/src/platform/workspace/opening.py`, `lifecycle.py`, `screen/session.py`
  - `backend/src/platform/agent/runtime/control/runner.py`
  - `backend/.dockerignore`, `.github/workflows/agent-runtime-contracts.yml`
- Zero database schema migrations; zero changes to existing `binding`, `resource.image_id`, `resource_identity()`, or `/opt/puppyone-agent/.sprites-artifact`.
- No secrets or provider credentials ever enter Cloud Computers, plans, receipts, or logs.

## Authorization
Authorized by the user via `~/project/artifact/cloud-provisioning/handoff.md` and `~/project/artifact/cloud-provisioning/architecture.md` (2026-12-08) in an isolated worktree (`~/project/puppyone-provisioning`, branch `codex/cloud-provisioning-layers`). Pushing, opening a PR, merging, deploying to staging/production, and P2 deployment / P3 work require explicit user approval.
