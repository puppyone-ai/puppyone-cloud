<!-- OPENSPEC:START -->
# OpenSpec Instructions

These instructions are for AI assistants working in this project.

Always open `@/openspec/AGENTS.md` when the request:
- Mentions planning or proposals (words like proposal, spec, change, plan)
- Introduces new capabilities, breaking changes, architecture shifts, or big performance/security work
- Sounds ambiguous and you need the authoritative spec before coding

Use `@/openspec/AGENTS.md` to learn:
- How to create and apply change proposals
- Spec format and conventions
- Project structure and guidelines

Keep this managed block so 'openspec update' can refresh the instructions.

<!-- OPENSPEC:END -->

# ContextBase Backend — AI Assistant Guide

## Documentation Authority

- Current Cloud architecture, operations, and release documentation lives in `puppy-docs` (`puppyone-ai/puppy-docs`, under `puppyone/architecture-new/cloud/`).
- This repository has **no `docs/` directory**. Do not create `docs/` or add architecture/runbook documents here; write them in `puppy-docs`.

## Current Version Engine contract (2026-10-07)

The current implementation is documented in `puppy-docs:puppyone/architecture-new/cloud/version-engine/README.md`. PostgreSQL native
refs and S3 immutable Git objects are the only runtime version authority.
`ProductOperationAdapter.for_grant(...)` / `.for_user(...)` opens pinned native
reads and publishes through `NativeOperationWriter` and `RefTransactionService`.
There is no project-root publisher, server-repository facade, startup root repair,
old storage namespace fallback, or scoped transport materialization. Do not
reintroduce the removed pre-Git protocol, removed external version package, or
old source/module naming. Native Git clients enter through `/git/...`.

Old Scope credentials fail closed; new Scope views are a separate future feature.
Data preservation is an operator migration/archive concern, not runtime protocol
compatibility. Historical SQL and immutable migration artifacts retain their
original source identifiers for reproducible upgrades. The final SQL Contract
runs only after both migration artifacts have verified receipts and old writers
have stopped. Do not mutate a hosted environment during local acceptance.

## 项目概述

ContextBase 后端是一个基于 **FastAPI** 的 Python 服务，为 LLM Agent 提供结构化上下文管理、MCP 协议集成和智能数据处理管道。

- **语言**: Python 3.12+
- **框架**: FastAPI + Uvicorn (ASGI)
- **包管理**: uv (`pyproject.toml`)
- **数据库**: Supabase (PostgreSQL)
- **存储**: AWS S3 / LocalStack
- **LLM 网关**: LiteLLM

## 架构（Git-Native Version Engine）

**Git objects/trees/commits are the version facts. PostgreSQL is the control
plane for repository refs, checked transactions, audit, admission, billing and
derived projection jobs.**

- 没有 `content_nodes` 表；内容由 Version Engine Git tree/object storage 提供
- Web/API/`puppyone fs` 写入全部通过 `ProductOperationAdapter`
- Stock Git 客户端通过 `/git/...` smart-HTTP 进入 Git transport adapter
- 所有写入最终收敛到 `RefTransactionService`
- 权限、生命周期、容量、计费和 CAS 在服务端发布事务中复验；新的 Scope 视图另行实现
- 旧线协议和外部版本包不再是运行时依赖

### 授权架构（Organization → Project → Runtime）

- Human Project action 必须经过 `src/platform/authorization/` 的 canonical
  `AuthorizationService`，以具名 `ProjectAction` 求值；业务模块不得直接读取
  `project_members`、解释 raw role 或复活 `verify_project_access`。
- `project_members` 是唯一显式 Human Project role 事实。Organization membership
  只建立 tenant context；`visibility='org'` 仅给 Viewer baseline。
- Agent visibility、publish ownership、upload ownership 等 child rule 只能继续
  收紧 `ProjectGrant`，不能放大权限。
- Git/CLI/Agent/MCP/Sandbox credential 只能形成绑定到显式
  Project-root 或 Scope target 的 `RuntimeGrant`，不得替代 Human ProjectGrant 或进入成员、分享、设置、Billing
  与 credential management control plane。
