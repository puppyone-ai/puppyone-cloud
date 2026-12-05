"""Wire access adapters to the shared Workspace kernel."""

from fastapi import Depends, Request

from src.platform.workspace.service import WorkbenchService
from src.file_operations.engine_dependencies import get_version_engine_container


def get_workbench_service(request: Request, engine=Depends(get_version_engine_container)):
    service = getattr(request.app.state, "workbench_service", None)
    if service is None:
        service = build_workbench_service(engine=engine)
        request.app.state.workbench_service = service
    return service


def build_git_transport(engine):
    from src.platform.access.adapters.git.workspace_transport import RunGitTransport

    return RunGitTransport(engine.repo_manager)


def build_workbench_service(*, engine=None):
    from src.platform.billing.runtime import get_runtime_metering_service
    from src.platform.workspace.filesystem.sandbox import SandboxFilesystem
    from src.version_engine.bootstrap.dependencies import build_worker_version_engine_container

    engine = engine or build_worker_version_engine_container()
    return WorkbenchService(
        build_git_transport(engine), SandboxFilesystem(), get_runtime_metering_service()
    )


async def _revoke_project_member_personal_agents(project_id: str, user_id: str) -> None:
    service = build_workbench_service()
    await service.lifecycle.revoke_member_personal_agents(project_id, user_id)


async def _revoke_org_member_personal_agents(org_id: str, user_id: str) -> None:
    service = build_workbench_service()
    await service.lifecycle.revoke_org_member_personal_agents(org_id, user_id)


def _register_offboarding_hooks() -> None:
    from src.utils.member_offboarding import (
        register_org_member_removed_hook,
        register_project_member_removed_hook,
    )

    register_project_member_removed_hook(_revoke_project_member_personal_agents)
    register_org_member_removed_hook(_revoke_org_member_personal_agents)


_register_offboarding_hooks()
