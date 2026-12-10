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


def _fill_path_params(path: str) -> str:
    return (
        path.replace("{device_id}", DEVICE)
        .replace("{folder_id}", FOLDER)
        .replace("{id}", DEVICE)
    )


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