- canonical PuppyOne remote 是本地到 Cloud 的唯一 locator。Desktop 在本地解析
  Project-root/Scope target；Backend 只接收结构化 target，并用当前 JWT 的
  ProjectGrant 再授权。Cloud 不登记 checkout 或 workspace instance，也不保存本地路径
  和文件内容；Git URL、Scope key 与本地路径都不是 authority。例外：用户明确共享的电脑
  与文件夹（`src/platform/hosts`），只登记设备 ID、公钥、显示名、在线状态，以及文件夹
  ID、显示名和权限，供该用户的其他电脑找到并访问。
  - **个人电脑的 Host**：只接受真人登录会话；Agent、Sandbox、MCP、CLI 等运行时凭证不得访问用户个人电脑。个人电脑上的文件操作不逐次记录，只保留不含文件信息的连接记录（30 天）；托管工作区按其自身规则记录。
  - **云电脑的 Host（ADR-025 / ADR-026）**：云电脑内置的 headless PuppyOne Host 允许走以下受限接口：（1）一次性登记码路由 `POST /api/v1/hosts/devices/enroll` 完成首启登记；（2）设备密钥签名并携带 `X-PuppyOne-Device-Owner` 的受限路由 `chat-records`、`model-token`、`publish`（分别用于云端对话记录持久化、15 分钟短效托管模型令牌、以及经用户审批后的工作区 Git 发布）；（3）云端控制面定时任务与聊天应用（Slack/Telegram/企微）经内部 `device_gateway` 隧道直连云电脑 Host Channel 1 执行一轮内置 Agent。上述能力均绑定到该云电脑设备与项目归属，绝不开放到用户的个人电脑。
  新增 Project-scoped route 必须登记在 `src/platform/authorization/manifest.py`。

## 依赖方向

依赖只能从上往下。`uv run lint-imports` 负责检查，CI 通过
`tests/architecture/test_import_layers.py` 执行：

1. 入口与组装：`src.main`、`src.composition`（唯一可以认识所有模块的地方）
2. 业务层：`platform`、`content`、`tool`、`context_publish`、`file_operations`、`ingest`、`internal`
3. 核心层：`version_engine`
4. 基础层：`infra`、`provider`
5. 通用层：`config`、`exceptions`、`utils`、`schemas`、`common_schemas`、`exception_handler`
6. 纯类型：`shared_types`（授权工牌、仓库目标等，不 import 任何 `src` 代码）

`version_engine`、`infra`、`provider`、`shared_types` 不能 import FastAPI 或 Starlette。

业务层内部也按 `pyproject.toml` 里的 “Business modules point downward” 分层，从上到下依次是：跨模块用例、Agent、访问入口、
数据进出、内容能力、项目核心、计费、身份与组织。它的 `ignore_imports` 是待清理的存量：修一处删一条，不要新增。`src/platform`
下每个模块都必须属于其中一层。

把多个模块拼成一个页面或一个用例时，放进顶层模块（如 `platform/dashboard`、`platform/onboarding`），不要放回被它拼接的模块里。

`project` 不能依赖 `access`、`agent`，`auth` 不能依赖 `project`，间接依赖也不行。

其他规则不允许用 `ignore_imports` 豁免任何 import。下层确实需要上层能力时，在下层定义端口，由上层实现并在启动时安装，
例如 `src/infra/write_admission.py`、`src/platform/project/entry_points.py`。新增会写存储的进程必须在启动时调用
`install_storage_write_admission()`。

## 项目结构

