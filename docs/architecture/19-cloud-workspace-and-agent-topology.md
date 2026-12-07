# 19 — Cloud Workspace, Shared Agents, and Personal BYO Agent Topology

> Status:
> - **Implemented on `qubits`**:
>   - **Pure Thin Project Host VM** (`is_default=true`, `workbench_kind='project_host'`, `profile='base'`): headless storage / Live Files / NFSv4.1 export / Git backup anchor ONLY — never runs desktop/GUI services and never runs any Agent Harness.
>   - **Unified Per-User Personal Agent VM** (`workbench_kind='personal_agent'`, `profile='personal_agent'`): hosts **all interactive Agent Harnesses** (`Cloud Pi` via `SharedTasks` plus `Claude Code`, `Codex`, `OpenCode`, `Pi` via `execd` / `agent-host`) AND each member's independent lazy-start **Cloud Computer Screen** (`Xvnc + XFCE4 + Chromium CDP + cua-driver pure CLI + WebRTC/VNC Screen streaming`), mounting `/workspace/repo` from the Project Host VM over Fly 6pn NFSv4.1.
>   - **Project-Shared Agent Chat** (`session_visibility='project'`, speaker attribution, visibility lock/unlock, ownership takeover) with sender-scoped execution routing to each speaker's own Personal Agent VM.
>   - **Pluggable Multi-Agent Collaboration Router** (`shared_machine` Tier 1, `fly_host_export` Tier 2, `juicefs_shared` Tier 3 slot, `isolated_branch` Tier 0).

---

## 1. Core Architectural Principle

In team and organization collaboration, **files and collaboration state are Project-scoped**, whereas **personal third-party AI subscriptions (OAuth credentials) are strictly User-scoped**:

1. **Shared Project Files (Pure Storage / Git Anchor — Project Host VM)**: Every Project has exactly one shared default Workspace VM (**Project Host VM**, `cloud_workbenches` unique on `project_id` where `is_default = true`, `profile = 'base'`). It owns `/data/workspace` → `/workspace/repo` (`refs/heads/workspace`), serves Live Files / SSE watch / Git sync & publish, and exports `/workspace/repo` over Fly 6pn NFSv4.1. **It never starts desktop/GUI processes and never runs any Agent Harness (not even `Cloud Pi`).**
2. **Unified Personal Agent VM (Execution + Independent Cloud Computer Screen)**: Every active Project member gets one isolated, strictly user-owned **Personal Agent VM** (`workbench_kind = 'personal_agent'`, `user_id = caller`, `profile = 'personal_agent'`) mounted onto the Project Host VM's `/workspace/repo` via Fly 6pn NFSv4.1. It hosts **all interactive Agent Harnesses** (`Cloud Pi` via `SharedTasks`, plus `Claude Code`, `Codex`, `OpenCode`, `Pi` via `execd` / `agent-host`) AND that user's own lazy-start **Cloud Computer Screen** (`Xvnc + XFCE4 + Chromium CDP 127.0.0.1:9222 + cua-driver pure CLI + WebRTC/VNC streaming`).
3. **Strict Isolation of Credentials & GUI**: Personal OAuth tokens (`~/.claude`, `~/.codex`, etc.), browser sessions, X11 display (`DISPLAY=:1`), AT-SPI tree, and `cua-driver` daemon (`/run/puppyone-desktop/cua-driver.sock`) stay strictly inside each user's own Personal Agent VM (`/home/node` persistent NVMe) — teammates share `/workspace/repo` and project-visible chat history without ever colliding on screens, mouse/keyboard focus, or personal credentials.

```text
                   ┌──────────────────────────────────────────────────────────┐
                   │        Dedicated per-Project Fly App & 6pn Network       │
                   │          (pw-<host_workbench_id>, hardware L3 isolated)  │
                   │                                                          │
  Live Files/Git ─►│  ┌────────────────────────────────────────────────────┐  │
  (Alice/Bob/Carol)│  │  Project Host VM (is_default=true, profile=base)   │  │
                   │  │  • Pure thin storage & Git host (NO desktop, NO    │  │
                   │  │    Agent Harnesses)                                │  │
                   │  │  • Owns persistent local NVMe (/data/workspace)    │  │
                   │  │  • Live Git working tree: /workspace/repo          │  │
                   │  │  • Live file ops, SSE watch, Sync/Publish & Backup │  │
                   │  │  • Exports /workspace/repo on 127.0.0.1:2049       │  │
                   │  │    (nfs-ganesha) behind per-VM Ed25519 SSH tunnel  │  │
                   │  └───────────────▲────────────────────▲───────────────┘  │
                   │                  │ Fly 6pn + Ed25519  │ Fly 6pn + Ed25519│
                   │                  │ NFSv4.1 / SSHFS    │ NFSv4.1 / SSHFS  │
                   │  ┌───────────────┴──────────┐ ┌───────┴────────────────┐ │
                   │  │ Alice's Personal Agent VM│ │ Bob's Personal Agent VM│ │
                   │  │ (user_id=alice,          │ │ (user_id=bob,          │ │
                   │  │  profile=personal_agent) │ │  profile=personal_agent)│
                   │  │ • ALL Harnesses: Cloud Pi│ │ • ALL Harnesses: Cloud │ │
                   │  │   + Claude/Codex/OpenCode│ │   Pi + Claude/Codex/...│ │
                   │  │ • Independent Screen     │ │ • Independent Screen   │ │
                   │  │   (Xvnc+XFCE+CDP+cua CLI)│ │   (Xvnc+XFCE+CDP+cua)  │ │
                   │  │ • Persistent /home/node  │ │ • Persistent /home/node│ │
                   │  │ • /workspace/repo (NFS)  │ │ • /workspace/repo (NFS)│ │
                   │  └──────────────────────────┘ └────────────────────────┘ │
                   └──────────────────────────────────────────────────────────┘
```

