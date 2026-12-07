"""Unit tests for Level 4 Per-Agent exact ServiceGrant authorization & revocation."""

import json

import httpx
import pytest

from src.platform.sandbox.providers.sprites.api.client import SpritesApiClient
from src.platform.sandbox.providers.sprites.api.v2 import SpritesV2Api
from src.platform.sandbox.providers.sprites.grants import (
    ensure_workspace_grant,
    revoke_all_sprite_grants,
    revoke_workspace_grant,
    workspace_grant_id,
)


@pytest.mark.asyncio
async def test_ensure_workspace_grant_uses_exact_source_ref_and_is_idempotent():
    calls = []
    created = False

    def handler(request: httpx.Request):
        nonlocal created
        calls.append((request.method, request.url.path, json.loads(request.content)))
        if created:
            return httpx.Response(409, json={"error": "already exists"})
        created = True
        return httpx.Response(201, json={"id": "ok"})

    agent_res = {"provider": "sprites", "resource_id": "pw-" + "a" * 32, "cluster": "p-proj1"}
    host_res = {"provider": "sprites", "resource_id": "pw-" + "b" * 32, "cluster": "p-proj1"}

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        v2 = SpritesV2Api(SpritesApiClient("tok", client=http))
        gid1 = await ensure_workspace_grant(
            v2, agent_workbench_id="wb-agent-1", agent_resource=agent_res, host_resource=host_res
        )
        gid2 = await ensure_workspace_grant(
            v2, agent_workbench_id="wb-agent-1", agent_resource=agent_res, host_resource=host_res
        )

    assert gid1 == gid2 == workspace_grant_id("wb-agent-1")
    assert calls[0][0] == "POST"
    assert calls[0][1] == "/v1/service-grants"
    assert calls[0][2]["service_name"] == "workspace"
    assert calls[0][2]["source_ref"] == "pw-" + "a" * 32
    assert calls[0][2]["target_ref"] == f"pw-{'b' * 32}/workspace"
    assert calls[0][2]["cluster_id"] == "p-proj1"


@pytest.mark.asyncio
async def test_revoke_workspace_grant_and_cleanup_all_sprite_grants():
    deleted = []

    def handler(request: httpx.Request):
        if request.method == "GET" and request.url.path.endswith("/service-grants"):
            return httpx.Response(
                200,
                json={
                    "service_grants": [
                        {"id": "ws-1", "service_name": "workspace"},
                        {"id": "ws-2", "service_name": "workspace"},
                    ]
                },
            )
        if request.method == "DELETE":
            deleted.append(request.url.path)
            return httpx.Response(204)
        return httpx.Response(200, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        v2 = SpritesV2Api(SpritesApiClient("tok", client=http))
        await revoke_workspace_grant(v2, "ws-direct")
        removed = await revoke_all_sprite_grants(v2, "pw-" + "a" * 32)

    assert removed == 2
    assert deleted == [
        "/v1/service-grants/workspace/ws-direct",
        "/v1/service-grants/workspace/ws-1",
        "/v1/service-grants/workspace/ws-2",
    ]