```
backend/
├── src/
│   ├── main.py                # 应用入口 & 生命周期
│   ├── config.py              # 全局配置 (Pydantic Settings)
│   │
│   ├── composition/           # 组装层：唯一可以认识所有模块的地方
│   ├── shared_types/          # 纯类型，不 import 任何 src 代码
│   │
│   ├── version_engine/        # Git-native 版本引擎 (核心读写通道)
│   │   ├── write_engine/      # 原生 operation、ref transaction、Git 格式
│   │   ├── read/              # 固定 ref 快照的 tree/history reader
│   │   ├── infrastructure/    # PostgreSQL authority / admission
│   │   ├── storage/           # canonical S3 对象、容量与 GC fencing
│   │   └── derived/           # 原生索引队列与 GC
│   │
│   ├── file_operations/       # Hosted file commands, Product operations and file rules
│   │
│   ├── content/
│   │   └── table/             # 结构化数据表 (JSON Pointer)
│   ├── tool/                  # 工具注册 & 搜索索引
│   │
│   ├── provider/              # 共用外部来源能力：适配器、OAuth、数据库 query
│   │
│   ├── platform/              # 平台服务
│   │   ├── upload/            # 上传业务、旧 ingest 上传 URL 的实现
│   │   ├── imports/           # 一次性导入，含数据库保存
│   │   ├── synchronize/       # 持续绑定/SyncRun；github/ 在这里
│   │   ├── dashboard/         # Project Dashboard：只读聚合多个模块
│   │   ├── onboarding/        # 首次登录：账号、权益、示例 Project，/auth/initialize 在这里
│   │   ├── agent/             # 平台运行的 Agent：配置、对话、运行、MCP 工具绑定
│   │   ├── access/            # AccessSurface、共用凭证、filesystem；Web/CLI/Git/MCP/SSH adapters
│   │   ├── repository_target/ # Project-root/Scope 类型与路径范围管理
│   │   ├── auth/              # JWT 认证
│   │   ├── organization/      # 组织管理
│   │   ├── project/           # 项目管理
│   │   ├── profile/           # 用户资料
│   │   └── workspace/         # 工作空间
│   │
│   ├── infra/                 # 基础设施
│   │   ├── supabase/          # Supabase 客户端
│   │   ├── s3/                # S3 存储
│   │   ├── llm/               # LLM 服务
│   │   ├── search/            # 自建文本索引（由提交构建）
│   │   └── scheduler/         # 定时任务
│   │
│   └── utils/                 # 工具模块
├── tests/                     # 测试
└── sql/                       # 数据库 DDL & 迁移
```

## 核心模块

### MCP 四层职责与唯一数据路径

```text
MCP client
    │ streamable HTTP / session / notifications
    ▼
mcp_service/                         transport only
    │ /internal/mcp-runtime/tools|call
    ▼
src/platform/access/adapters/mcp_endpoint/runtime.py          tool registry + dispatch
    │ one hash credential lookup + one scope/policy resolution
    ▼
access_surface_credentials ── access_surfaces ── Project + optional repository_scopes
    │                                 │
    │ custom bindings                 │ filesystem operations
    ▼                                 ▼
access_tools                   platform/access/filesystem
                                      │
                                      ▼
                              Version Engine Git data
```

- **传输层**：`mcp_service` 只处理协议、session、通知和 RPC 适配，不解析
  agent/endpoint 配置，不缓存凭证，不读取产品数据。
- **能力层**：`src/platform/access/adapters/mcp_endpoint/runtime.py` 是唯一工具注册和调用入口；既有 CLI/MCP
  文件工具由 `platform/access/filesystem` 提供。MCP resolver 对 native Scope 继续返回 501。MCP 只暴露文件工具；
  Search Tool 已随 Turbopuffer 向量搜索一起下线，不再暴露给 MCP 或 Agent。
- **配置层**：agent 与 MCP endpoint 都是 `access_surfaces`；API key 只在
  `access_surface_credentials` 以 hash 保存和认证；自定义工具绑定只在
  `access_tools`。
- **管理层**：远程 MCP 的独立基础设施职责仅为 `infra/mcp_health.py` 的传输
  健康探测。legacy `mcps`、`mcp_bindings` 及其 repository 不属于运行时。

缓存失效 webhook 只负责通知已连接 session 重新拉取工具；传输层没有产品
配置或表数据缓存，因此不存在第二套鉴权缓存。

