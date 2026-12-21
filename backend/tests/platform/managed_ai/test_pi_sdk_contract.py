"""Opt-in cross-repository check against the Rust Desktop serializer and SSE parser."""

import json
import os
import subprocess

import httpx
import pytest
from fastapi import FastAPI

from src.config import settings
from src.platform.auth.dependencies import get_current_user
from src.platform.billing.gateway import get_billing_gateway
from src.platform.managed_ai import router as routes
from src.platform.managed_ai.dependencies import get_provider_registry
from src.platform.managed_ai.providers.openrouter import OpenRouterProvider
from src.platform.managed_ai.providers.registry import ProviderRegistry
from tests.platform.managed_ai.test_router import user
from tests.platform.managed_ai.test_service import Ledger, event


@pytest.mark.asyncio
async def test_rust_desktop_roundtrips_through_real_gateway(monkeypatch):
    desktop = os.environ.get("PUPPYONE_DESKTOP_REPO")
    if not desktop:
        pytest.skip("Set PUPPYONE_DESKTOP_REPO to run the Rust Desktop contract")
    monkeypatch.setattr(settings, "MANAGED_AI_ENABLED", True)
    monkeypatch.setattr(settings, "SKIP_AUTH", False)
    app = FastAPI()
    app.include_router(routes.router, prefix="/api/v1")
    app.dependency_overrides[get_current_user] = user
    ledger = Ledger()
    app.dependency_overrides[get_billing_gateway] = lambda: ledger
    forwarded = []

    def provider(request):
        forwarded.append(json.loads(request.content))
        return httpx.Response(
            200,
            text=event(choices=[{"delta": {"content": "Accepted."}}])
            + event(
                usage={
                    "prompt_tokens": 20,
                    "completion_tokens": 3,
                    "prompt_tokens_details": {"cached_tokens": 0},
                }
            )
            + "data: [DONE]\n\n",
        )

    app.dependency_overrides[get_provider_registry] = lambda: ProviderRegistry(
        {
            ("openrouter", "managed-default"): OpenRouterProvider(
                key="synthetic", transport=httpx.MockTransport(provider)
            ),
        }
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        invalid = await client.post(
            "/api/v1/ai/chat/completions",
            json={"model": "test/model", "messages": [{"role": "assistant", "reasoning": {}}]},
            headers={"Idempotency-Key": "sdk-contract-invalid-request"},
        )
        assert invalid.status_code == 422 and not forwarded
        process = subprocess.run(
            [
                "cargo",
                "test",
                "--locked",
                "--offline",
                "-p",
                "po-providers",
                "--lib",
                "managed_cloud_wire_contract",
                "--",
                "--nocapture",
            ],
            cwd=desktop,
            env={**os.environ, "PUPPYONE_TEST_AI_REFUSAL": invalid.text},
            check=False,
            capture_output=True,
            text=True,
            timeout=600,
        )
        assert process.returncode == 0, process.stderr[-3000:] + process.stdout[-1500:]
        captured = [
            line.split("PUPPYONE_WIRE=", 1)[1]
            for line in process.stdout.splitlines()
            if "PUPPYONE_WIRE=" in line
        ]
        assert len(captured) == 1
        cases = json.loads(captured[0])
        assert len(cases) == 16
        for index, case in enumerate(cases):
            ledger.started = False
            result = await client.post(
                "/api/v1/ai/chat/completions",
                json=case["body"],
                headers={"Idempotency-Key": f"sdk-contract-request-{index:02}"},
            )
            assert result.status_code == 200, (
                case["field"],
                case["tool"],
                case["round"],
                result.text,
            )
            assert result.text.endswith("data: [DONE]\n\n")
            expected = [
                {key: value for key, value in message.items() if value is not None}
                for message in case["body"]["messages"]
            ]
            assert forwarded[-1]["messages"] == expected
            assert ledger.calls[-1][0].endswith("/settle")
    assert len(forwarded) == 16
