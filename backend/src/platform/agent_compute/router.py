"""A cloud computer's status and wake for the apps:
`/api/v1/projects/{project_id}/agent-compute` (status, open, the pinned CLI
catalog) and the older `/workbench/personal-agent` status and open the
released apps call.

The computer's own CLIs (Claude Code, Codex, GitHub Copilot) are installed,
signed in and run by the PuppyOne Host on the computer (ADR-025); the apps
reach that Host through the device gateway, so this router no longer lists,
installs, signs in or runs them.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Response

from src.platform.access.adapters.api.workbench_router import (
    _opening,
    public_personal_agent,
)
from src.platform.access.composition import get_workbench_service
from src.platform.auth.dependencies import get_current_user

from .service import AgentComputeService

router = APIRouter(
    prefix="/api/v1/projects/{project_id}/agent-compute",
    tags=["agent-compute"],
)

legacy_router = APIRouter(
    prefix="/api/v1/projects/{project_id}/workbench",
    tags=["workbench"],
)


# ---------------------------------------------------------------------------
# `/api/v1/projects/{project_id}/agent-compute`
# ---------------------------------------------------------------------------


@router.get("")
def agent_compute_status(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    row = AgentComputeService(service).status(user.user_id, project_id)
    return {"personal_agent": public_personal_agent(row)}


@router.post("/open")
async def open_agent_compute(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    async with _opening("personal_agent_open", project_id):
        row = await AgentComputeService(service).open(user.user_id, project_id)
    response.status_code = 200 if row.get("state") == "running" else 202
    return {"personal_agent": public_personal_agent(row)}


@router.get("/catalog")
def get_agent_compute_catalog(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    _ = (project_id, user)
    response.headers["Cache-Control"] = "no-store"
    return AgentComputeService(service).catalog()


# ---------------------------------------------------------------------------
# The released apps' `/workbench/personal-agent` status and open
# ---------------------------------------------------------------------------


@legacy_router.get("/personal-agent")
def personal_agent_status(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """The caller's own cloud computer in this Project, without waking it."""
    return agent_compute_status(project_id, response, user=user, service=service)


@legacy_router.post("/personal-agent/open")
async def open_personal_agent(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Provisions (once) and wakes the caller's own cloud computer."""
    return await open_agent_compute(project_id, response, user=user, service=service)