---

## 2. Implemented Architecture on `qubits`

### 2.1 Shared Project Workspace VM (`Project Host VM`)

- **Schema & Ownership**: Enforced by `cloud_workbenches_project_default` (`UNIQUE (project_id) WHERE is_default AND owner_deleted_at IS NULL AND agent_registration_id IS NULL`) in `supabase/migrations/20261121020000_expand_shared_project_workspace.sql`.
- **Member Admission**: `_cloud_workbench_user_admitted(w, p_user, p_project, p_require_write)`:
  - For `is_default = true` (Project Host VM): admits any Project member via `resolve_project_role(p_project, p_user)` (`admin` / `editor` for writes & execution; `viewer` for read-only activity).
  - For non-default Workbenches (External Agent VMs and future Personal Agent VMs): **strictly bound to `w.user_id = p_user`**.
- **Storage Layout**:
  - Local Fly persistent NVMe volume `/data/workspace` is bind-mounted onto `/workspace`; the canonical working copy lives at `/workspace/repo` on `refs/heads/workspace`.
  - Profiles are declared in `backend/src/platform/sandbox/catalog.py` (sharing one unified container image):
    - `base` (**Project Host VM**): `features = ()`, `persist_paths = ()` — pure thin storage, Live Files, NFSv4.1 export, and Git backup only.
    - `personal_agent` (**Personal Agent VM**): `features = ("desktop", "screen_stream", "browser")`, `persist_paths = ("/home/node",)` — unified per-user execution + lazy-start Cloud Computer Screen + `cua-driver` pure CLI (no MCP).
    - `desktop`: backward-compatible alias for legacy pre-refactor bindings.

### 2.2 Four-Tier Multi-Agent Collaboration Topologies

Managed by `AgentCollaborationRouter` in `backend/src/platform/workspace/collaboration.py` and toggled per Project via `SandboxSettings.isolated_agent_sandboxes` (`backend/src/platform/workspace/service.py`):

| Tier | Mode | Status | Compute VM | Live Shared Files | Storage Mount Mechanism |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `shared_machine` | Implemented (current default) | Shared Project Host VM | Yes | Local ext4 NVMe bind-mount (`/data/workspace` → `/workspace`) |
| **Tier 2** | `fly_host_export` | Implemented (`isolated_agent_sandboxes=true`) | Isolated per-Agent Fly MicroVM | Yes | SSH-tunneled Kernel NFSv4.1 (`nfs-ganesha`, default) or SSHFS over Fly 6pn onto `/workspace/repo` |
| **Tier 3** | `juicefs_shared` | Pluggable slot (`implemented=False`) | Isolated per-Agent Fly MicroVM | Yes | Per-Project JuiceFS POSIX volume (isolated Postgres metadata schema + prefix-scoped S3 + local NVMe cache) |
| **Tier 0** | `isolated_branch` | Legacy / rollback | Isolated per-Agent VM | No | Separate local disk + dedicated branch `refs/heads/agents/<registration>` |

#### Tier 2 (`fly_host_export`) Security & Lifecycle Guarantees

Implemented across `backend/agent-worker/fly-mount.mjs`, `backend/agent-worker/workbench-host-export.mjs`, `backend/agent-worker/fly-egress.mjs`, `backend/src/platform/workspace/lifecycle.py`, `backend/src/platform/sandbox/providers/fly/naming.py`, and `supabase/migrations/20261124020000_enable_fly_host_export_routing.sql`:

1. **Cross-Project Hardware Isolation**: Tier 2 Agent VMs are placed inside the Project Host VM's dedicated Fly app (`pw-<host_workbench_id>`), so Fly's 6pn private network prevents cross-Project packet routing even for root.
2. **Zero Open NFS Ports on Network**: On the Host VM, `nfs-ganesha` binds strictly to `127.0.0.1:2049`. The Host `sshd` listens only on the Fly 6pn IPv6 address (`fdaa::/16`) and accepts only per-Agent Ed25519 public keys restricted to `permitopen="127.0.0.1:2049"` + `ForceCommand /bin/false`.
3. **Egress Firewall (`nftables`)**: `fly-egress.mjs` blocks `uid 1000` (all task/agent processes) from reaching `fc00::/7` (Fly internal network & Machines API) and `127.0.0.1:{2049,2222,2223}` (root-only NFS/SSH tunnel ports).
4. **Coordinated Idle & Backup**: `cloud_workbenches.host_workbench_id` links each Agent VM to its Project Host VM. `cloud_workbench_idle_claim` prevents pausing the Host VM while any mounted Agent VM is active; Agent activity and `unpublished_changes` propagate to the Host VM so automatic Git backups capture every cross-VM edit.

---

## 3. How Shared Agents Are Used in Team Collaboration

This section defines the exact runtime behavior and ownership semantics for every Agent usage pattern in a team Project.

### 3.1 Built-in Shared Agent (`cloud_pi`, Platform Credits or Org BYOK)

Built-in Agents (`access_surfaces` with `kind='agent'`) are Project resources backed by `SharedTasks` (`backend/src/platform/agent/runtime/control/shared_tasks.py`) and durable session state in `chat_sessions` / `agent_runs`:

