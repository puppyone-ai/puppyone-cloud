"""Composition hook wiring ``hosts.publish`` to ``WorkspaceGit.publish`` (step 15c)."""

from __future__ import annotations

from uuid import UUID

from fastapi import HTTPException

from src.infra.execution.runner import run_blocking
from src.platform.hosts.publish import register_device_publisher


async def publish_for_host_device(
    owner: str,
    device_id: UUID,
    message: str | None = None,
    *,
    repository=None,
    git=None,
) -> dict:
    """Resolve the owner's cloud computer bound to ``device_id`` and publish its workspace."""
    _ = message  # WorkspaceGit.publish commits with the workspace's canonical save flow.
    if repository is None or git is None:
        from src.platform.access.composition import build_workbench_service
        from src.platform.workspace.sync import WorkspaceGit

        service = build_workbench_service()
        repository = repository or service.repository
        git = git or WorkspaceGit(service)

    row = await run_blocking(repository.get_by_host_device, owner, str(device_id))
    if row is None or str(row.get("user_id") or "") != str(owner):
        raise HTTPException(404, {"code": "workbench_not_found"})
    return await git.publish(row)


def install_host_device_publisher() -> None:
    register_device_publisher(publish_for_host_device)
