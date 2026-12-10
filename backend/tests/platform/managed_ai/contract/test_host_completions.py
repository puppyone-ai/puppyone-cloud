"""A PuppyOne Host spends its owner's managed AI credit with a model token.

The desktop asks for one as the signed-in person; the Host sends it to its
own completions route, which takes nothing else, and the owner is billed.
"""

from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from starlette.exceptions import HTTPException as StarletteHTTPException

from src.config import settings
from src.exception_handler import http_exception_handler
from src.platform.auth.dependencies import get_current_user
from src.platform.billing.gateway import get_billing_gateway
from src.platform.managed_ai import model_tokens
from src.platform.managed_ai.contracts import InferenceDone, InferenceRun
from src.platform.managed_ai.router import router
from src.platform.managed_ai.service import ManagedAIService
from src.utils.middleware import RequestContextMiddleware

HOST_COMPLETIONS = "/api/v1/ai/host/chat/completions"
BODY = {"model": "test/model", "messages": [{"role": "user", "content": "Hello"}], "stream": True}


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(settings, "MANAGED_AI_ENABLED", True)
    monkeypatch.setattr(settings, "SKIP_AUTH", False)
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "t" * 48)
    monkeypatch.setattr(model_tokens, "_device_check", None)
    instance = FastAPI()
    instance.add_exception_handler(StarletteHTTPException, http_exception_handler)
    instance.add_middleware(RequestContextMiddleware)
    instance.include_router(router, prefix="/api/v1")
    instance.dependency_overrides[get_billing_gateway] = lambda: object()
    return instance


@pytest.fixture
def billed(monkeypatch):
    """Who each completion was billed to."""
    owners = []

    async def completion(_self, user_id, request_id, body):
        owners.append(user_id)

        async def events():
            yield InferenceDone()

        async def close():
            pass

        return InferenceRun("reservation-1", events(), close)

    monkeypatch.setattr(ManagedAIService, "completion", completion)
    return owners


def person(user_id="owner-1"):
    return lambda: SimpleNamespace(
        user_id=user_id, email="owner@example.com", role="authenticated", is_anonymous=False
    )


def client(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def spend(http, token, key="host-request-000001"):
    headers = {"Idempotency-Key": key}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    return http.post(HOST_COMPLETIONS, headers=headers, json=BODY)


@pytest.mark.asyncio
async def test_a_signed_in_person_gets_a_token_and_their_host_spends_their_credit(app, billed):
    app.dependency_overrides[get_current_user] = person("owner-1")
    async with client(app) as http:
        issued = await http.post("/api/v1/ai/model-tokens")
        assert issued.status_code == 200, issued.text
        body = issued.json()
        assert body["token"].startswith("pmt1.") and body["expires_at"] > 0
        assert issued.headers["cache-control"] == "no-store"
        # The Host speaks with the token alone: no person is signed in there.
        app.dependency_overrides.pop(get_current_user)
        response = await spend(http, body["token"])
    assert response.status_code == 200, response.text
    assert billed == ["owner-1"]


@pytest.mark.asyncio
async def test_only_a_signed_in_person_gets_a_token(app):
    async with client(app) as http:
        app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
            user_id="machine", role="service_role", is_anonymous=False
        )
        assert (await http.post("/api/v1/ai/model-tokens")).status_code == 401
        app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
            user_id="guest", role="authenticated", is_anonymous=True
        )
        assert (await http.post("/api/v1/ai/model-tokens")).status_code == 401


@pytest.mark.asyncio
async def test_the_host_route_takes_only_a_valid_model_token(app, billed, monkeypatch):
    app.dependency_overrides[get_current_user] = person("owner-1")
    async with client(app) as http:
        assert (await spend(http, None)).status_code == 401
        # A person's own sign-in is not a model token.
        assert (await spend(http, "eyJhbGciOiJIUzI1NiJ9.e30.sig")).status_code == 401
        expired = model_tokens.mint("owner-1", now=1)["token"]
        assert (await spend(http, expired)).status_code == 401
        good = model_tokens.mint("owner-1")["token"]
        assert (await spend(http, good + "x")).status_code == 401
        # The same token checks with this Cloud's secret only.
        monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "u" * 48)
        assert (await spend(http, good)).status_code == 401
    assert billed == []


@pytest.mark.asyncio
async def test_a_removed_devices_tokens_stop_at_once(app, billed):
    removed = set()
    model_tokens.admit_devices(lambda owner, device: owner == "owner-1" and device not in removed)
    token = model_tokens.mint("owner-1", device="device-1")["token"]
    async with client(app) as http:
        assert (await spend(http, token, "host-request-000001")).status_code == 200
        removed.add("device-1")
        refused = await spend(http, token, "host-request-000002")
    assert refused.status_code == 401
    assert refused.json()["error"]["message"]
    assert billed == ["owner-1"]


@pytest.mark.asyncio
async def test_without_model_tokens_both_routes_are_absent(app, monkeypatch):
    monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "")
    app.dependency_overrides[get_current_user] = person("owner-1")
    async with client(app) as http:
        assert (await http.post("/api/v1/ai/model-tokens")).status_code == 404
        assert (await spend(http, "pmt1.x.y")).status_code == 404
        monkeypatch.setattr(settings, "MANAGED_AI_MODEL_TOKEN_SECRET", "t" * 48)
        monkeypatch.setattr(settings, "MANAGED_AI_ENABLED", False)
        assert (await http.post("/api/v1/ai/model-tokens")).status_code == 404


@pytest.mark.asyncio
async def test_a_host_reads_its_owners_balance_with_its_token(app):
    calls = []

    def payment(request):
        calls.append(request)
        return httpx.Response(200, json={"available_micro_usd": 5})

    from src.platform.billing.gateway import PuppyPayGateway

    gateway = PuppyPayGateway(
        base_url="https://pay.example.test",
        internal_secret="s" * 32,
        transport=httpx.MockTransport(payment),
    )
    app.dependency_overrides[get_billing_gateway] = lambda: gateway
    token = model_tokens.mint("owner-1")["token"]
    async with client(app) as http:
        assert (await http.get("/api/v1/ai/host/balance")).status_code == 401
        response = await http.get(
            "/api/v1/ai/host/balance",
            headers={"Authorization": f"Bearer {token}", "X-PuppyOne-User-ID": "victim"},
        )
    assert response.status_code == 200, response.text
    assert response.json() == {"available_micro_usd": 5}
    assert len(calls) == 1
    assert calls[0].url.path == "/api/v1/ai/balance"
    assert calls[0].headers["x-puppyone-user-id"] == "owner-1"
