"""Sprites 2 ServiceGrant selectors, conflicts and cleanup."""

import json

import httpx
import pytest

from src.platform.sandbox.integrations.sprites.client import SpritesApiClient
from src.platform.sandbox.integrations.sprites.naming import sprite_labels
from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api
from src.platform.sandbox.providers.sprites_v2.grants import (
    ensure_workspace_grant,
    revoke_all_sprite_grants,
    revoke_workspace_grant,
    workspace_grant_id,
)


def machine(key, kind):
    return {
        "project_id": "project-one",
        "workbench_id": key,
        "workbench_generation": key * 2,
        "image_id": "image",
        "workbench_kind": kind,
        "provider": "sprites_v2",
        "resource_id": "pw-" + key * 32,
    }


@pytest.mark.asyncio
async def test_create_retry_verifies_both_immutable_selectors():
    created = {}

    def handler(request):
        if request.method == "GET":
            return httpx.Response(200, json={"data": created})
        assert request.method == "POST" and request.url.path == "/v1/service-grants"
        if created:
            return httpx.Response(409)
        created.update(json.loads(request.content))
        return httpx.Response(201, json={"data": created})

    agent = machine("a", "personal_agent")
    host = machine("b", "project_host")
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        v2 = SpritesV2Api(SpritesApiClient("tok", client=http))

        async def grant(target):
            return await ensure_workspace_grant(
                v2, agent_workbench_id="a", agent_resource=agent, host_resource=target
            )

        assert await grant(host) == await grant(host) == workspace_grant_id("a")
        assert set(created) == {"id", "service_name", "source", "target", "description"}
        assert created["service_name"] == "workspace"
        for side, row, other in (("source", agent, host), ("target", host, agent)):
            labels = set(created[side]["labels_all"])
            assert labels.issubset(sprite_labels(row))
            assert not labels.issubset(sprite_labels(other))
            assert not labels.issubset(sprite_labels({**row, "workbench_generation": "next"}))
        with pytest.raises(PermissionError, match="Invalid"):
            await grant({**host, "project_id": "other"})
        with pytest.raises(PermissionError, match="Conflicting"):
            await grant({**host, "workbench_generation": "next"})


@pytest.mark.asyncio
async def test_revoke_only_managed_grants_in_both_directions_once():
    deleted = []
    first, second, direct = map(workspace_grant_id, ["a", "b", "direct"])
    item = {"service_name": "workspace", "id": first}

    def handler(request):
        if request.method == "GET":
            return httpx.Response(
                200,
                json={
                    "data": {
                        "source": [item, {**item, "id": "third-party"}],
                        "target": [item, {**item, "id": second}, {**item, "service_name": "other"}],
                    }
                },
            )
        deleted.append(request.url.path)
        return httpx.Response(204)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        v2 = SpritesV2Api(SpritesApiClient("tok", client=http))
        await revoke_workspace_grant(v2, direct)
        with pytest.raises(PermissionError):
            await revoke_workspace_grant(v2, "third-party")
        assert await revoke_all_sprite_grants(v2, "pw-" + "a" * 32) == 2
    assert deleted == [f"/v1/service-grants/workspace/{gid}" for gid in [direct, first, second]]
