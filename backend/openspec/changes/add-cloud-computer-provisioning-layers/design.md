# Design: Cloud Computer Layered Provisioning Orchestration

## Context
Baseline: `origin/qubits` (`4c320936`, 2026-12-08).
Reference specifications: `~/project/artifact/cloud-provisioning/architecture.md` and `handoff.md`.

Fly Sprites 1.0 runs single-host persistent Ubuntu 26.04 microVMs (`pw-<exec_id>`, `profile="desktop"`). Unlike Sprites 2 / Fly / Docker custom OCI images, Sprites 1 boots from Ubuntu and installs PuppyOne's worker bundle (~87 MB) and system packages over root `exec`. Previously, desktop tools, `cua-driver` CLI entrypoints, and `SKILL.md` were coupled to opening Screen, causing Agents to believe computer use did not exist on fresh projects.

## Goals / Non-Goals
- **Goals (P1)**:
  - Separate declarative layer metadata/scripts (`agent-worker/layers/`) from orchestration logic (`src/platform/sandbox/provisioning/`).
  - Reuse `src/platform/sandbox/catalog.py` (`PROFILES` / `FEATURES`) as the single source of desired capabilities.
  - Ensure `system-base` and `computer-use` at creation; schedule `desktop` in the background after first ready for entitled orgs; support on-demand local ensure via `helper.mjs` constrained by backend-written `/opt/puppyone/layers/plan.json`.
  - Always report one of four truthful computer-use states (`ready`, `preparing`, `failed`, `not_enabled`) to built-in Pi Agents and BYO CLIs (`execd`, `runs.mjs`).
  - Isolate P1 strictly behind `resource.provisioning == "layers"` so pre-existing v1 Sprites, Fly, local Docker, and Sprites 2 keep identical behavior.
- **Non-Goals (P1)**:
  - Modifying database schema, `resource_identity()`, `binding`, `resource.image_id`, or `.sprites-artifact`.
  - Deploying P2 (in-place upgrade of existing v1 Sprites) or implementing P3 (Dockerfile layer reuse for Fly/Docker/Sprites 2) without explicit user approval.

## P0 结论（实测基线数据，2026-12-08）

Probe executed against a disposable Sprites 1.0 VM (`pw-78ffade2b7e84d22a02a99fd9fa0d707`, Ubuntu 26.04.1 LTS Resolute Raccoon, deleted and confirmed absent afterward) using the exact live staging bundle extracted from `ghcr.io/puppyone-ai/puppyone-cloud-backend@sha256:314343a22674271f59c09314b8521b960213f41c7908d1bcff2a4dd730e980fa` (`sha256:a4b6bc4e0c4c36107ebde86f7107e1d2739954cd9b50ac3fffbcad9cc52d2ad5`, 87 MB).

### 1. 新建 Sprites 1 电脑（未开 Screen）现状核对
- 建机总耗时（本地上行推 87 MB 包）：`71.24s`（线上 Railway 同区域约 15–25s）。
- 四项路径核对（与架构 §1 100% 吻合）：
  - `/usr/local/libexec/cua-driver`：**存在**（`38,292,736` bytes）
  - `/usr/local/bin/cua-driver`：**不存在**
  - `/usr/local/bin/puppyone-desktop`：**不存在**
  - `/home/node/.claude/skills/computer-use/SKILL.md`：**不存在**
  - `/home/node/.agents/skills/computer-use/SKILL.md`：**不存在**
  - `/opt/puppyone-agent/.desktop-installed`：**不存在**
- `provider.is_desktop_installed(host)` 返回 `False` -> `runner.py:645-658` 将 `desktop_enabled` 置为 `False` -> `loop.mjs:95-96` 静默删除整段 `COMPUTER_USE_PROMPT`；此时内置 Agent 无桌面提示词且无 `cua-driver` 命令，云端 Claude Code 同样既无 `SKILL.md` 也无 `cua-driver` 命令。

### 2. 云端 Claude Code / Codex 实际执行路径与环境变量
- 实际主路径（Rust 客户端 `puppy-one-rust/src/features/cloud/agent_compute/store.rs:739-775`）：`POST .../personal-agent/exec/ticket` → `WS .../exec/stream`（`exec_bridge.py`）→ `open_stream(host, "agent_exec")` → `exec-relay.mjs` → `execd/daemon.mjs`（`proc.spawn`）。
- 兼容回退路径（`store.rs:769-774`）：`POST .../personal-agent/runs` → `workbench-lifecycle.mjs`（`agent-run`）→ `agent-compute/runs.mjs`。
- 实测进程环境：
  - `puppyone-files`（`sprites-init.mjs`）：`PUPPYONE_SANDBOX_FEATURES=desktop,screen_stream,browser`。
  - 但 `exec-relay.mjs` / `execd/daemon.mjs`（实测 PID `4284`）和 `workbench-lifecycle.mjs` / `runs.mjs` 均经 `sudo -n --` 启动，`sudoers` `env_reset` 清空了环境变量：
    - `execd` 子进程：`DISPLAY=None`, `PUPPYONE_DESKTOP=None`, `PUPPYONE_CUA_SOCKET=None`, `PUPPYONE_SANDBOX_FEATURES=None`；
    - `runs.mjs` 子进程：`DISPLAY=None`, `PUPPYONE_DESKTOP=None`, `PUPPYONE_CUA_SOCKET=None`, `PUPPYONE_SANDBOX_FEATURES=None`。
