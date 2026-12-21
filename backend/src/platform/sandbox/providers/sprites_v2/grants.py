"""Bind the project file service to a single owned member machine."""

from __future__ import annotations

import hashlib
import re
from typing import Any

from ...integrations.sprites.naming import (
    WORKSPACE_SERVICE_NAME,
    environment_label,
    ownership_labels,
    project_label,
    validate_sprite_name,
)
from .api import SpritesV2Api


def workspace_grant_id(agent_workbench_id: str) -> str:
    digest = hashlib.sha256(str(agent_workbench_id).encode("utf-8")).hexdigest()[:24]
    return f"ws-{digest}"


def _selector(resource: dict[str, Any]) -> dict[str, list[str]]:
    return {
        "labels_all": [
            *ownership_labels(resource),
            environment_label(),
            project_label(resource["project_id"]),
        ]
    }


async def ensure_workspace_grant(
    v2: SpritesV2Api,
    *,
    agent_workbench_id: str,
    agent_resource: dict[str, Any],
    host_resource: dict[str, Any],
) -> str:
    agent_name = validate_sprite_name(agent_resource)
    host_name = validate_sprite_name(host_resource)
    if (
        not host_resource.get("project_id")
        or host_resource["project_id"] != agent_resource.get("project_id")
        or host_name == agent_name
        or agent_workbench_id != agent_resource.get("workbench_id")
        or host_resource.get("workbench_kind", "project_host") != "project_host"
        or agent_resource.get("workbench_kind") not in {"personal_agent", "external_agent"}
    ):
        raise PermissionError("Invalid workspace grant pair")
    grant_id = workspace_grant_id(agent_workbench_id)
    payload = {
        "id": grant_id,
        "service_name": WORKSPACE_SERVICE_NAME,
        "source": _selector(agent_resource),
        "target": _selector(host_resource),
        "description": f"PuppyOne workspace mount grant for {agent_name}",
    }
    try:
        await v2.create_service_grant(payload)
    except FileExistsError:
        existing = await v2.get_service_grant(WORKSPACE_SERVICE_NAME, grant_id)
        if (
            existing.get("id") != grant_id
            or existing.get("service_name") != WORKSPACE_SERVICE_NAME
            or any(
                set((existing.get(side) or {}).get("labels_all") or [])
                != set(payload[side]["labels_all"])
                for side in ("source", "target")
            )
        ):
            raise PermissionError("Conflicting workspace grant") from None
    return grant_id


async def revoke_workspace_grant(v2: SpritesV2Api, grant_id: str | None) -> None:
    if not grant_id:
        return
    if not re.fullmatch(r"ws-[a-f0-9]{24}", grant_id):
        raise PermissionError("Unexpected workspace grant identity")
    await v2.delete_service_grant(WORKSPACE_SERVICE_NAME, grant_id)


async def revoke_all_sprite_grants(v2: SpritesV2Api, sprite_name: str) -> int:
    """Keep unrelated services and non-Puppyone grants intact."""
    removed = 0
    for item in await v2.list_service_grants(sprite_name):
        gid = item.get("id")
        if item.get("service_name") == WORKSPACE_SERVICE_NAME and re.fullmatch(
            r"ws-[a-f0-9]{24}", str(gid)
        ):
            await revoke_workspace_grant(v2, gid)
            removed += 1
    return removed
