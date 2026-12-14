# 文件处理与上传测试

从 `backend/` 运行。规则转换和写入保护测试可以在没有外部服务凭据的环境中执行：

```sh
uv run pytest -q tests/etl/test_rule_engine.py tests/etl/test_rule_repository.py \
  tests/etl/test_project_deletion_write_fence.py
```

| 测试 | 覆盖范围 |
| --- | --- |
| `test_rule_engine.py`、`test_rule_repository.py` | [规则引擎](../../src/infra/file_processing/rules/)、输出校验、重试及存储格式 |
| `test_project_deletion_write_fence.py` | OCR 或 LLM 返回后，在写入前重新检查任务状态 |
| `test_queue_persistence.py`、`test_task_repository.py`、`test_repository_supabase.py` | [上传任务](../../src/platform/upload/tasks/)的队列和持久化 |
| `test_external_ingest_cleanup.py` | 外部导入清理回归 |
| `test_mineru_integration.py`、`test_etl_integration.py` | [MineRU 客户端](../../src/infra/file_processing/mineru/)和[上传处理流程](../../src/platform/upload/service.py) |

## 集成测试

先检查各文件的 fixture 和跳过条件。不要把 `tests/etl/` 整目录当作离线单元测试：部分测试直接检查环境变量，不只依赖 pytest 标记。数据库测试使用独立测试环境，不能指向生产实例。

MineRU 集成测试使用 `artifact/test_pdf.pdf`，需要 `MINERU_API_KEY`；设置 `USE_REAL_S3=1` 会启用真实对象存储。完整流程还可能调用模型服务并产生费用。只在获得授权并准备好隔离环境后按文件运行：

```sh
uv run pytest -q tests/etl/test_mineru_integration.py
uv run pytest -q tests/etl/test_etl_integration.py
```

另见 [LLM 测试](../llm/README.md)、[上传策略测试](../ingest/test_upload_policy.py)和 [Ingest 兼容路由](../../src/ingest/README.md)。