- **结论**：架构 §9 要求 `execd/daemon.mjs` 与 `agent-compute/runs.mjs` 改用 `layers/state.mjs` 读磁盘 `/opt/puppyone/layers/plan.json` + 回执来决定 `DISPLAY`、`PUPPYONE_DESKTOP` 及提示词，完全必要且精准。

### 3. 桌面安装端到端耗时、磁盘增量与截图实测
- `ensure_desktop_installed`（`screen/install-runtime-v1.sh`）：**`263.90s`（约 4 分 24 秒）**（显著高于 `SPRITES.md` 旧估算的 60–90 秒；Ubuntu 26.04.1 `apt-get` + Chrome `.deb` 安装）。
- 安装后拉起桌面（`screen/supervisor.mjs --ensure`）：
  - `vnc.sock` 就绪：`1.10s`
  - `/run/puppyone-desktop/cua-driver.sock` 就绪：`2.10s`
- **从请求开始到 `cua-driver.sock` 出现总耗时：`269.58s`（约 4.5 分钟）**。
- 磁盘占用变化：`368 MB` → `1,332 MB`（增量 **`+964 MB`**，100 GB 盘占比 2%）。
- UID 1000 实测 `cua-driver call get_desktop_state '{}' --screenshot-out-file /tmp/p0-screen.png`：`rc=0`，成功产出 `370,357 bytes` PNG（`1024x768`）。
- **对参数校准的影响（不推翻架构）**：
  - `desktop/layer.json` 的 `timeout_seconds = 420` 仍有 ~156 秒余量，足够覆盖实测 264 秒安装；
  - `status.py` 和 `state.mjs` 的默认桌面预估耗时从 `90s` 校准为 `265s`（与实测一致，避免误报 90 秒）；
  - 因冷装耗时 >100s，时刻 2（建机后立即后台安装）和 `ensure-client.mjs --wait 100` 返回退出码 `75`（提示稍后重试）更加关键。

### 4. CLI 工具命令超时实测
- **Claude Code `2.1.337`**（`@anthropic-ai/claude-code@2.1.337`，与 `catalog.json` 一致）：
  - `BASH_DEFAULT_TIMEOUT_MS` 默认 **`120,000 ms`（120 秒）**
  - `BASH_MAX_TIMEOUT_MS` 默认 **`600,000 ms`（600 秒）**
- **Codex `0.174.0`**（`@openai/codex@0.174.0`，与 `catalog.json` 一致）：
  - 交互式 `exec_command` 默认 `yield_time_ms = 10,000 ms`（10 秒后 yield 会话供 `write_stdin` 轮询，最久 300 秒，不杀进程）；
  - 非交互 `shell` 工具默认 `timeout_ms = 10,000 ms`（10 秒，超时即终止）。
- **内置 Pi Agent `0.85.1`**（`@earendil-works/pi-coding-agent@0.85.1`）：
  - `bash` 工具无默认超时（`timeout` 为可选秒数参数）。
- **结论**：`ensure-client.mjs --wait 100`（100 秒）稳妥低于 Claude Code 120 秒默认超时（留 20 秒余量避免被 CLI 强杀），且持续向 stderr 输出进度行以便 Codex `exec_command` 在 10 秒 yield 时观察进度并继续等待。

### 5. 冷休眠 / 进程重置行为实测
- `pause_resource` 返回耗时 `18.37s`（进入 `warm`）；随后通过 `checkpoint` + `restore` 触发进程重置后（在调用 `_start_v1` 之前探测）：
  - `/run` 下文件**已清空**：`/run/p0-run-sentinel`、`vnc.sock`、`cua-driver.sock` 全部不存在；
  - **`puppyone-files`（`sprites-init.mjs`）已自动重启**：PID `5` 自动处于 `running`，`/run/puppyone-workbench/files.sock` 与 `/run/puppyone-sprites-ready` 均已就绪；
  - `/opt` 与 `/var/log` **均保留**：`/opt/puppyone/p0-opt-sentinel`、`/var/log/puppyone/p0-log-sentinel`、`/opt/puppyone-agent/.desktop-installed` 均存在；
  - 唤醒后桌面拉起耗时：`_start_v1` `3.17s`，`vnc.sock` `0.35s`，`cua-driver.sock` **`0.85s`**（远低于 20 秒验收线）。
