"""Canonical `/projects/{project_id}/agent-compute/*` API and backward-compatible
`/projects/{project_id}/workbench/personal-agent/*` aliases.
"""

from __future__ import annotations

import logging
from contextlib import suppress

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect

from src.platform.access.adapters.api.workbench_router import (
    _opening,
    public_personal_agent,
)
from src.platform.access.composition import build_workbench_service, get_workbench_service
from src.platform.auth.dependencies import get_current_user
from src.platform.authorization.dependencies import AuthorizedProject, require_project_action
from src.platform.workspace.errors import WorkspaceError
from src.shared_types.grants import ProjectAction

from .exec_bridge import (
    SUBPROTOCOL as AGENT_EXEC_SUBPROTOCOL,
    PersonalAgentExecBridge,
    exec_ticket_from_protocols,
)
from .schemas import (
    AgentId,
    PersonalAgentAuthCallbackRequest,
    PersonalAgentAuthStartRequest,
    PersonalAgentRunRequest,
)
from .service import AgentComputeService
from .sessions import (
    PersonalAgentSessionStore,
    PersonalAgentSessionUpsert,
    get_personal_agent_session_store,
)

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/v1/projects/{project_id}/agent-compute",
    tags=["agent-compute"],
)

legacy_router = APIRouter(
    prefix="/api/v1/projects/{project_id}/workbench",
    tags=["workbench"],
)


def _exec_bridge(app, service) -> PersonalAgentExecBridge:
    bridge = getattr(app.state, "personal_agent_exec", None)
    if bridge is None or bridge.service is not service:
        bridge = app.state.personal_agent_exec = PersonalAgentExecBridge(service)
    return bridge


async def _serve_exec_stream(websocket: WebSocket, project_id: str) -> None:
    service = getattr(websocket.app.state, "workbench_service", None)
    if service is None:
        service = websocket.app.state.workbench_service = build_workbench_service()
    bridge = _exec_bridge(websocket.app, service)
    ticket = exec_ticket_from_protocols(websocket.headers.get("sec-websocket-protocol", ""))
    try:
        if not ticket:
            raise PermissionError("personal_agent_exec_ticket_missing")
        row, context = await bridge.admit(project_id, ticket)
    except (PermissionError, WorkspaceError) as exc:
        logger.info("personal_agent_exec_refused", extra={"reason": type(exc).__name__})
        await websocket.close(code=1008)
        return
    await websocket.accept(subprotocol=AGENT_EXEC_SUBPROTOCOL)
    try:
        await bridge.bridge(websocket, row, context, endings=(WebSocketDisconnect,))
    except WebSocketDisconnect:
        return
    except Exception:
        logger.exception("personal_agent_exec_failed")
        with suppress(Exception):
            await websocket.close(code=1011)
        return
    with suppress(Exception):
        await websocket.close(code=1000)


# ---------------------------------------------------------------------------
# Canonical `/api/v1/projects/{project_id}/agent-compute/*` routes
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


