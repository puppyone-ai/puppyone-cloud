## P0 · 摸底（不改产品代码）
- [x] P0.1 在真实 Sprites 1 电脑（精确线上镜像包 `4c320936`）上核对未开 Screen 时的四项路径（`libexec/cua-driver` 存在；`bin/cua-driver`、`SKILL.md`、`.desktop-installed` 均不存在）及 `is_desktop_installed=False` 导致内置 Agent 提示词被静默删掉的现状
- [x] P0.2 确认云端 Claude Code / Codex 主路径为 `exec_bridge.py` -> `execd` `proc.spawn`（兼容回退 `agent-compute/runs.mjs`），并实测证实两条路径在 `sudo -n --` 下均丢失 `PUPPYONE_SANDBOX_FEATURES`，导致 `DISPLAY` / `PUPPYONE_DESKTOP` 为空
- [x] P0.3 实测桌面安装端到端耗时：`install-runtime-v1.sh` `263.90s`，拉起 `cua-driver.sock` `2.10s`，总计 `269.58s`（磁盘增量 `+964 MB`），并验证 UID 1000 `cua-driver` 真实截图成功
- [x] P0.4 实测 CLI 工具超时：Claude Code `2.1.337` 默认 `120s`/上限 `600s`；Codex `0.174.0` `exec_command` `yield_time_ms=10s`（轮询不杀进程）、非交互 `shell` `10s`；Pi `0.85.1` 无默认超时；据此确认 `ensure-client.mjs --wait 100`
- [x] P0.5 实测冷休眠/重置后三项：`/run` 清空、`puppyone-files`（`sprites-init.mjs`）自动重启、`/opt` 与 `/var/log` 保留，醒来后 `cua-driver.sock` `0.85s` 恢复
- [x] P0.6 将 P0 结论（附实测数字）写入 `design.md`，核实无推翻架构的发现

## P1 · 层、计划、回执、按需安装、状态（仅对新建 Sprites 1 电脑生效）
### 电脑里（`backend/agent-worker/`）
- [x] P1.1 新建 `layers/`：`run.mjs`、`helper.mjs`、`ensure-client.mjs`、`state.mjs`、`lock.mjs`、`versions.lock.json` 与三层 `system-base`、`computer-use`、`desktop`
- [x] P1.2 `system-base/install.sh` 承接原 `bootstrap.py` 的 apt 工具清单与 `fd` 符号链接（UID 1000 保留在 `bootstrap.py`）
- [x] P1.3 `desktop/install.sh` 复用 `screen/install-runtime-v1.sh`，`desktop/check.sh` 复用 `screen/verify.mjs --installed`（不复制 apt 清单）
- [x] P1.4 `computer-use/install.sh` 安装 `cua-driver`、`puppyone-desktop`、双路径 `SKILL.md` 及 `/home/node/.cua-driver/config.json`（保留 `screen/install.sh` 原逻辑）
- [x] P1.5 `sprites-init.mjs` 在 v1 且 `layers/run.mjs` 存在时拉起 `helper.mjs`
- [x] P1.6 `screen/assets/bin/cua-driver`、`puppyone-desktop` 增加前置 ensure；`SKILL.md` 补充等待/未开通说明
- [x] P1.7 `screen/supervisor.mjs` 增加四段状态说明常量；`loop.mjs`、`workbench-controller.mjs`、`agent-compute/runs.mjs`、`execd/daemon.mjs` 接入四状态与 `state.mjs`
- [x] P1.8 `Dockerfile` 与 `PersonalAgentE2E.Dockerfile` 增加 `COPY layers/ /opt/puppyone-agent/layers/` 并更新 `write-runtime-manifest.mjs` 覆盖 `layers/`
- [x] P1.9 新增 worker 单元测试（`layers/run.test.mjs`、`layers/helper.test.mjs`、`layers/state.test.mjs`、`screen/tests/cua-wrapper.test.mjs`）并加入 `.github/workflows/agent-runtime-contracts.yml` 与 `.github/workflows/_environment-release.yml`

