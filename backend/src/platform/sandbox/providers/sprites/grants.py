"""Per-Agent exact ServiceGrant lifecycle for Sprites 2 internal TCP sharing.

Prefer exact ``source_ref`` / ``target_ref`` grants over broad cluster-wide
label grants so removing a Project member or deleting an Agent revokes access
immediately at BOTH the Sprites 2 host fabric layer and the Host VM SSH layer.
"""

from __future__ import annotations

import hashlib
from contextlib import suppress
from typing import Any

from .api.v2 import SpritesV2Api
from .naming import WORKSPACE_SERVICE_NAME, validate_sprite_name


def workspace_grant_id(agent_workbench_id: str) -> str:
    digest = hashlib.sha256(str(agent_workbench_id).encode("utf-8")).hexdigest()[:24]
    return f"ws-{digest}"


async def ensure_workspace_grant(
    v2: SpritesV2Api,
    *,
    agent_workbench_id: str,
    agent_resource: dict[str, Any],
    host_resource: dict[str, Any],
) -> str:
    """Create (idempotently) an exact per-Agent grant to the Project Host's ``workspace`` service."""
    agent_name = validate_sprite_name(agent_resource)
    host_name = validate_sprite_name(host_resource)
    cluster_id = host_resource.get("cluster") or agent_resource.get("cluster")
    grant_id = workspace_grant_id(agent_workbench_id)

    payload: dict[str, Any] = {
        "id": grant_id,
        "service_name": WORKSPACE_SERVICE_NAME,
        "source_ref": agent_name,
        "target_ref": f"{host_name}/{WORKSPACE_SERVICE_NAME}",
        "description": f"PuppyOne workspace mount grant for {agent_name}",
    }
    if cluster_id:
        payload["cluster_id"] = cluster_id

    with suppress(FileExistsError):
        await v2.create_service_grant(payload)
    return grant_id


async def revoke_workspace_grant(v2: SpritesV2Api, grant_id: str | None) -> None:
    if not grant_id:
        return
    await v2.delete_service_grant(WORKSPACE_SERVICE_NAME, str(grant_id))


async def revoke_all_sprite_grants(v2: SpritesV2Api, sprite_name: str) -> int:
    """Best-effort cleanup of every service grant referencing ``sprite_name``."""
    grants = await v2.list_service_grants(sprite_name)
    removed = 0
    for item in grants:
        gid = item.get("id")
        svc = item.get("service_name") or WORKSPACE_SERVICE_NAME
        if gid:
            await v2.delete_service_grant(str(svc), str(gid))
            removed += 1
    return removed