1. **Visibility Modes** (`supabase/migrations/20261202010000_expand_shared_project_chat.sql`):
   - `visibility = 'private'` (default): strictly bound to `chat_sessions.user_id`. Only the creator can read, run, stop, or approve tool calls.
   - `visibility = 'project'` (Shared Team Chat):
     - **Any Project role (`admin` / `editor` / `viewer`)** can read full chat history, run status, and live SSE streams.
     - **`admin` / `editor`** can submit follow-up prompts, approve/reject pending tool calls, stop active runs, or take over the task.
2. **Speaker Attribution**:
   - Each message records `chat_messages.sender_user_id`; `_agent_run_enrich` attaches `sender_name`, `sender_avatar_url`, `session_visibility`, `session_owner_user_id`, and `session_owner_name`.
   - In `runner.py`, prompts on `session_visibility = 'project'` sessions are automatically prefixed with `[<speaker>]` before entering the model context so the Agent knows which teammate spoke without altering stored raw prompt text.
3. **Lock / Unlock & Explicit Takeover** (`supabase/migrations/20261204010000_expand_shared_task_visibility_takeover.sql`):
   - `agent_run_session_visibility`: only the current `session_owner_user_id` can toggle a session between `'private'` (locked) and `'project'` (shared).
   - `agent_run_session_takeover`: any authorized `admin` / `editor` can take over a `'project'`-visible session—transferring `chat_sessions.user_id` to themselves and requesting stop on any in-flight run so there is never an ambiguous dual driver.
4. **Execution Target**: Runs strictly inside the sender's own **Personal Agent VM** (`SharedTasks` borrows the caller's `workbench_kind = 'personal_agent'` VM, never the Project Host VM) and edits `/workspace/repo` live over Fly 6pn NFSv4.1. In `visibility = 'project'` shared chats, Alice's turns execute on Alice's Personal Agent VM and Bob's turns execute on Bob's Personal Agent VM while sharing the same conversation history and `/workspace/repo`.

### 3.2 External Invited Agents (`agent_links`)

External agents (e.g., an external OpenClaw / terminal agent invited via `pai_...` link in `backend/src/platform/access/agent_links.py`) authenticate with their own Ed25519 key over HTTPS/SSH:

- Under **Tier 1 (`shared_machine`)**: commands execute directly inside the Project Host VM (max 5 external seats per Project), preceded by a best-effort safety Git snapshot (`_checkpoint_default_workspace`).
- Under **Tier 2 (`fly_host_export`)**: each approved registration receives its own isolated Agent VM linked via `host_workbench_id`, mounting `/workspace/repo` via NFSv4.1 so edits appear live in PuppyOne while process memory, packages, and `/home/node` remain isolated.

### 3.3 Personal BYO Agent CLIs (`claude` / `codex` / `opencode`) — Target Model

When a team member brings their own Claude Pro/Max, ChatGPT Plus/Pro, or personal API key to a Cloud Project:

| Dimension | Built-in Cloud Pi (`cloud_pi`) | Personal BYO Agent (`claude` / `codex` / `opencode` / `pi`) |
| :--- | :--- | :--- |
| **Quota / Billing** | PuppyOne managed credits or Org-level commercial API Key | User's own personal subscription (OAuth) or personal API Key; PuppyOne bills only VM compute/storage |
| **Execution VM** | Caller's isolated **Personal Agent VM** (`workbench_kind = 'personal_agent'`, `user_id = caller`) | Caller's isolated **Personal Agent VM** (`workbench_kind = 'personal_agent'`, `user_id = caller`) |
| **Cloud Computer Screen & `cua-driver` CLI** | Shared within caller's Personal Agent VM (`DISPLAY=:1`, `/run/puppyone-desktop/cua-driver.sock`, Chromium CDP `127.0.0.1:9222`) | Shared within caller's Personal Agent VM (`DISPLAY=:1`, `/run/puppyone-desktop/cua-driver.sock`, Chromium CDP `127.0.0.1:9222`) |
| **Workspace Files** | Live NFSv4.1 mount of Host VM's `/workspace/repo` | Live NFSv4.1 mount of Host VM's `/workspace/repo` |
| **Credential Storage** | Server-side managed inference gateway (no keys in sandbox) | Persistent per-user NVMe `/home/node` inside the user's Personal Agent VM (`0700`/`0600`) |
| **Who Can Trigger Execution** | Each turn executes strictly in the **sender's own Personal Agent VM** (`w.user_id = p_user`) | **Strictly `w.user_id = p_user` (owner only)** — never another member, not even Project Admin |
| **Private Chat (`visibility='private'`)** | Owner only, routed to owner's Personal Agent VM | Owner only, routed to owner's Personal Agent VM |
| **Shared Chat (`visibility='project'`)** | **History & file edits are shared**, each turn routes to the **sender's own Personal Agent VM** | **History & file edits are shared**, each turn routes to the **sender's own Personal Agent VM** |

### 3.4 Critical Invariant: Personal BYO Agents Inside Shared Team Chats

A Project-shared chat thread (`visibility = 'project'`) allows teammates to collaborate visibly on the same task, **without ever sharing personal OAuth credentials or quotas**:

