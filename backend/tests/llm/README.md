# LLM 服务测试

从 `backend/` 运行。先用配置测试检查服务是否使用指定的提供方、缺少配置时是否拒绝调用，以及配置的字符串表示是否隐藏密钥：

```sh
uv run pytest -q tests/llm/test_llm_provider_config.py
```

## 真实模型集成测试

[test_llm_integration.py](test_llm_integration.py) 调用 `TEST_MODEL` 指定的真实模型，需要网络连接，可能产生费用。只在授权的测试环境中运行。通过环境变量提供 `LLM_API_BASE` 和 `LLM_API_KEY`，不要把密钥写进测试文件或提交到仓库。

```sh
RUN_LLM_INTEGRATION=1 uv run pytest -q tests/llm/test_llm_integration.py
```

未显式启用或缺少提供方配置时测试会跳过。用 `-rs` 查看跳过原因；跳过不代表真实模型验收通过。排查模型名、超时或响应格式时，参见[配置](../../src/infra/llm/config.py)、[服务实现](../../src/infra/llm/service.py)、[请求与响应](../../src/infra/llm/schemas.py)和[异常类型](../../src/infra/llm/exceptions.py)。