- **结论**：将 `helper.mjs` 挂在 `sprites-init.mjs` 下启动可在冷休眠醒来后自动重建 `/run/puppyone-layers/helper.sock`。

### 6. P0 顺带发现的三个实现细节（均在 P1 覆盖）
1. **时刻 2 触发点**：Sprites 1 单机项目为 `is_default=True`，`lifecycle.py:758` 会跳过 `:761`，实际首次从 `allocating` 变为 `running` 发生在 API 进程的 `workspace/opening.py:prepare()`（`finish_open`），正好与 `screen/session.py` 共享同一进程内任务表。因此时刻 2 同时接入 `opening.py:prepare()`（`is_default=True` 新建就绪）和 `lifecycle.py`（非 `is_default` 新建就绪）。
2. **`workbench-controller.mjs` 防空转**：`runner.py` 在 `preparing` 状态也传 `desktop_enabled=True` 兼容旧 worker，因此新版 `workbench-controller.mjs` 在 `value.computer_use` 存在时仅当 `value.computer_use.state === 'ready'` 才预启动 `ensureScreenRunning()`，避免在 `desktop` 安装完成前拉起空转的 `supervisor.mjs`。
3. **`backend/.dockerignore` 线上缺陷实锤**：直接检查线上镜像 `ghcr.io/puppyone-ai/puppyone-cloud-backend@sha256:314343a2...` 证实 `/app/agent-worker` 与 `/app/agent-worker/agent-compute/catalog.json` 均缺失。P1 已一并修复 `.dockerignore`，增加单测校验，并在 `_environment-release.yml` 后端镜像冒烟步骤加入真实镜像文件与 `load_layers()`/`load_cli_catalog()` 断言。

## 审阅后的补充（2026-12-08）
- 建机时的层（`system-base`、`computer-use`）在文件服务之前安装，而 `sprites-init.mjs` 启动时会把持久家目录 `/var/lib/puppyone/home` 绑定挂载到 `/home/node`，盖住此前写进去的使用说明和 `~/.cua-driver`。真机验收发现后，改为第一次挂载前把 `/home/node` 里已有的文件复制进持久目录（`cp -a -n`，标记 `/var/lib/puppyone/.home-seeded`，只做一次）。
- Sprite 在没有 exec、控制台或连接时会暂停；桌面安装约 4.5 分钟，所以 `run.mjs` 安装期间持有 Tasks API 的保活，脚本在安装前收尾被打断的 dpkg。

## Decisions
- **Backend orchestrates, VM executes**: `sandbox/provisioning/` owns layer registry, plan generation, reconciliation, background task deduplication, and four-state computation. Inside the VM, `layers/run.mjs` (root-only) executes layers with a global lock `/run/puppyone-layers/install.lock`, and `layers/helper.mjs` serves `/run/puppyone-layers/helper.sock` (`0666`) restricted to capability `"desktop"` and bounded by `/opt/puppyone/layers/plan.json`.
- **No DB schema changes**: New v1 computers carry `resource.provisioning = "layers"` and `resource.layers = {...}` updated only during `allocate` / `resume`. Background tasks never write to `cloud_workbenches` to avoid optimistic version-fence `409` conflicts.
- **Strict module boundaries**: `sandbox/provisioning/` imports only `sandbox.catalog` and `sandbox.errors` / stdlib; callers outside `sandbox` import from `src.platform.sandbox` or `src.platform.sandbox.provisioning`. Providers never import `catalog` or entitlement modules.
- **Legacy coexistence**: Computers without `resource.provisioning == "layers"` take unmodified code paths across `provider.py`, `screen/session.py`, and `runner.py`.

## Risks / Trade-offs
- **Cold desktop install (~264s) vs Claude Code Bash timeout (120s)** -> Mitigated by Moment 2 proactive background install on first ready + `ensure-client.mjs --wait 100` exiting `75` with actionable retry guidance rather than being killed by the CLI.
- **In-memory background task table in API process** -> Process restarts drop in-flight asyncio tasks; Moments 3 (`_start_v1`), 4 (`runner.py`), and 5 (`helper.mjs` / `screen/session.py`) idempotently re-reconcile using persisted receipts and `/run/puppyone-layers/install.lock`.
- **Local helper cannot relax strict egress policy** -> Staging defaults to `open`; if restricted egress is later enabled, `helper.mjs` reports `needs_network` and backend moments reconcile with temporary `install_network`.

## Migration Plan
- **P1**: Ships behind `resource.provisioning = "layers"` on newly allocated Sprites 1.0 computers only. Rollback is a standard image revert; no DB migration or existing computer state is altered.
- **P2** (gated on separate user approval): Versioned `/opt/puppyone/releases/<sha>/` symlink switch on idle v1 Sprites preserving `.sprites-artifact` and `resource.image_id`.
- **P3** (user opt-in): Reuse `layers/` during Docker image build for Fly, local Docker, and Sprites 2.