1. **Read Sharing**: When Alice runs her personal Claude Code in a `project`-visible thread, Bob and Carol see her messages, tool outputs, and live file diffs in `/workspace/repo` in real time.
2. **Sender-Scoped Execution Routing**: If Bob posts a follow-up prompt in that same thread:
   - The backend **never** dispatches Bob's run to Alice's Personal Agent VM.
   - Instead, the run routes to **Bob's selected Agent**: either Bob's own Personal Agent VM (using Bob's Claude/Codex account) or the Project's Shared Built-in Agent (using Org/managed quota).
   - If Bob selects `claude` / `codex` but has not authorized his own account in this Project yet, the UI prompts Bob to connect his own account or switch to the Shared Built-in Agent.
3. **Takeover Semantics**: Calling `agent_run_session_takeover` transfers ownership of the `chat_sessions` thread and stops Alice's active run; it **never** transfers ownership or access to Alice's Personal Agent VM.
4. **Offboarding / Revocation**: Removing Alice from a Project or Organization immediately triggers `revoke_host_export_agent`, severing her Personal Agent VM's Ed25519 NFS tunnel to the Project Host VM. Alice loses all access to company files immediately, while the Organization never gains access to Alice's personal OAuth tokens.

---

## 4. Sandbox Runtime Design for Personal BYO Agent VMs

### 4.1 Storage & I/O Split

Each Personal Agent VM has two distinct storage domains:

| Mount Path | Backing Storage | Scope & Durability | What Lives Here |
| :--- | :--- | :--- | :--- |
| `/workspace/repo` | Host VM NVMe via 6pn NFSv4.1 (Tier 2) / JuiceFS (Tier 3) | Project-shared, live | Repository files, docs, code edited collaboratively by humans & agents |
| `/home/node` | Agent VM's own small persistent local NVMe volume (e.g., 1–5 GiB) | Strictly per-user, survives pause/wake & image upgrade | `~/.claude/`, `~/.codex/`, `~/.config/opencode/`, `~/.local/bin/`, user skills, CLI caches |
| `/tmp` & `/home/node/.cache` | Local NVMe / tmpfs | Fast local scratch | `npm_config_cache`, `CARGO_TARGET_DIR`, `UV_CACHE_DIR`, build scratch (avoids small-file NFS stalls) |

> **Performance Best Practice**: Do not run tens of thousands of tiny package-manager/compiler writes directly over NFS when avoidable. Default Personal Agent VM environments should point package caches (`npm_config_cache`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`) to `/home/node/.cache` on local NVMe while keeping source edits in `/workspace/repo`.

### 4.2 CLI Distribution & Auto-Update Strategy

Use a **hybrid strategy** that decouples CLI churn from base OS image rebuilds:

1. **Phase 1 (Immediate)**:
   - Pre-install Tier-1 CLIs (`claude`, `codex`, `opencode`) in `backend/agent-worker/Dockerfile` under `/opt/puppyone/agents/bin`.
   - Set `PATH="/home/node/.local/bin:/opt/puppyone/agents/bin:..."` so user self-upgrades or CLI built-in updaters land in persistent `/home/node/.local/bin` and override the baked version without hitting read-only system paths.
   - Support **1-click on-demand install** for Tier-2 CLIs (`pi`, `hermes`, custom CLIs) into `/home/node/.local/share/puppyone/runtimes/` so they survive VM restarts and don't bloat every base image.
2. **Phase 2 (Scale)**:
   - Extract Tier-1 CLIs out of the VM rootfs into a centrally maintained, version-pinned **read-only runtime layer** (`/opt/puppyone/runtimes`) mounted into Agent VMs, enabling fleet-wide CLI updates without rebuilding VM images.

### 4.3 Headless Credential Storage & Security

- Linux headless MicroVMs lack macOS Keychain and desktop DBus/gnome-keyring sessions.
- Configure CLIs in headless file-backed credential mode under `/home/node` with strict `0700` directory / `0600` file permissions owned by `uid 1000`.
- **Hard Rules**:
  - Personal OAuth tokens live **only** inside the user's encrypted persistent `/home/node` volume—never in PostgreSQL, never in S3, never in public/shared snapshots, never in container image layers.
  - BYOK API Keys (Org or User) are injected at runtime via memory-backed `tmpfs` (`/run/puppyone-agent/env`) or process env, never written into `/workspace/repo`.

### 4.4 Controlled Internet Egress & IP Hygiene

- Currently, `supabase/migrations/20261031020000_internal_workspace_internet.sql` enforces `CHECK (NOT internet_access OR is_default)`, blocking outbound internet on non-default VMs.
- **Required Change**: Introduce `workbench_kind` (`'project_host' | 'personal_agent' | 'external_agent'`) and relax the constraint to allow `internet_access = true` for `'project_host'` and `'personal_agent'`.
- **Firewall Preservation**: `backend/agent-worker/fly-egress.mjs` already supports `internet === 'open'`, which allows `uid 1000` outbound public HTTPS (to `api.anthropic.com`, `claude.ai`, `chatgpt.com`, `api.openai.com`, etc.) while keeping `PRIVATE_V4`, `fc00::/7` (Fly internal network), and `127.0.0.1:{2049,2222,2223}` unconditionally rejected.
- **NAT / Egress IP Hygiene**: Do not funnel all users' OAuth traffic through a single shared static NAT IP (risks upstream abuse/403 triggers). Rely on per-region Fly egress pools or sharded egress gateways.

### 4.5 Remote `AgentHost` Protocol & Loopback OAuth Relay

Add a lightweight control module (`backend/agent-worker/agent-host.mjs`) running over the existing authenticated Workbench control channel with 5 primitives:

| Control Action | Direction & Responsibility |
| :--- | :--- |
| `agent.discover` | Scans `PATH` + `/opt/puppyone/agents/bin` + `/home/node/.local/bin`; checks CLI version and local auth state (`logged_in` / `needs_auth` / `not_installed`). |
| `agent.inspect` | Returns available models, reasoning effort presets, and supported modes for an installed CLI. |
| `agent.install` | On-demand installs or upgrades a supported Tier-2/Tier-1 CLI into `/home/node/.local/...`. |
| `agent.auth_start` / `agent.auth_callback` | Spawns CLI login (`claude login` / `codex login`), captures the PKCE authorization URL + ephemeral loopback port (`127.0.0.1:<port>`), returns the URL to Desktop to open in the user's local browser; when Desktop receives the redirect (`code` + `state`), control plane forwards it to `agent.auth_callback`, which replays `GET http://127.0.0.1:<port>/callback?...` locally inside the Personal Agent VM (or feeds device/paste code to PTY stdin as fallback). |
| `agent.run` / `agent.stop` | Executes a turn inside `/workspace/repo` as `uid 1000`, streaming normalized events (text deltas, thinking, tool calls, approval requests, usage) back over SSE. |

### 4.6 Cost & Lifecycle Discipline

- **Lazy Provisioning**: Never pre-create Personal Agent VMs for all project members. Provision a member's Personal Agent VM lazily when they start an interactive Agent run (`Cloud Pi` or BYO CLI) or open their Cloud Computer Screen.
- **Zero Idle Desktop Overhead**: Even on a running Personal Agent VM, `Xvnc + XFCE4 + dbus-daemon + cua-driver serve` stay idle at boot (0 MB desktop RAM) and lazy-start on first Screen viewer or GUI/browser Agent turn.
- **No Agents or Desktop on Project Host VM**: The Project Host VM runs solely Live Files, SSE watch, NFSv4.1 export, and Git sync/publish/backup, keeping the shared project anchor minimal and predictable.
- **Aggressive Idle Pause**: Personal Agent VMs auto-pause after a short idle window (stopping compute billing while keeping the small `/home/node` persistent volume intact), and release their Host VM keep-alive hold so the Project Host VM can pause too once idle.
- **Cross-Project Evolution**:
  - **Phase 1 (Tier 2 `fly_host_export`)**: One Personal Agent VM per `(project_id, user_id)` inside the Project's dedicated Fly app (`pw-<host_workbench_id>`). Preserves strict hardware 6pn isolation; re-authorizing in a new project takes one browser confirmation click.
  - **Phase 2 (Tier 3 `juicefs_shared`)**: When storage moves out of the Host VM into per-Project JuiceFS volumes, a user can optionally hold **one global Personal Agent VM** that dynamically mounts the active Project's JuiceFS volume, achieving single-login across all Projects.

---

## 5. Phased Implementation Plan (Codebase Change Map)

To implement this cleanly on `qubits` following existing repository conventions (see `docs/architecture/13-database-release-governance.md` and `docs/architecture/18-concurrency-boundary.md`):

### Phase 1 — Personal BYO Agent VM on Tier 2 (`fly_host_export`)

1. **Database Migration (`supabase/migrations/`)**
   - Add `workbench_kind text NOT NULL DEFAULT 'project_host'` (`'project_host' | 'personal_agent' | 'external_agent'`) to `cloud_workbenches` (backfilling `agent_registration_id IS NOT NULL` as `'external_agent'`).
   - Add unique partial index on `(project_id, user_id) WHERE workbench_kind = 'personal_agent' AND owner_deleted_at IS NULL`.
   - Relax `cloud_workbenches_internet_internal_only` to `CHECK (NOT internet_access OR is_default OR workbench_kind = 'personal_agent')`.
   - Add SQL RPC `cloud_workbench_personal_agent(p_user, p_project)` that ensures the Project Host VM exists, creates/returns the caller's `personal_agent` workbench with `host_workbench_id = host.id`, `collaboration_mode = 'fly_host_export'`, `internet_access = true`, and keeps `_cloud_workbench_user_admitted` strictly locked to `w.user_id = p_user`.
   - Ensure `cloud_workbench_idle_claim` and `unpublished_changes` propagation treat `personal_agent` identically to Tier 2 `external_agent` (already keyed on `host_workbench_id`).
2. **Backend Control Plane (`backend/src/platform/workspace/` & `backend/src/platform/sandbox/`)**
   - Add a `personal_agent` profile in `backend/src/platform/sandbox/catalog.py` with `persist_paths=("/home/node",)`.
   - Extend `WorkbenchLifecycle` (`lifecycle.py`) to open/resume/pause/revoke `personal_agent` VMs via the existing `_start_fly_host_export` and `ensure_host_export_mounted` paths.
   - Hook org/project membership removal to call `revoke_host_export_agent` on the removed member's `personal_agent` VMs.
   - Expose control-plane endpoints for `agent-host` discovery, OAuth start/callback relay, and BYO run submission, enforcing **sender-scoped routing** on `visibility = 'project'` shared chats.
3. **Sandbox Image & Worker (`backend/agent-worker/`)**
   - Pre-install Tier-1 CLIs (`claude`, `codex`, `opencode`) in `Dockerfile` under `/opt/puppyone/agents/bin` with `/home/node/.local/bin` first on `PATH` and local NVMe cache env vars.
   - Implement `agent-host.mjs` (`discover`, `inspect`, `install`, `auth_start`, `auth_callback`, `run`, `stop`) and wire it into `runtime-contract.mjs` capability negotiation.
   - Verify `fly-egress.mjs` + `workbench-host-export.mjs` integration tests with `internet_access = true` on a Tier 2 Agent VM (confirming public HTTPS works while `fc00::/7` and `127.0.0.1:{2049,2222,2223}` remain blocked).
4. **Desktop Client (`puppy-one-rust/src/workspace/cloud/`)**
   - Connect Cloud Computer Model Picker discovery (`discover` / `inspect`) to the user's Personal Agent VM (with lazy creation on first connect).
   - Add OAuth browser launch + local loopback/deep-link callback forwarding to the backend `auth_callback` endpoint.
   - In shared project chats (`visibility = 'project'`), display each run's speaker and Agent provenance cleanly and route replies strictly to the active user's own Personal Agent VM or the Project's Shared Built-in Agent.

### Phase 2 — Scale & UX Polish

1. **Shared Read-Only CLI Runtime Layer**: Mount centrally updated `/opt/puppyone/runtimes` into Agent VMs to eliminate base-image churn for weekly CLI updates.
2. **Tier 3 `juicefs_shared` Activation**: Implement `JuiceFsSharedTopology` in `collaboration.py` and `fly-mount.mjs` so Project storage no longer depends on the Project Host VM staying awake as an NFS server, unlocking optional single-login global Personal Agent VMs across Projects.

---

## 6. Fly Sprites 2 Cloud Computer Architecture (All New Projects)

To eliminate Fly Machines' hard per-organization total Machine count limit (`workbench_provider_capacity` / `422 machine limit`, where even stopped Machines count toward the quota), **all newly created Projects** run on **Fly Sprites 2** (`https://api.sprites.dev`, `Sprites-Api-Beta: 2026-12-01`), while **all previously created Fly Machine Projects remain frozen and untouched** on `fly` (`CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS=fly`).

### 6.1 Key Architectural Decisions (Best-Practice Fusion)

1. **Zero Database Schema Migration & Zero Client Breaking Changes**:
   - Preserve `cloud_workbenches.collaboration_mode = 'fly_host_export'` as the canonical Tier 2 host-export collaboration mode (avoiding breaking Postgres `CHECK` constraints and `SECURITY DEFINER` RPCs).
   - Dispatch the underlying private transport dynamically by the Project Host's bound provider: `fly` uses Fly 6pn IPv6 (`fdaa::/16`), while `sprites` uses Sprites 2 Per-Project Cluster internal TCP (`workspace--<host>.sprite.internal:2222`).
   - Rust GPUI Desktop, Web client, and all public `/workbench/*` OpenAPI endpoints remain unchanged.
2. **Provider Follows the Project Host (Legacy Fly Coexistence)**:
   - New Project Hosts bind to `CLOUD_AGENT_SANDBOX_PROVIDER` (`sprites`).
   - Non-Host workbenches (`personal_agent`, `external_agent` with `host_workbench_id`) **inherit their Project Host's provider** (`resolve_workbench_provider()`). Legacy Fly Projects continue working on `fly` untouched — zero cross-provider mount attempts and zero deletion/modification of existing Fly Machines.
3. **Single Unified Private OCI Image (`USER root`, Lazy Screen)**:
   - One digest-pinned OCI image (`CLOUD_AGENT_SPRITES_IMAGE`) serves every new Sprite (Node 22 + `agent-worker` + TigerVNC + XFCE4 + Chromium CDP + `puppyone-stream` + `cua-driver 0.73.1` pure CLI + `nfs-ganesha` + `openssh-server` + `sshfs` + `fuse3`).
   - Sprites 2 pulls the image once per organization (and optionally supports `image -> template -> checkpoint -> fork`).
   - `screen/supervisor.mjs` lazy-starts GUI processes on demand (0 MB GUI RAM on Project Host Sprites and idle Personal Agent Sprites).
   - Because the custom OCI image defaults to `USER root` without `sudo`, Sprites 2 exec commands invoke binaries directly without `sudo -n --`.
4. **Per-Project Cluster + Per-Agent Exact `ServiceGrant` (Dual-Layer Isolation & Revocation)**:
   - Each new Project gets a dedicated Sprites 2 `cluster_id = p-<project_hex>`.
   - Project Host Sprite registers internal TCP service `workspace` on port `2222` (no public URL).
   - Each Personal/External Agent Sprite receives an **exact `source_ref` `ServiceGrant`** (`source_ref=<agent_name>` -> `target_ref=<host_name>/workspace`) plus a per-Agent Ed25519 key pinned on Host `sshd` (`permitopen="127.0.0.1:2049"` or `internal-sftp`) and Host key pinning (`StrictHostKeyChecking=yes`).
   - Removing a Project member or deleting an Agent revokes **both** the Sprites 2 `ServiceGrant` (host fabric cut) and the Host VM SSH key + live tunnel.
5. **Full Three-Stream Binary Multiplexing (`screen`, `screen_signal`, `agent_exec`)**:
   - `SpritesRuntimeProvider.capabilities.streams = frozenset({"screen", "screen_signal", "agent_exec"})`.
   - `ByteExecChannel` streams raw un-decoded bytes over Sprites 2 non-TTY WebSocket `/exec` frames (`0x00` stdin, `0x04` EOF, `0x01` stdout, `0x02` stderr, `0x03` exit) and **always invokes `POST /exec/{session_id}/kill` on close** so detached exec sessions never leak the 32-session per-Sprite cap.
6. **Network Policy Cold-Restart Avoidance & Pause Anti-Wake Discipline**:
   - Sprites are created with `start: false`, receive their `NetworkPolicy` before the first start (`host` = `deny *`; `personal_agent` = `open` or `standard` policy profile), register managed services, and then `POST /start`.
   - Inside the VM, `sprites-init.mjs` enforces `nftables` UID 1000 egress rules sealing `*.sprite.internal`, private/link-local CIDRs, and loopback export ports (`127.0.0.1:{2049,2222,2223}`), plus bind-masking `/.sprite/api.sock` when present.
   - During `pause_resource`, Agent Sprites stop `puppyone-mount` first (cleanly severing the TCP tunnel to Host so Host is never kept awake), delete `keep-awake`, kill remaining exec sessions, and `POST /stop` until `warm`/`cold`/`suspended` is confirmed.

### 6.2 Final Unified System Architecture Diagram

```text
+=====================================================================================================+
| Clients (Zero Breaking Changes — OpenAPI & Protocols 100% Preserved)                                |
|  [PuppyOne Desktop (Rust GPUI)]   [Web Client]   [External SSH / CLI Agents]                        |
+=======================================+======================================+======================+
                                        | HTTPS / WSS                          | WebRTC H.264 Media
                                        v                                      | (UDP/TLS via TURN)
+========================================================================+     |
| Control Plane (Railway: puppyone-cloud Backend + Sandbox Worker)       |     |
|                                                                        |     |
|  [Workspace API / Access SSH Gateway / Screen Session / Pi Dispatcher] |     |
|                                  |                                     |     |
|  [Lifecycle & Collaboration]     v                                     |     |
|   * Zero DB Migration: reuses collaboration_mode='fly_host_export'     |     |
|   * Dispatches 6pn (fly) vs internal TCP (sprites) by Host provider    |     |
|                                  |                                     |     |
|  [Provider Router (registry.py) — Provider Follows Project Host]       |     |
|   * New Project Host  ──────────► sprites (Fly Sprites 2)              |     |
|   * Personal / Ext Agent ───────► inherits Project Host's provider     |     |
|   * Legacy Fly Projects ────────► fly (frozen, untouched, never deleted)     |
+================+=====================================+=================+     |
                 | (Legacy Fly Projects)               | (All New Projects)    |
                 v                                     v                       |
+---------------------------------+   +----------------------------------------+
| Legacy Fly Machines (Frozen)    |   | Single Unified Private OCI Image       |
|  - provider='fly' rows intact   |   |  GHCR: puppyone-sandbox@sha256:...     |
|  - 6pn + fly_host_export active |   |   (Node22 + worker + Xvnc/XFCE/Chromium|
|  - No new Projects allocated    |   |    + puppyone-stream + cua-driver CLI  |
+---------------------------------+   |    + nfs-ganesha/sshfs/fuse3; USER root)|
                                      +--------------------+-------------------+
                                                           |
                                                           v
+=====================================================================================================+
| Fly Sprites 2 (api.sprites.dev, Sprites-Api-Beta: 2026-12-01)                                       |
|                                                                                                     |
|  +-----------------------------------------------------------------------------------------------+  |
|  | Per-Project Cluster: cluster_id = p-<project_hex>                                             |  |
|  |                                                                                               |  |
|  |  +------------------------------------+   Sprites 2 Internal TCP      +--------------------+  |  |
|  |  | Project Host Sprite (1 / Project)  |   Per-Agent Exact Grant       | Personal Agent     |  |  |
|  |  |  profile='base', is_default=true   | <===========================> | Sprite (1 / Member)|  |  |
|  |  |  Guest: 1 vCPU / 1 GB RAM / 100 GB |  1) Platform: ServiceGrant    |  profile=          |  |  |
|  |  |  FlyFS: /workspace/repo (SoT)      |     source_ref=<agent_name>   |   'personal_agent' |  |  |
|  |  |  Services:                         |     target_ref=<host>/workspace  Guest: 2C / 4 GB  |  |  |
|  |  |   - puppyone-init                  |     workspace--<host>         |  Mount:            |  |  |
|  |  |   - puppyone-files                 |     .sprite.internal:2222     |   /workspace/repo  |  |  |
|  |  |   - workspace (TCP :2222 internal) |  2) VM: Per-Agent Ed25519 +   |   (puppyone-mount) |  |  |
|  |  |     sshd -> 127.0.0.1:2049 ganesha |     Host Key Pinning          |  FlyFS: /home/node |  |  |
|  |  |  Constraints:                      |  3) Protocol: NFSv4.1 / SSHFS |  Harnesses:        |  |  |
|  |  |   - NO desktop, NO Agent harnesses |                               |   Cloud Pi + BYO   |  |  |
|  |  |   - NetworkPolicy: deny *          |                               |   CLIs (execd)     |  |  |
|  |  |   - NO public URL                  |                               |  Lazy Screen:      |  |  |
|  |  +-----------------+------------------+                               |   Xvnc+XFCE+CDP    |  |  |
|  |                    ^                  <========= Same Mount ========= |   +puppyone-stream |==+==+
|  |                    |                  +----------------------------+  |   +cua-driver CLI  |  |
|  |                    |                  | External Agent Sprite      |  |  Egress:           |  |
|  |                    |                  | (2C / 2G, /workspace/repo) |  |   Policy + nft     |  |
|  |                    |                  +-------------+--------------+  |   sealing internal |  |
|  |                    +----------------+---------------+                 +--------------------+  |  |
|  |                                     |                                                         |  |
|  |       Control Plane WSS /exec (TextChannel: control/files;                                    |  |
|  |        ByteChannel: screen / screen_signal / agent_exec; kill on close)                       |  |
|  +-----------------------------------------------------------------------------------------------+  |
+=====================================================================================================+
```

### 6.3 Codebase Hierarchy & Strict Unidirectional Dependency Layers

```text
Level 0 · API & Gateway (routers / SSH gateway / screen / pi_worker / personal_agent_exec)
            │  Business services only; zero provider SDK knowledge
            ▼
Level 1 · Workspace Orchestration (workspace/service.py, lifecycle.py, collaboration.py, workbench_host.py)
            │  Depends only on RuntimeProvider contract + registry.py + catalog.py
            ▼
Level 2 · Sandbox Contract & Routing (sandbox/port.py, registry.py, catalog.py, reaper.py)
            │  Routes by Project Host provider
            ├───────────────────────────────────────────┐
            ▼                                           ▼
Level 3 · Provider Orchestration                        [providers/fly/ (Frozen)]
          providers/sprites/provider.py
            │  Composes single-responsibility domain modules (acyclic)
            ▼
Level 4 · Sprites Domain Submodules
          naming.py │ images.py │ services.py │ grants.py │ policy.py │ keepalive.py │ streams.py │ capacity.py
            │  All external I/O goes through api/
            ▼
Level 5 · Sprites API Transport & Version Isolation
          providers/sprites/api/v2.py ──► api/client.py (REST+NDJSON) & api/exec.py (Text+Byte WS)
          providers/sprites/api/v1.py (Archived Sprites 1 fallback)
            │
            ▼
External · Fly Sprites 2 API (https://api.sprites.dev, wss://api.sprites.dev)
```

Key file map:
- **Sandbox (`backend/src/platform/sandbox/`)**: `port.py`, `registry.py`, `catalog.py`, `reaper.py`, `providers/sprites/{provider,naming,images,services,grants,policy,keepalive,streams,capacity}.py`, `providers/sprites/api/{client,exec,v2,v1}.py`, `providers/fly/` (frozen).
- **Workspace & Access (`backend/src/platform/workspace/`, `access/`)**: `collaboration.py`, `lifecycle.py`, `service.py`, `execution/workbench_host.py`, `access/adapters/ssh/hosted.py`, `config.py`.
- **In-Sandbox Runtime (`backend/agent-worker/`)**: unified `Dockerfile`, `sprites-init.mjs`, `sprites-mount.mjs`, `workbench-host-export.mjs`, `screen/supervisor.mjs` (lazy Screen), `fly-*.mjs` (frozen).
- **Release & Verification**: `backend/scripts/sprites_image_release.py`, `.github/workflows/_environment-release.yml`, `backend/tests/platform/sandbox/unit/test_sprites_*.py`, `backend/tests/agent/workbench_acceptance/{probe_sprites1_p0,probe_sprites2_p0,accept_sprites}.py`.
- **Phase 2 (Post-Cutover Hardening)**: in-place code hot-upgrade (`runtime_release.py` / `runtime-release.mjs`), scheduled checkpoints (`checkpoints.py`), and optional desktop wake-copy polish.

### 6.5 Sprites 1.0 Production Launch Path & `v1 / v2` Generation Router

While a Fly organization awaits Sprites 2 beta cohort allowlisting, all newly created Cloud Computers can run immediately on **Fly Sprites 1.0 (`CLOUD_AGENT_SPRITES_API_MODE=v1`)** while keeping the full Sprites 2.0 architecture reserved behind the same `SpritesRuntimeProvider` router (`api/v1.py` vs `api/v2.py`).

```text
                           Desktop / Web / CLI / External SSH
                                           │
                                           ▼
                      PuppyOne Backend (registry.py + SpritesRuntimeProvider)
                      Routes per Project binding: provider + api_version
             ┌─────────────────────────────┼─────────────────────────────┐
             ▼                             ▼                             ▼
   [Gen 0 · Frozen]              [Gen 1 · Sprites 1.0 GA]     [Gen 2 · Sprites 2.0 Reserved]
   provider="fly"                provider="sprites", v1       provider="sprites", v2
   providers/fly/                api/v1.py (no beta header)   api/v2.py (beta-2026-12-01)
   • Existing Fly Machines       • 1 Project = 1 Host Sprite  • Dual-VM Cluster Isolation
   • Never migrated or deleted   • Baked ~35 MB stdin bundle  • Unified OCI image (0s desktop)
                                 • Lazy 1x Desktop install    • Per-Agent ServiceGrant mesh
                                   (TigerVNC+XFCE+Chrome deb) • Native /keep-awake & /stop
                                 • Local /workspace/repo      • Flip 1 env var to activate
```

- **Three-Generation Coexistence (Zero DB Migration)**: Existing Fly rows stay on `fly`; Sprites 1.0 rows record `binding.api_version = "v1"` (`artifact = "sha256:..."`) and remain on single-host `v1`; once `CLOUD_AGENT_SPRITES_API_MODE=v2` is enabled, newly created Projects automatically provision Sprites 2.0 dual-VM clusters without disturbing `fly` or `v1` Projects.
- **Single-Host Topology on `v1`**: Because Sprites 1.0 lacks cross-Sprite private TCP endpoints (`internal_url`), `uses_sprites_v1_single_host()` routes Live Files, Agent Chat (`WorkbenchAdmission.admit`), BYO CLIs (`open_personal_agent` / `personal_agent_control` / `PersonalAgentExecBridge`), and Cloud Computer Screen (`WorkspaceScreen`) onto the Project's single persistent Host Sprite (`profile="desktop"`, local `/workspace/repo`, persistent `/home/node`).
- **Fast Base + Lazy On-Demand Desktop (`v1`)**: `_environment-release.yml` bakes `/opt/runtime/worker.tar.gz` (`node`, `/opt/puppyone-agent`, `puppyone-stream`, `cua-driver`, `git-gate.sh`) + `.sha256` directly into the backend image. Project boot finishes in ~15–25s; on first Screen open, `ensure_desktop_installed()` executes `screen/install-runtime-v1.sh` (non-snap Google Chrome Stable `.deb` + TigerVNC + XFCE4 + assets), persists `/opt/puppyone-agent/.desktop-installed` on the 100 GB disk, and returns in 0s on every subsequent wake.