@router.get("/agents")
async def discover_agent_compute_agents(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    return await AgentComputeService(service).discover_agents(user.user_id, project_id)


@router.get("/agents/{agent_id}")
async def inspect_agent_compute_agent(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    return await AgentComputeService(service).inspect_agent(user.user_id, project_id, agent_id)


@router.post("/agents/{agent_id}/install")
async def install_agent_compute_cli(
    project_id: str,
    agent_id: AgentId,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    return await AgentComputeService(service).install_agent(user.user_id, project_id, agent_id)


@router.post("/agents/{agent_id}/auth/start")
async def start_agent_compute_auth(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    body: PersonalAgentAuthStartRequest | None = None,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    method = body.method if body is not None else None
    return await AgentComputeService(service).start_auth(
        user.user_id, project_id, agent_id, method=method
    )


@router.get("/agents/{agent_id}/auth/status")
async def poll_agent_compute_auth(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    session_id: str = Query(min_length=1, max_length=128),
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    return await AgentComputeService(service).poll_auth(
        user.user_id, project_id, agent_id, session_id
    )


@router.post("/agents/{agent_id}/auth/callback")
async def complete_agent_compute_auth(
    project_id: str,
    agent_id: AgentId,
    body: PersonalAgentAuthCallbackRequest,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    return await AgentComputeService(service).complete_auth(
        user.user_id, project_id, agent_id, body.model_dump(exclude_none=True)
    )


@router.post("/agents/{agent_id}/auth/logout")
async def logout_agent_compute_auth(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    return await AgentComputeService(service).logout_auth(user.user_id, project_id, agent_id)


@router.post("/runs")
async def run_agent_compute_turn(
    project_id: str,
    body: PersonalAgentRunRequest,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    payload = {
        "agent_id": body.agent_id,
        "prompt": body.prompt,
        "model": body.model,
        "reasoning_effort": body.reasoning_effort,
        "cwd": body.cwd,
        "session_id": body.session_id,
    }
    if body.run_id:
        payload["run_id"] = body.run_id
    return await AgentComputeService(service).run_turn(user.user_id, project_id, payload)


@router.post("/runs/{run_id}/stop")
async def stop_agent_compute_run(
    project_id: str,
    run_id: str,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    return await AgentComputeService(service).stop_run(user.user_id, project_id, run_id)


@router.post("/exec/ticket")
async def issue_agent_compute_exec_ticket(
    project_id: str,
    request: Request,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    return await _exec_bridge(request.app, service).issue_ticket(user.user_id, project_id)


@router.websocket("/exec/stream")
async def agent_compute_exec_stream(websocket: WebSocket, project_id: str):
    await _serve_exec_stream(websocket, project_id)


@router.get("/sessions")
def list_agent_compute_sessions(
    response: Response,
    limit: int = Query(default=200, ge=1, le=200),
    authorized: AuthorizedProject = Depends(require_project_action(ProjectAction.AGENT_READ)),
    user=Depends(get_current_user),
    store: PersonalAgentSessionStore = Depends(get_personal_agent_session_store),
):
    response.headers["Cache-Control"] = "no-store"
    return store.list_sessions(
        user_id=user.user_id,
        project_id=str(authorized.project.id),
        limit=limit,
    )


@router.get("/sessions/{session_id}")
def get_agent_compute_session(
    session_id: str,
    response: Response,
    authorized: AuthorizedProject = Depends(require_project_action(ProjectAction.AGENT_READ)),
    user=Depends(get_current_user),
    store: PersonalAgentSessionStore = Depends(get_personal_agent_session_store),
):
    response.headers["Cache-Control"] = "no-store"
    record = store.get_session(
        user_id=user.user_id,
        project_id=str(authorized.project.id),
        session_id=session_id,
    )
    if record is None:
        raise HTTPException(404, "Personal agent session not found")
    return record


@router.put("/sessions/{session_id}")
def upsert_agent_compute_session(
    session_id: str,
    body: PersonalAgentSessionUpsert,
    response: Response,
    authorized: AuthorizedProject = Depends(require_project_action(ProjectAction.AGENT_RUN)),
    user=Depends(get_current_user),
    store: PersonalAgentSessionStore = Depends(get_personal_agent_session_store),
):
    response.headers["Cache-Control"] = "no-store"
    return store.upsert_session(
        user_id=user.user_id,
        project_id=str(authorized.project.id),
        session_id=session_id,
        payload=body,
    )


@router.delete("/sessions/{session_id}")
def delete_agent_compute_session(
    session_id: str,
    response: Response,
    authorized: AuthorizedProject = Depends(require_project_action(ProjectAction.AGENT_RUN)),
    user=Depends(get_current_user),
    store: PersonalAgentSessionStore = Depends(get_personal_agent_session_store),
):
    response.headers["Cache-Control"] = "no-store"
    return store.delete_session(
        user_id=user.user_id,
        project_id=str(authorized.project.id),
        session_id=session_id,
    )


# ---------------------------------------------------------------------------
# Legacy backward-compatible aliases (`/workbench/personal-agent/*`)
# Preserved in the same release so older published desktop clients keep working.
# ---------------------------------------------------------------------------


@legacy_router.get("/personal-agent")
def personal_agent_status(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Zero-allocation status of the caller's own Personal BYO Agent VM in this Project."""
    return agent_compute_status(project_id, response, user=user, service=service)


@legacy_router.post("/personal-agent/open")
async def open_personal_agent(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Lazily provision and wake the caller's own Personal BYO Agent VM mounted onto /workspace/repo."""
    return await open_agent_compute(project_id, response, user=user, service=service)


@legacy_router.get("/personal-agent/agents")
async def discover_personal_agents(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Discover installed BYO CLIs and auth state strictly inside the caller's Personal Agent VM."""
    return await discover_agent_compute_agents(project_id, response, user=user, service=service)


@legacy_router.get("/personal-agent/agents/{agent_id}")
async def inspect_personal_agent(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Inspect models, modes, and auth state of one CLI inside the caller's Personal Agent VM."""
    return await inspect_agent_compute_agent(
        project_id, agent_id, response, user=user, service=service
    )


@legacy_router.post("/personal-agent/agents/{agent_id}/install")
async def install_personal_agent_cli(
    project_id: str,
    agent_id: AgentId,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Install or upgrade an allowlisted BYO CLI into the caller's persistent /home/node/.local."""
    return await install_agent_compute_cli(project_id, agent_id, user=user, service=service)


@legacy_router.post("/personal-agent/agents/{agent_id}/auth/start")
async def start_personal_agent_auth(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    body: PersonalAgentAuthStartRequest | None = None,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Start a headless PKCE or RFC 8628 device-code OAuth login inside the caller's Personal Agent VM."""
    return await start_agent_compute_auth(
        project_id, agent_id, response, body=body, user=user, service=service
    )


@legacy_router.get("/personal-agent/agents/{agent_id}/auth/status")
async def poll_personal_agent_auth(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    session_id: str = Query(min_length=1, max_length=128),
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Poll status of an in-flight OAuth (e.g. device-code) login inside the caller's Personal Agent VM."""
    return await poll_agent_compute_auth(
        project_id, agent_id, response, session_id=session_id, user=user, service=service
    )


@legacy_router.post("/personal-agent/agents/{agent_id}/auth/callback")
async def complete_personal_agent_auth(
    project_id: str,
    agent_id: AgentId,
    body: PersonalAgentAuthCallbackRequest,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Relay loopback OAuth callback or paste code into the caller's Personal Agent VM."""
    return await complete_agent_compute_auth(
        project_id, agent_id, body, response, user=user, service=service
    )


@legacy_router.post("/personal-agent/agents/{agent_id}/auth/logout")
async def logout_personal_agent_auth(
    project_id: str,
    agent_id: AgentId,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Sign out and remove credentials for one CLI strictly inside the caller's Personal Agent VM."""
    return await logout_agent_compute_auth(project_id, agent_id, response, user=user, service=service)


@legacy_router.post("/personal-agent/runs")
async def run_personal_agent_turn(
    project_id: str,
    body: PersonalAgentRunRequest,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Execute one BYO CLI turn strictly inside the caller's own Personal Agent VM."""
    payload = {
        "agent_id": body.agent_id,
        "prompt": body.prompt,
        "model": body.model,
        "reasoning_effort": body.reasoning_effort,
        "cwd": body.cwd,
        "session_id": body.session_id,
    }
    if body.run_id:
        payload["run_id"] = body.run_id
    return await AgentComputeService(service).run_turn(user.user_id, project_id, payload)


@legacy_router.post("/personal-agent/runs/{run_id}/stop")
async def stop_personal_agent_run(
    project_id: str,
    run_id: str,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Stop an active BYO CLI run inside the caller's own Personal Agent VM."""
    return await AgentComputeService(service).stop_run(user.user_id, project_id, run_id)


@legacy_router.post("/personal-agent/exec/ticket")
async def issue_personal_agent_exec_ticket(
    project_id: str,
    request: Request,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Issue a single-use ticket for the caller's Personal Agent VM thin execd WebSocket."""
    return await issue_agent_compute_exec_ticket(
        project_id, request, response, user=user, service=service
    )


@legacy_router.websocket("/personal-agent/exec/stream")
async def personal_agent_exec_stream(websocket: WebSocket, project_id: str):
    """Bidirectional NDJSON bridge to the caller's Personal Agent VM thin `execd`."""
    await _serve_exec_stream(websocket, project_id)
