"""When Chat Apps (or specifically Slack) are disabled by feature flag,
every HTTP and webhook route answers with an explicit disabled/404 response
and never returns HTTP 500.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.config import settings
from src.platform.auth.dependencies import get_current_user
from src.platform.chat_apps import dependencies as chat_deps
from src.platform.chat_apps import router as desktop_router
from src.platform.chat_apps import webhook_router as hooks_router
from src.platform.chat_apps.service import ChatAppService

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
PROJECT = "proj-1"
CONNECTION = "00000000-0000-0000-0000-0000000000c1"


@pytest.fixture
def disabled_chat_apps_client(monkeypatch: pytest.MonkeyPatch):
    """Build a FastAPI app with CHAT_APPS_PLATFORMS='' and real build_platforms()."""
    monkeypatch.setattr(settings, "CHAT_APPS_PLATFORMS", "")
    chat_deps.get_platforms.cache_clear()
    try:
        repository = Mock()
        repository.human.side_effect = lambda action, user, **payload: (
            {"conversations": [], "connections": [], "can_manage": True}
            if action == "list"
            else {"action": action, **payload}
        )
        app = FastAPI()
        # Disable project-action DB lookup so unit tests exercise the feature gate directly.
        app.include_router(desktop_router.router, prefix="/api/v1")
        app.include_router(hooks_router.router, prefix="/api/v1")
        for route in desktop_router.router.routes:
            for dep in getattr(route, "dependencies", ()):
                app.dependency_overrides[dep.dependency] = lambda: None
        signed_in = SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=False)
        app.dependency_overrides[get_current_user] = lambda: signed_in
        app.dependency_overrides[chat_deps.get_chat_app_repository] = lambda: repository
        app.dependency_overrides[chat_deps.get_chat_app_service] = lambda: ChatAppService(
            repository, chat_deps.get_platforms(), agents=Mock(), mentions=chat_deps.mentions()
        )
        yield TestClient(app, raise_server_exceptions=False), repository
    finally:
        chat_deps.get_platforms.cache_clear()


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("POST", "/api/v1/chat-apps/slack/events", b'{"type":"url_verification","challenge":"c"}'),
        ("POST", "/api/v1/chat-apps/slack/actions", b"payload={}"),
        ("GET", "/api/v1/chat-apps/slack/oauth/callback?code=abc&state=xyz", None),
        ("POST", "/api/v1/chat-apps/telegram/webhook", b"{}"),
    ],
)
def test_webhook_and_oauth_routes_answer_404_never_500_when_platforms_off(
    disabled_chat_apps_client, method: str, path: str, body: bytes | None
):
    client, repository = disabled_chat_apps_client
    response = client.request(method, path, content=body)
    assert response.status_code == 404
    assert response.status_code != 500
    repository.gateway.assert_not_called()


def test_desktop_chat_apps_list_reports_empty_platforms_without_500(disabled_chat_apps_client):
    client, _repository = disabled_chat_apps_client
    response = client.get(f"/api/v1/projects/{PROJECT}/chat-apps")
    assert response.status_code == 200
    payload = response.json()
    assert payload["platforms"] == []
    assert payload["mentions"] == {}
    assert payload["required_scopes"] == {}


@pytest.mark.parametrize(
    ("method", "path", "json_body"),
    [
        ("POST", f"/api/v1/projects/{PROJECT}/chat-apps/links", {"platform": "slack"}),
        ("POST", f"/api/v1/projects/{PROJECT}/chat-apps/links", {"platform": "telegram"}),
        (
            "POST",
            f"/api/v1/projects/{PROJECT}/chat-apps/links",
            {"platform": "wecom", "connection_id": CONNECTION},
        ),
        (
            "POST",
            f"/api/v1/projects/{PROJECT}/chat-apps/connections",
            {"platform": "wecom", "bot_id": "bot-1", "secret": "secret-placeholder"},
        ),
        ("GET", f"/api/v1/projects/{PROJECT}/chat-apps/connections/{CONNECTION}/channels", None),
        (
            "POST",
            f"/api/v1/projects/{PROJECT}/chat-apps/conversations",
            {"platform": "slack", "connection_id": CONNECTION, "channel_id": "C01GENERAL"},
        ),
    ],
)
def test_desktop_platform_actions_answer_explicit_platform_off_never_500(
    disabled_chat_apps_client, method: str, path: str, json_body: dict | None
):
    client, repository = disabled_chat_apps_client
    response = client.request(method, path, json=json_body)
    assert response.status_code == 404
    assert response.json() == {"detail": {"code": "chat_app_platform_off"}}
    repository.human.assert_not_called()


def test_slack_off_while_telegram_enabled_still_rejects_slack_explicitly(
    monkeypatch: pytest.MonkeyPatch,
):
    """Production may enable one platform while keeping Slack off; Slack routes stay 404."""
    monkeypatch.setattr(settings, "CHAT_APPS_PLATFORMS", "telegram")
    monkeypatch.setattr(settings, "CHAT_APPS_TELEGRAM_BOT_TOKEN", "1:fixture")
    monkeypatch.setattr(settings, "CHAT_APPS_TELEGRAM_BOT_USERNAME", "PuppyOneBot")
    monkeypatch.setattr(settings, "CHAT_APPS_TELEGRAM_WEBHOOK_SECRET", "hook_fixture")
    chat_deps.get_platforms.cache_clear()
    try:
        repository = Mock()
        repository.human.return_value = {"conversations": [], "connections": [], "can_manage": True}
        app = FastAPI()
        app.include_router(desktop_router.router, prefix="/api/v1")
        app.include_router(hooks_router.router, prefix="/api/v1")
        for route in desktop_router.router.routes:
            for dep in getattr(route, "dependencies", ()):
                app.dependency_overrides[dep.dependency] = lambda: None
        signed_in = SimpleNamespace(user_id=OWNER, role="authenticated", is_anonymous=False)
        app.dependency_overrides[get_current_user] = lambda: signed_in
        app.dependency_overrides[chat_deps.get_chat_app_repository] = lambda: repository
        app.dependency_overrides[chat_deps.get_chat_app_service] = lambda: ChatAppService(
            repository, chat_deps.get_platforms(), agents=Mock(), mentions=chat_deps.mentions()
        )
        client = TestClient(app, raise_server_exceptions=False)

        listed = client.get(f"/api/v1/projects/{PROJECT}/chat-apps")
        assert listed.status_code == 200
        assert listed.json()["platforms"] == ["telegram"]

        slack_link = client.post(
            f"/api/v1/projects/{PROJECT}/chat-apps/links", json={"platform": "slack"}
        )
        assert slack_link.status_code == 404
        assert slack_link.json() == {"detail": {"code": "chat_app_platform_off"}}

        slack_channels = client.get(
            f"/api/v1/projects/{PROJECT}/chat-apps/connections/{CONNECTION}/channels"
        )
        assert slack_channels.status_code == 404
        assert slack_channels.json() == {"detail": {"code": "chat_app_platform_off"}}

        assert client.post("/api/v1/chat-apps/slack/events", content=b"{}").status_code == 404
        assert client.post("/api/v1/chat-apps/slack/actions", content=b"{}").status_code == 404
        assert (
            client.get("/api/v1/chat-apps/slack/oauth/callback?code=a&state=b").status_code == 404
        )
    finally:
        chat_deps.get_platforms.cache_clear()
