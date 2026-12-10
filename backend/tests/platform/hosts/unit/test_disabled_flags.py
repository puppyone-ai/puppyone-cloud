"""When HOST_DEVICES_ENABLED is false (as in production today), every HTTP route
and WebSocket endpoint under /api/v1/hosts answers with an explicit unavailable/404
or WebSocket close 4003 — never HTTP 500 or unhandled errors.
"""

from __future__ import annotations

import re
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.testclient import WebSocketDenialResponse
from starlette.websockets import WebSocketDisconnect

from src.config import settings
from src.platform.auth.dependencies import get_current_user
from src.platform.hosts import gateway_service
from src.platform.hosts.router import get_connection_auth, get_host_service, router

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
DEVICE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
FOLDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
SESSION = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
PROVIDER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
PROVIDER_SESSION = "ffffffff-ffff-4fff-8fff-ffffffffffff"

KNOWN_PATH_PARAMS = {
    "device_id": DEVICE,
    "folder_id": FOLDER,
    "id": DEVICE,
    "session_id": SESSION,
    "provider_id": PROVIDER,
    "provider_session_id": PROVIDER_SESSION,
}


def _fill_path_params(path: str) -> str:
    def _replace(match: re.Match[str]) -> str:
        name, converter = match.group(1), match.group(2)
        if converter == "int":
            return "1"
        if name in KNOWN_PATH_PARAMS:
            return KNOWN_PATH_PARAMS[name]
        if name.endswith("_id"):
            return SESSION
        return "sample-param"

    return re.sub(r"\{([^{}:]+)(?::([^{}]+))?\}", _replace, path)


def _all_hosts_http_routes() -> list[tuple[str, str]]:
    """Dynamically enumerate every (METHOD, concrete_path) registered on hosts.router."""
    cases: list[tuple[str, str]] = []
    for route in router.routes:
        if not isinstance(route, APIRoute):
            continue
        for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
            cases.append((method, _fill_path_params(route.path)))
    return cases


@pytest.fixture
def disabled_hosts_client(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "HOST_DEVICES_ENABLED", False)
    service = Mock()
    connection_auth = Mock()
    app = FastAPI()
    app.include_router(router)
    signed_in = SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=False)
    app.dependency_overrides[get_current_user] = lambda: signed_in
    app.dependency_overrides[get_host_service] = lambda: service
    app.dependency_overrides[get_connection_auth] = lambda: connection_auth
    return TestClient(app, raise_server_exceptions=False), service, connection_auth


@pytest.mark.parametrize(("method", "path"), _all_hosts_http_routes())
def test_every_hosts_http_endpoint_answers_404_never_500_when_disabled(
    disabled_hosts_client, method: str, path: str
):
    assert not re.search(r"\{[^}]+\}", path), f"Unexpanded path parameter in {path}"
    client, service, connection_auth = disabled_hosts_client
    response = client.request(method, path)
    assert response.status_code == 404, f"{method} {path} returned {response.status_code}: {response.text}"
    assert response.json() == {"detail": "Not found"}
    assert service.method_calls == []
    assert connection_auth.method_calls == []


@pytest.mark.parametrize(
    "ws_path",
    [
        f"/api/v1/hosts/devices/{DEVICE}/connect",
        f"/api/v1/hosts/folders/{FOLDER}/tunnel",
    ],
)
def test_hosts_websockets_deny_handshake_with_404_when_disabled(
    disabled_hosts_client, ws_path: str
):
    client, _service, _auth = disabled_hosts_client
    with pytest.raises(WebSocketDenialResponse) as exc_info:
        with client.websocket_connect(ws_path) as ws:
            ws.receive_text()
    assert exc_info.value.status_code == 404


@pytest.mark.parametrize(
    "ws_path",
    [
        f"/api/v1/hosts/devices/{DEVICE}/connect",
        f"/api/v1/hosts/folders/{FOLDER}/tunnel",
    ],
)
def test_device_gateway_websockets_close_with_4003_when_disabled(
    monkeypatch: pytest.MonkeyPatch, ws_path: str
):
    monkeypatch.setattr(settings, "HOST_DEVICES_ENABLED", False)
    client = TestClient(gateway_service.app, raise_server_exceptions=False)
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(ws_path) as ws:
            ws.receive_text()
    assert exc_info.value.code == 4003


@pytest.mark.parametrize(
    ("template", "expected"),
    [
        (
            "/api/v1/hosts/devices/{device_id}/chat-history/sessions/{session_id}/events",
            f"/api/v1/hosts/devices/{DEVICE}/chat-history/sessions/{SESSION}/events",
        ),
        (
            "/api/v1/hosts/devices/{device_id}/chat-records/provider-sessions/{provider_id}/{provider_session_id}",
            f"/api/v1/hosts/devices/{DEVICE}/chat-records/provider-sessions/{PROVIDER}/{PROVIDER_SESSION}",
        ),
        (
            "/api/v1/hosts/devices/{device_id}/future/{other_id}/{slug}/{seq:int}",
            f"/api/v1/hosts/devices/{DEVICE}/future/{SESSION}/sample-param/1",
        ),
    ],
)
def test_fill_path_params_expands_chat_records_and_generic_placeholders(
    template: str, expected: str
):
    expanded = _fill_path_params(template)
    assert expanded == expected
    assert not re.search(r"\{[^}]+\}", expanded)
