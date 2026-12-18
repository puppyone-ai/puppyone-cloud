"""Unit tests for Level 5 SpritesApiClient (Beta header, NDJSON errors, 429 backoff)."""

import httpx
import pytest

from src.platform.sandbox.errors import WorkerDisconnected, WorkerLost, WorkspaceUnavailable
from src.platform.sandbox.integrations.sprites.client import SpritesApiClient, parse_ndjson_events


def test_parse_ndjson_events_detects_terminal_errors_on_http_200():
    events = parse_ndjson_events(b'{"type":"progress","pct":50}\n{"type":"complete"}\n')
    assert len(events) == 2

    with pytest.raises(WorkerDisconnected, match="streamed operation failed"):
        parse_ndjson_events(b'{"type":"progress"}\n{"type":"error","message":"boom"}\n')

    with pytest.raises(WorkspaceUnavailable) as cap:
        parse_ndjson_events(
            b'{"type":"progress"}\n{"type":"error","code":"running_limit","message":"max sprites exceeded"}\n'
        )
    assert cap.value.code == "workbench_provider_capacity"
    assert cap.value.retryable is True


@pytest.mark.asyncio
async def test_client_sends_version_header_and_retries_429_until_success():
    attempts = 0

    def handler(request: httpx.Request):
        nonlocal attempts
        attempts += 1
        assert request.headers["Authorization"] == "Bearer secret-tok"
        assert request.headers["Sprites-Api-Version"] == "2026-12-01"
        if attempts < 3:
            return httpx.Response(429, headers={"Retry-After": "0"}, text="rate limited")
        return httpx.Response(200, json={"ok": True})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = SpritesApiClient("secret-tok", client=http, max_retries=3, backoff_base=0.0)
        assert await client.request("GET", "/v1/sprites") == {"ok": True}
    assert attempts == 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,expected,code",
    [
        (401, WorkspaceUnavailable, "workbench_provider_authentication"),
        (403, WorkspaceUnavailable, "workbench_provider_authentication"),
        (429, WorkspaceUnavailable, "workbench_provider_capacity"),
        (503, WorkspaceUnavailable, "workbench_connection_unavailable"),
        (404, WorkerLost, None),
    ],
)
async def test_client_error_mapping_never_leaks_credentials(status, expected, code):
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(status, text="secret-provider-payload")
        )
    ) as http:
        client = SpritesApiClient(
            "secret-provider-token", client=http, max_retries=0, backoff_base=0.0
        )
        with pytest.raises(expected) as exc:
            await client.request("GET", "/v1/sprites/pw-1")
        assert "secret" not in str(exc.value)
        if code is not None:
            assert exc.value.code == code
        if status == 404:
            assert await client.request("GET", "/v1/sprites/pw-1", missing=True) is None


@pytest.mark.asyncio
async def test_client_auto_inspects_ndjson_content_type_without_explicit_stream_flag():
    def handler(request: httpx.Request):
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson"},
            text='{"type":"started"}\n{"type":"error","message":"image pull failed"}\n',
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = SpritesApiClient("tok", client=http, max_retries=0)
        with pytest.raises(WorkerDisconnected):
            await client.request("POST", "/v1/sprites", json={"name": "x"})


@pytest.mark.asyncio
async def test_client_enforces_4mb_response_limit():
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, content=b"x" * (4 * 1024 * 1024 + 1))
        )
    ) as http:
        client = SpritesApiClient("tok", client=http, max_retries=0)
        with pytest.raises(WorkerDisconnected, match="exceeded limit"):
            await client.request("POST", "/v1/sprites/pw-1/start", stream=True)


@pytest.mark.asyncio
async def test_v2_org_mismatch_cannot_be_misread_as_missing_or_allow_delete():
    from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api

    def handler(request):
        assert request.method == "GET"
        assert request.url.path == "/v1/sprites"
        return httpx.Response(200, json={"org": {"name": "wrong"}, "sprites": []})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        api = SpritesV2Api(SpritesApiClient("token", client=http), organization="expected")
        with pytest.raises(PermissionError, match="organization"):
            await api.get_sprite("pw-1", missing=True)
        with pytest.raises(PermissionError, match="organization"):
            await api.delete_sprite("pw-1")


@pytest.mark.asyncio
async def test_v2_kill_accepts_only_the_already_exited_error_on_gone():
    from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api

    def handler(request):
        if request.url.path.endswith("/closed/kill"):
            return httpx.Response(410, json={"error": {"code": "exec_session_exited"}})
        return httpx.Response(410, json={"error": {"code": "unknown"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        api = SpritesV2Api(SpritesApiClient("tok", client=http))
        await api.kill_exec_session("pw-1", "closed")
        with pytest.raises(WorkerDisconnected, match="410"):
            await api.kill_exec_session("pw-1", "other")


@pytest.mark.asyncio
async def test_v2_cold_start_allows_a_silent_image_pull_without_relaxing_connect_timeout():
    from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api

    def handler(request):
        limits = request.extensions["timeout"]
        assert limits["connect"] == 5
        assert limits["read"] == (180 if request.method == "POST" else 30)
        return httpx.Response(200, json={"type": "vm"})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), timeout=httpx.Timeout(30, connect=5)
    ) as http:
        api = SpritesV2Api(SpritesApiClient("tok", client=http))
        await api.start_sprite("pw-1")
        await api.get_sprite("pw-1")


@pytest.mark.asyncio
async def test_v2_creation_does_not_retry_non_idempotent_request():
    from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api

    calls = []

    def handler(request):
        calls.append(request.method)
        if request.method == "GET":
            return httpx.Response(200, json={"org": {"name": "expected"}, "sprites": []})
        return httpx.Response(429, headers={"Retry-After": "0"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        api = SpritesV2Api(SpritesApiClient("token", client=http), organization="expected")
        with pytest.raises(WorkspaceUnavailable):
            await api.create_sprite({"name": "pw-1"})
    assert calls == ["GET", "POST"]


@pytest.mark.asyncio
async def test_repeated_grant_revoke_accepts_only_the_same_missing_id_in_a_200_stream():
    from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api

    grant = "ws-" + "a" * 24
    error = {"code": "not_found", "details": {"id": grant}}

    def handler(request):
        return httpx.Response(
            200,
            headers={"content-type": "application/x-ndjson; charset=utf-8"},
            json={"type": "error", "error": error},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = SpritesApiClient("tok", client=http)
        api = SpritesV2Api(client)
        await api.delete_service_grant("workspace", grant)
        with pytest.raises(WorkerDisconnected):
            await api.delete_service_grant("workspace", "ws-" + "b" * 24)
        with pytest.raises(WorkerDisconnected):
            await client.request("DELETE", "/v1/service-grants/workspace/" + grant)
        error["code"] = "access_denied"
        with pytest.raises(WorkerDisconnected):
            await api.delete_service_grant("workspace", grant)
