"""Unit tests for Level 5 SpritesApiClient (Beta header, NDJSON errors, 429 backoff)."""

import httpx
import pytest

from src.platform.sandbox.errors import WorkerDisconnected, WorkerLost, WorkspaceUnavailable
from src.platform.sandbox.providers.sprites.api.client import SpritesApiClient, parse_ndjson_events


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
async def test_client_sends_beta_header_and_retries_429_until_success():
    attempts = 0

    def handler(request: httpx.Request):
        nonlocal attempts
        attempts += 1
        assert request.headers["Authorization"] == "Bearer secret-tok"
        assert request.headers["Sprites-Api-Beta"] == "2026-12-01"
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
        client = SpritesApiClient("secret-provider-token", client=http, max_retries=0, backoff_base=0.0)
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