### 后端（`backend/src/`）
- [x] P1.10 新建 `src/platform/sandbox/provisioning/`（`layers.py`、`reconcile.py`、`status.py`），严格不 import Workspace/Access/Agent/权限代码
- [x] P1.11 修复 `backend/.dockerignore`（纳入 `agent-worker/layers/*/layer.json`、`agent-worker/layers/versions.lock.json` 及 `agent-worker/agent-compute/catalog.json`），补齐单测校验并在 `_environment-release.yml` 后端镜像冒烟步骤加入真实镜像校验（本机 Docker Desktop 守护进程未响应，待 CI 或重启 Docker 后执行真机 `docker build` 实测）
- [x] P1.12 更新 `providers/sprites/bootstrap.py`（移除 apt 工具段、写入 `agent-runtime.json` 回执、仅使用 Python 标准库）与 `policy.py`（支持按层域名集合放行）
- [x] P1.13 更新 `providers/sprites/provider.py`：新增 `run_layers`、`install_network`；`_allocate_v1` 写计划、装 `create` 层并标 `resource.provisioning="layers"` 和 `resource.layers`；`_start_v1` 对账并补装 `create` 层；`is_desktop_installed` / `ensure_desktop_installed` 按 `resource.provisioning` 分流
- [x] P1.14 接入时刻 2（`workspace/opening.py` 与 `workspace/lifecycle.py` 首次 ready 后计算权限、重写计划并 `schedule_background(desktop)`）
- [x] P1.15 接入 `workspace/screen/session.py`：有 `layers` 标记的电脑走 `reconcile.ensure(desktop)`，与后台安装共用同一张去重任务表
- [x] P1.16 接入 `agent/runtime/control/runner.py`：有 `layers` 标记时写计划、读回执、传 `computer_use` 与兼容 `desktop_enabled`，允许且未装时排后台
- [x] P1.17 补齐后端单元测试（`test_provisioning_layers.py`、`test_provisioning_reconcile.py`、`test_provisioning_status.py` 及更新 `test_sprites_v1_router.py`、`test_sprites_bundle.py`）与更新 `backend/agent-worker/SPRITES.md`

### 审阅后修复（2026-12-08）
- [x] P1.19 `sprites-init.mjs`：懒加载并兜住 `helper.mjs` 的启动错误，小助手失败不再拖住文件服务的就绪标记
- [x] P1.20 `run.mjs`：安装期间用 Tasks API 保活（`puppyone-layers-install`），锁和回执记录 `install.sh` 自己的 pid 与 boot id，执行器被杀时不放锁、冷启动后不把旧 pid 当成活的
- [x] P1.21 `system-base`、`install-runtime-v1.sh`：先收尾被打断的安装（`dpkg --configure -a`；真机上强行打断后会留下“必须重装”的包，`dpkg --configure -a` 修不了，所以再重装这类包，最后 `apt-get -f install`）
- [x] P1.22 缺网络不再说成"还在准备"（`ensure-client` 退出码 1）；"找不到包"不再算缺网络
- [x] P1.23 `run.mjs plan --write --status` + `reconcile.sync`：每次 Agent 运行只做一次远程执行；删掉 Python 里没用到的提示文字副本
- [x] P1.24 真机发现：建机时装进 `/home/node` 的使用说明会被持久家目录的绑定挂载盖住。`sprites-init.mjs` 第一次挂载前把这些文件复制进持久目录（只做一次，不覆盖）
- [x] P1.25 `tests/agent/workbench_acceptance/accept_sprites1_layers.py`：临时 Sprite 上的端到端验收，产出 `sprites1-layers-receipt.json`（2026-12-08 通过：建机、待装 75、保活、打断后接着装完、真实截图、模拟冷启动后 3.2 秒拉起、免费 org 77、测试电脑已删）

### 托管验收（需用户批准部署 staging 后执行）
- [ ] P1.18 部署 staging 后按 `handoff.md §7` 跑托管验收并产出 receipt JSON 至 `backend/tests/agent/workbench_acceptance/`

## P2 · 已建 v1 电脑的升级（部署前需用户单独批准）
- [ ] P2.1 按架构 §11 实现版本化 `/opt/puppyone/releases/<sha>/` 符号链接空闲切换、失败回退与升级后对账（保持 `.sprites-artifact` 和 `resource.image_id` 不变）
- [ ] P2.2 补齐升级/回退/空闲保护/唤醒校验单元测试

## P3 · Fly、Docker、Sprites 2 镜像复用（用户明确要求再做）
- [ ] P3.1 按架构 §12 在 Dockerfile 构建期复用同一批层