### ProductOperationAdapter（产品写入入口）

```python
class ProductOperationAdapter:
    def __init__(self, repo_manager: VersionRepoManager): ...
    def for_grant(self, grant, *, operation_key=None): ...
    def for_user(self, project_id, user_id, *, operation_key=None): ...

    async def write_file(project_id, path, content, who="", **kwargs) -> WriteResult
    async def delete(project_id, paths, who="", **kwargs) -> WriteResult
    async def mkdir(project_id, path, who="", **kwargs) -> WriteResult
    async def move(project_id, source, destination, who="", **kwargs) -> WriteResult
    async def bulk_write(project_id, files, who="", **kwargs) -> WriteResult
    def read_file(project_id, path, **kwargs) -> bytes
```

调用读写前必须绑定 grant；后台任务还应绑定持久化的 operation key。
当前适配器处理完整项目仓库，不能用旧 `scope` 参数模拟子目录权限。

### NativeTreeReader（读取入口）

```python
ops = container.product_operations().for_grant(grant)
with ops.open_read(project_id, grant) as reader:
    revision = reader.get_read_revision(project_id)
    entries = reader.list_dir(project_id, "")
```

读取在一个获准的原生 ref 快照和 GC pin 内完成。修改读取到的数据时，把
同一个 revision 交给写入端做 CAS；后台生产者同时提供稳定的 operation key。
FastAPI / worker 的构造入口位于 `src/version_engine/bootstrap/`。
最终发布由 `NativeOperationWriter` / `RefTransactionService` 调用 checked SQL，
在同一事务中更新 refs、reflog、审计和派生索引事件。

## API 路由

| 路由前缀 | 模块 | 说明 |
|----------|------|------|
| `/api/v1/content/{project_id}` | platform/access/adapters/api/router | Content API (ls/cat/stat/tree/write/mkdir/mv/rm/history/diff) |
| `/api/v1/ap-fs` | platform/access/adapters/cli/router | Puppyone CLI scoped filesystem API |
| `/git/{project_id}.git`, `/git/{project_id}/scopes/{scope_id}.git` | platform/access/adapters/git/router | Canonical Git smart-HTTP; stable locator plus separate HTTP credential |
| `/git/ap/{access_key}.git` | platform/access/adapters/git/router | Instrumented legacy compatibility only; no new URL construction |
| `/api/v1/tables` | content/table | 数据表 JSON Pointer 操作 |
| `/api/v1/projects` | platform/project | 项目管理 |
| `/api/v1/projects/{project_id}/git-view` | platform/access/adapters/git/project_view | 人工查看 Git 视图健康状态、重建缓存 |
| `/api/v1/organizations` | platform/organization | 组织管理 |
| `/api/v1/tools` | tool | 工具注册 |
| `/api/v1/agents` | platform/agent | Agent SSE 聊天 |
| `/api/v1/agent-config` | platform/agent/config | Agent CRUD |
| `/api/v1/mcp` | platform/agent/mcp | MCP v3 工具绑定 |
| `/api/v1/synchronize` | platform/synchronize/public_router | SynchronizeBinding / SynchronizeRun canonical API |
| `/api/v1/integrations` | 已退役资源 URL | 最终源码不挂载；客户端不得 fallback，不能将源码退役冒充目标环境发布 |
| `/api/v1/access/surfaces` | platform/access/public_router | AccessSurface canonical API；kind / Repository Contract v2 |
| `/api/v1/access` | 已退役资源 URL | 最终源码只挂载 `/access/surfaces`；Repository Contract v2 仍必需 |
| `/api/v1/ingest` | ingest | 文件/URL 导入 |
| `/api/v1/imports/database/sources` | platform/imports/database/public_router | ImportDatabaseSource；单次保存、不创建持续绑定 |
| `/api/v1/projects/{project_id}/synchronize/github` | platform/synchronize/github/public_router | GitHub 专属 binding/pull/push/logs；独立于 generic binding ID |
| `/api/v1/synchronize/github/webhook` | platform/synchronize/github/public_router | 原始 body HMAC 与去重；canonical binding 引用 |
| `/api/v1/projects/{project_id}/dashboard/resources` | platform/dashboard/router | resource_kind/resource_id 聚合；分域 usage，不按裸 ID 合并 |
| `/api/v1/activity/items` | platform/activity/public_router | 只读 typed activity；synchronize_run，原历史文字不改写 |
| `/api/v1/oauth` | oauth | OAuth 授权 |
| `/internal` | internal | 内部 API |

