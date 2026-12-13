"""Device-signed Git publish endpoint for cloud computer Hosts (step 15c)."""

from __future__ import annotations

import base64
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from src.config import settings
from src.platform.hosts.connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    HostConnectionAuth,
    caller_request_message,
)
from src.platform.hosts.device_requests import OWNER_HEADER, get_device_auth, signed_target
from src.platform.hosts.publish import (
    PUBLISH_SCOPE,
    register_device_publisher,
    router as publish_router,
)

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
DEVICE = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


class _KeyRepo:
    def __init__(self, pub_hex: str):
        self.pub_hex = pub_hex

    def command(self, name: str, **params):
        if name == "host_caller_key":
            if params["p_owner"] != OWNER or params["p_device"] != str(DEVICE):
                err = RuntimeError("denied")
                err.code = "42501"
                raise err
            return {"public_key": self.pub_hex}
        raise AssertionError(f"unexpected {name}: {params}")


def _signed_headers(
    key: Ed25519PrivateKey,
    *,
    method: str,
    path: str,
    body: bytes,
    owner: str = OWNER,
    device: UUID = DEVICE,
    scope: str = PUBLISH_SCOPE,
) -> dict[str, str]:
    ts = int(time.time())
    target = signed_target(method, path, body)
    sig = base64.b64encode(
        key.sign(caller_request_message(owner, device, scope, target, ts))
    ).decode("ascii")
    return {
        OWNER_HEADER: owner,
        CALLER_DEVICE_HEADER: str(device),
        CALLER_TIMESTAMP_HEADER: str(ts),
        CALLER_SIGNATURE_HEADER: sig,
        "Content-Type": "application/json",
    }


def _app(auth: HostConnectionAuth) -> FastAPI:
    app = FastAPI()
    app.include_router(publish_router, prefix="/api/v1/hosts")
    app.dependency_overrides[get_device_auth] = lambda: auth
    return app


def test_device_publish_verifies_signature_and_calls_registered_publisher(monkeypatch):
    monkeypatch.setattr(settings, "HOST_DEVICES_ENABLED", True)
    key = Ed25519PrivateKey.generate()
    pub_hex = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
    auth = HostConnectionAuth(_KeyRepo(pub_hex))
    seen = []

    async def fake_publisher(owner: str, device_id: UUID, message: str | None) -> dict:
        seen.append((owner, device_id, message))
        return {"status": "published", "tip": "abc1234"}

    previous = register_device_publisher(fake_publisher)
    try:
        client = TestClient(_app(auth))
        path = f"/api/v1/hosts/devices/{DEVICE}/publish"
        body = json.dumps({"message": "Ship report"}).encode()
        headers = _signed_headers(key, method="POST", path=path, body=body)
        resp = client.post(path, content=body, headers=headers)
        assert resp.status_code == 200
        assert resp.headers.get("cache-control") == "no-store"
        assert resp.json() == {"status": "published", "tip": "abc1234"}
        assert seen == [(OWNER, DEVICE, "Ship report")]
    finally:
        register_device_publisher(previous)


def test_device_publish_rejects_unsigned_wrong_scope_or_tampered_body(monkeypatch):
    monkeypatch.setattr(settings, "HOST_DEVICES_ENABLED", True)
    key = Ed25519PrivateKey.generate()
    pub_hex = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
    auth = HostConnectionAuth(_KeyRepo(pub_hex))
    called = []

    async def fake_publisher(owner: str, device_id: UUID, message: str | None) -> dict:
        called.append((owner, device_id, message))
        return {"status": "published", "tip": "deadbeef"}

    previous = register_device_publisher(fake_publisher)
    try:
        client = TestClient(_app(auth))
        path = f"/api/v1/hosts/devices/{DEVICE}/publish"

        # Missing headers (e.g., plain bearer token) -> 401
        assert client.post(path, json={}, headers={"Authorization": "Bearer human-jwt"}).status_code == 401

        # Wrong scope -> 401
        body = b"{}"
        wrong_scope = _signed_headers(key, method="POST", path=path, body=body, scope="chat-records")
        assert client.post(path, content=body, headers=wrong_scope).status_code == 401

        # Tampered body after signing -> 401
        valid_for_empty = _signed_headers(key, method="POST", path=path, body=b"{}")
        assert client.post(path, content=b'{"message":"tampered"}', headers=valid_for_empty).status_code == 401

        assert called == []
    finally:
        register_device_publisher(previous)


@pytest.mark.asyncio
async def test_composition_device_publisher_binds_device_to_owners_workbench():
    from src.composition.host_publish import publish_for_host_device

    row = {"id": "wb-1", "user_id": OWNER, "project_id": "proj-1", "host_device_id": str(DEVICE)}
    git_mock = SimpleNamespace(publish=AsyncMock(return_value={"status": "published", "tip": "cafe"}))
    repo_mock = SimpleNamespace(
        get_by_host_device=lambda owner, device_id: row
        if (owner == OWNER and device_id == str(DEVICE))
        else None
    )

    result = await publish_for_host_device(
        OWNER, DEVICE, "Commit from host", repository=repo_mock, git=git_mock
    )
    assert result == {"status": "published", "tip": "cafe"}
    git_mock.publish.assert_awaited_once_with(row, message="Commit from host")

    with pytest.raises(HTTPException) as exc:
        await publish_for_host_device(
            "11111111-1111-4111-8111-111111111111", DEVICE, None, repository=repo_mock, git=git_mock
        )
    assert exc.value.status_code == 404
    assert exc.value.detail["code"] == "workbench_not_found"


@pytest.mark.asyncio
async def test_workspace_git_publish_forwards_commit_message_to_save():
    from src.platform.workspace.sync import WorkspaceGit

    git = WorkspaceGit(service=SimpleNamespace())
    git._require_quiet = AsyncMock()
    git._grant = AsyncMock(return_value={"token": "t"})
    git._describe = AsyncMock(return_value={"expected_oid": "00000000", "target_ref": "refs/heads/main"})
    git._reader = lambda _row, _base: None
    git._operate = AsyncMock(return_value={"status": "saved", "tip": "deadbeef"})
    git._push = AsyncMock(return_value="pushed")

    row = {"id": "wb-1", "project_id": "proj-1", "target_ref": "refs/heads/main"}
    result = await git.publish(row, message="Ship v2 release notes")
    assert result == {"status": "published", "tip": "deadbeef"}
    git._operate.assert_awaited_once()
    assert git._operate.await_args.args[2] == "save"
    assert git._operate.await_args.args[3] == {"message": "Ship v2 release notes"}