## 最终入口存储与发布边界

- `synchronize_bindings` / `synchronize_runs.synchronize_binding_id` 是持续绑定/执行事实；GitHub 使用独立的 `synchronize_github_bindings` / `synchronize_github_logs`。
- Database Import 只读写 `import_database_sources`，不按 provider 从绑定表猜测或过滤来源。迁移需逐行明确分类、密文/历史保留与租户校验。
- 普通兼容 SQL 在合并后由 GitHub Actions 使用 Supabase 凭据自动迁移并校验，不依赖 Redis、Railway 或应用发布配置。数据库成功与应用部署验收分开报告。历史数据任务不能成为无依赖的普通 SQL 的前置条件；SQL 若依赖数据转换必须显式声明。涉及数据转换/Contract 的存量升级仍由同一个发布程序依次执行 Expand、停写/数据转换、验证、Contract 和最终应用部署。Qubits 在本地完成相关升级与应用测试，自动 CI 只检查数据库发布规则及密钥；生产合入前仍由 CI 演练完整升级。目标环境在合入后执行，无需先迁正式库再合代码。历史 migration/artifact/checksum 不改，缺分类/receipt/退出证明时运行时拒绝继续。
- 已复核的历史绑定只读且不可执行；后台状态更新不能覆盖用户并发暂停。恢复同样必须通过最终 ACL/RLS verifier 后才重启消费者。
- 本地真实环境、源码/安装产物和目标环境发布证据分开记录；没有远程授权不得查询、DDL、push 或部署。

## 常用命令

```bash
uv sync                 # 安装依赖
uv run uvicorn src.main:app --host 0.0.0.0 --port 9090 --reload --log-level info --no-access-log
uv run pytest           # 运行测试
uv run pytest tests/version_engine -q  # 只跑 Version Engine 测试
```

## 部署 (Railway / Nixpacks)

后端用 **Railway + Nixpacks** 构建，配置文件全部在 `backend/`：

- `backend/railway.toml` — `[build]` / `[deploy]`，定义 builder 与 startCommand
- `backend/nixpacks.toml` — `[phases.setup]` / `[phases.install]`，覆盖 Nixpacks 默认 Python 流水线，自己建 venv → pin uv → `uv export` → `pip install -r requirements.lock.txt`

### Railway 控制台必须设置的项

每个共享本仓库的 service（`api` / `upload_worker` / `import_worker` / `synchronize_worker` / `mcp_server`）都必须把
`Settings -> Service -> Source -> Root Directory` 设成 `backend`（写 `/backend` 也等价）。

否则：

- Railway 把整个 monorepo 根当成构建上下文，根本看不到 `backend/railway.toml` 和 `backend/nixpacks.toml`
- Nixpacks 会用默认 Python 流水线

### 即使 Root Directory 设对了，`[phases.*]` 也不能写在 railway.toml 里

`railway.toml` 的 schema 只认 `[build]` / `[deploy]` / `[environments.*]`。`[phases.setup]`
和 `[phases.build]` 这种 Nixpacks 自定义阶段写在 railway.toml 里会被**静默忽略**。

所有 Nixpacks 自定义阶段必须放到独立的 `backend/nixpacks.toml`。

### 必须覆盖的是 `[phases.install]`，不只是 `[phases.build]`

Nixpacks 默认 Python+uv provider 把建 venv + 装依赖塞在 **install** 阶段，
渲染出来大概是：

```
python -m venv --copies /opt/venv \
  && . /opt/venv/bin/activate \
  && pip install uv==$NIXPACKS_UV_VERSION \
  && uv sync --no-dev --frozen
```

当 provider 没注入 `NIXPACKS_UV_VERSION` 时（最近 uv 升级后会偶发），渲染结果变成
`pip install uv==`，整个 build 直接挂：

```
ERROR: Invalid requirement: 'uv==': Expected end or semicolon
```

`[phases.build]` 在 install 之后才跑，光覆盖 build 没用 —— **必须覆盖 `[phases.install]`**，
我们的 `nixpacks.toml` 就是这么写的（自己建 venv，pip 装一个 pinned 的 uv，再 uv export →
pip install requirements）。

### uv 版本要硬编码，不要用 `${UV_VERSION}` 这种变量展开

中间踩过一次：在 `[variables]` 里定义 `UV_VERSION = "0.5.11"`，cmd 里写
`pip install --upgrade pip 'uv==${UV_VERSION}'`。看起来很优雅，实际整套 build 直接挂：

- TOML 字符串里的单引号会**原样**进入 Dockerfile 的 `RUN` 行
- bash 在单引号里**不会**展开 `${UV_VERSION}`
- pip 拿到字面字符串 `uv==${UV_VERSION}`，再次报 `Invalid requirement: 'uv==${UV_VERSION}'`

跟原来的 `pip install uv==` 是同类失败。结论：直接在 cmd 里硬编码 `uv==0.5.11`，
不要叠加 TOML + bash 两层 escape 规则。要升级 uv 就改 `nixpacks.toml` 里那一行字面量。

### 不要在仓库根目录放 Python 项目文件

`pyproject.toml` / `uv.lock` / `.python-version` **只能放在 `backend/`**。

哪怕只是放一个空的 `uv.lock` 或者只写 `[tool.black]` 的 `pyproject.toml` 在根目录，
Nixpacks 也会触发 Python 检测并尝试默认安装流程，把上面的 build 弄挂。

### 多 service 用同一份代码

`startCommand` 通过 `SERVICE_ROLE` 环境变量切换：

| `SERVICE_ROLE` | 进程 |
|----------------|------|
| 未设置 / `api` | `uvicorn src.main:app` (FastAPI) |
| `upload_worker` | `arq src.platform.upload.worker.WorkerSettings` |
| `import_worker` | `arq src.platform.imports.worker.WorkerSettings` |
| `synchronize_worker` | `arq src.platform.synchronize.worker.WorkerSettings` |
| `mcp_server` | `uvicorn mcp_service.server:app` |

不需要复制代码。角色/dispatch 切换前必须停止旧 producer 并排空旧队列，包括延迟、重试和在途任务；不能只改 Variables 后滚动升级。Upload 的 `ETL_*` queue/runtime 配置由 `platform/upload/config.py` 拥有，保留已部署的变量和 `etl` 队列；Import/Synchronize 分别拥有自己的 queue/timeout。`infra/queue_config.py` 只共享 Redis 连接，`infra/file_processing` 不持有入口任务状态。

## 开发约定

- **分层架构**: Router → Service → ProductOperationAdapter/NativeTreeReader
- **依赖注入**: FastAPI Depends
- **同步核心、异步边缘**: repository / Version Engine / 存储 / `S3Service` 只写普通 `def`；路由和依赖默认 `def`，只有 WebSocket、SSE、只有 async 版本的客户端才用 `async def`；async 代码调用阻塞操作只走 `run_blocking` / `run_owned`（`src/infra/execution/runner.py`）；只有进程入口可以创建事件循环。详见 `puppy-docs:puppyone/architecture-new/cloud/concurrency.md`
- **路径标识**: 文件以 path（如 "docs/readme.md"）标识，不使用 UUID
- **命名**: 文件 snake_case.py，类 PascalCase，函数/变量 snake_case
- **路由前缀**: 业务 API 在 /api/v1，内部 API 在 /internal
