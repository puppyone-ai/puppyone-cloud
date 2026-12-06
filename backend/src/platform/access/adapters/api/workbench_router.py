"""Human-authorized live workspace API. Published content routes stay Git-native."""

import json
import logging
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from typing import Literal
from uuid import UUID

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from src.platform.access.composition import get_workbench_service
from src.platform.auth.dependencies import get_current_user
from src.platform.sandbox import (
    PERSONAL_AGENT_PROFILE,
    PROFILES,
    binding_profile,
    resolve_features,
    settings_profile,
)
from src.platform.workspace.collaboration import get_agent_collaboration_router
from src.platform.workspace.errors import WorkspaceError, opening_failure
from src.platform.workspace.screen import (
    SIGNAL_SUBPROTOCOL,
    SUBPROTOCOL,
    WorkspaceScreen,
    ticket_from_protocols,
)
from src.platform.workspace.personal_agent_exec import (
    SUBPROTOCOL as AGENT_EXEC_SUBPROTOCOL,
    PersonalAgentExecBridge,
    exec_ticket_from_protocols,
)
from src.utils.request_context import request_id_var

logger = logging.getLogger(__name__)


def public_workbench(
    row, *, collab_mode=None, desktop_entitled: bool | None = None, sandbox_row=None
):
    if row is None:
        return None
    expired = bool(
        row.get("open_requested")
        and row.get("open_deadline")
        and datetime.fromisoformat(row["open_deadline"]) <= datetime.now(UTC)
    )
    return {
        **{key: row[key] for key in ("id", "generation", "project_id", "state", "target_ref")},
        "operation": {
            "id": row.get("operation_id"),
            "pending": row.get("open_requested", False) and not expired,
            "phase": "failed" if expired else row.get("operation_phase"),
            "deadline": row.get("open_deadline"),
            "error": "workbench_start_timeout" if expired else row.get("operation_error"),
            "retryable": expired or row.get("operation_retryable", False),
        },
        "sandbox": public_sandbox(
            sandbox_row if sandbox_row is not None else row,
            collab_mode=collab_mode,
            desktop_entitled=desktop_entitled,
        ),
    }


def public_sandbox(row, *, collab_mode=None, desktop_entitled: bool | None = None):
    """Profile, owner settings and Feature policy for client entry points.

    ``profile`` is the bound computer's; a workspace without a live binding is
    shown with the Profile its next computer receives. ``next_profile`` differs
    from ``profile`` when the owner changed the install choice, which applies
    only when the next computer is created (unless applied immediately).
    """
    choices = dict(row.get("sandbox_settings") or {})
    override = collab_mode if collab_mode is not None else row.get("agent_collab_mode")
    effective_mode = get_agent_collaboration_router().resolve(project_override=override).mode
    choices["isolated_agent_sandboxes"] = effective_mode == "fly_host_export"
    binding = row.get("binding") if row.get("state") != "retired" else None
    try:
        upcoming = (
            PROFILES[PERSONAL_AGENT_PROFILE]
            if row.get("workbench_kind") == PERSONAL_AGENT_PROFILE
            else settings_profile(choices)
        )
        current = binding_profile(binding) if binding else upcoming
    except ValueError:
        # A Profile unknown to this deployment offers no Feature entry points.
        out = {
            "profile": (binding or {}).get("profile"),
            "next_profile": None,
            "settings": choices,
            "features": [],
        }
        if desktop_entitled is not None:
            out["desktop_entitled"] = bool(desktop_entitled)
        return out
    entitled = (lambda _key: bool(desktop_entitled)) if desktop_entitled is not None else None
    out = {
        "profile": current.id,
        "next_profile": upcoming.id,
        "settings": choices,
        "features": resolve_features(current, choices, entitled=entitled),
    }
    if desktop_entitled is not None:
        out["desktop_entitled"] = bool(desktop_entitled)
    return out


router = APIRouter(prefix="/api/v1/projects/{project_id}/workbench", tags=["workbench"])


@asynccontextmanager
async def _opening(stage, project_id):
    """Every way an opening stops reaches the caller with a code, and is counted."""
    try:
        yield
    except Exception as exc:
        failure = exc if isinstance(exc, WorkspaceError) else opening_failure(exc)
        # An error with its own HTTP contract (billing, auth) keeps it; only an
        # unclassified one is a server error.
        source = failure if failure is not None else exc
        status = getattr(source, "status_code", 500)
        detail = getattr(source, "detail", None)
        detail = detail if isinstance(detail, dict) else {}
        logger.warning(
            "workbench_open_failed",
            extra={
                "workbench_open": {
                    "stage": stage,
                    "project_id": project_id,
                    "code": detail.get("code") or ("unclassified" if status >= 500 else None),
                    "status": status,
                    "retryable": detail.get("retryable"),
                    "error_type": type(exc).__name__,
                    "request_id": request_id_var.get(),
                }
            },
        )
        if failure is None or failure is exc:
            if (
                isinstance(exc, WorkspaceError)
                and stage.startswith("personal_agent")
                and isinstance(exc.detail, dict)
                and "stage" not in exc.detail
            ):
                raise WorkspaceError(exc.status_code, {**exc.detail, "stage": stage}) from exc
            raise
        if (
            isinstance(failure, WorkspaceError)
            and stage.startswith("personal_agent")
            and isinstance(failure.detail, dict)
            and "stage" not in failure.detail
        ):
            raise WorkspaceError(failure.status_code, {**failure.detail, "stage": stage}) from exc
        raise failure from exc


class FileOperation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(max_length=4096)
    content_base64: str = Field(max_length=12 * 1024 * 1024)
    expected_revision: str | None


async def _project_collab_mode(service, project_id):
    getter = getattr(service, "project_collab_mode", None)
    if not callable(getter):
        return None
    return await getter(project_id)


async def _desktop_entitled(service, user_id, project_id):
    getter = getattr(service, "desktop_entitled_for_project", None)
    if not callable(getter):
        return None
    return await getter(user_id, project_id)


async def _personal_agent_sandbox(service, user_id, project_id):
    getter = getattr(service, "personal_agent_sandbox_row", None)
    if not callable(getter):
        return None
    return await getter(user_id, project_id)


@router.get("")
async def status(
    project_id: str,
    response: Response,
    wait_seconds: int = Query(default=0, ge=0, le=20),
    since_phase: str | None = Query(default=None, max_length=32),
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    response.headers["Cache-Control"] = "no-store"
    status_kwargs = {"wait_seconds": wait_seconds}
    if since_phase is not None:
        status_kwargs["since_phase"] = since_phase
    async with _opening("status", project_id):
        row, root = await service.opening.status(user.user_id, project_id, **status_kwargs)
    collab_mode = await _project_collab_mode(service, project_id) if row is not None else None
    desktop_entitled = (
        await _desktop_entitled(service, user.user_id, project_id) if row is not None else None
    )
    sandbox_row = (
        await _personal_agent_sandbox(service, user.user_id, project_id)
        if row is not None
        else None
    )
    return {
        "workspace": public_workbench(
            row,
            collab_mode=collab_mode,
            desktop_entitled=desktop_entitled,
            sandbox_row=sandbox_row,
        ),
        **(root or {}),
    }


@router.post("")
async def open_workspace(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    async with _opening("open", project_id):
        row = await service.request_open(user.user_id, project_id)
    collab_mode = await _project_collab_mode(service, project_id) if row is not None else None
    desktop_entitled = (
        await _desktop_entitled(service, user.user_id, project_id) if row is not None else None
    )
    sandbox_row = (
        await _personal_agent_sandbox(service, user.user_id, project_id)
        if row is not None
        else None
    )
    # If the caller already provisioned a Personal Agent VM and it is asleep
    # (paused), waking the workspace ("Wake it") also enqueues waking their
    # Personal Agent VM without eagerly creating one for file-only projects.
    if (
        isinstance(sandbox_row, dict)
        and sandbox_row.get("id")
        and sandbox_row.get("state") == "paused"
        and not sandbox_row.get("open_requested")
    ):
        open_personal = getattr(service, "open_personal_agent", None)
        if callable(open_personal):
            with suppress(Exception):
                sandbox_row = await open_personal(user.user_id, project_id)
    response.status_code = 200 if row["state"] == "running" else 202
    return public_workbench(
        row,
        collab_mode=collab_mode,
        desktop_entitled=desktop_entitled,
        sandbox_row=sandbox_row,
    )


@router.get("/files")
async def list_files(
    project_id: str,
    generation: UUID,
    path: str = Query(default="", max_length=4096),
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    return await service.file_operation(
        user.user_id, project_id, str(generation), {"action": "list", "path": path}
    )


@router.get("/file")
async def read_file(
    project_id: str,
    generation: UUID,
    path: str = Query(max_length=4096),
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    return await service.file_operation(
        user.user_id, project_id, str(generation), {"action": "read", "path": path}
    )


@router.put("/file")
async def write_file(
    project_id: str,
    generation: UUID,
    body: FileOperation,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    return await service.file_operation(
        user.user_id, project_id, str(generation), {"action": "write", **body.model_dump()}
    )


class DirectoryOperation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["mkdir", "move", "remove"]
    path: str = Field(min_length=1, max_length=4096)
    destination: str | None = Field(default=None, max_length=4096)


@router.post("/files")
async def change_files(
    project_id: str,
    generation: UUID,
    body: DirectoryOperation,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    return await service.file_operation(
        user.user_id, project_id, str(generation), body.model_dump()
    )


@router.get("/events")
async def events(
    project_id: str,
    generation: UUID,
    request: Request,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    await service.bound(user.user_id, project_id, str(generation))

    async def stream():
        events = service.events(user.user_id, project_id, str(generation))
        try:
            async for value in events:
                if await request.is_disconnected():
                    return
                yield (
                    ": keepalive\n\n"
                    if value is None
                    else "event: change\ndata: " + json.dumps(value) + "\n\n"
                )
        except (HTTPException, WorkspaceError):
            yield "event: unavailable\ndata: {}\n\n"
        except ConnectionError:
            yield 'event: unavailable\ndata: {"retryable":true}\n\n'
        finally:
            await events.aclose()

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


class WorkspaceGitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation: UUID


class WorkspaceSyncRequest(WorkspaceGitRequest):
    source_ref: str | None = Field(default=None, max_length=1024)


async def _bound_workspace(service, user, project_id, request):
    row, _ = await service.bound(user.user_id, project_id, str(request.generation), write=True)
    return row


@router.post("/sync")
async def sync_workspace(
    project_id: str,
    request: WorkspaceSyncRequest,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Bring the Project's branch, or an Agent's branch, into the Workspace."""
    row = await _bound_workspace(service, user, project_id, request)
    return await service.git.sync(row, request.source_ref)


@router.post("/sync/finish")
async def finish_sync(
    project_id: str,
    request: WorkspaceGitRequest,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    row = await _bound_workspace(service, user, project_id, request)
    return await service.git.finish(row)


@router.post("/sync/abort")
async def abort_sync(
    project_id: str,
    request: WorkspaceGitRequest,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    row = await _bound_workspace(service, user, project_id, request)
    return await service.git.abort(row)


@router.post("/publish")
async def publish_workspace(
    project_id: str,
    request: WorkspaceGitRequest,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Save the Workspace's work and move the Project's branch to it."""
    row = await _bound_workspace(service, user, project_id, request)
    return await service.git.publish(row)


class SandboxSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    desktop: bool | None = None
    screen_stream: bool | None = None
    isolated_agent_sandboxes: bool | None = None
    apply_now: bool | None = None


@router.put("/sandbox")
async def set_sandbox_settings(
    project_id: str,
    request: SandboxSettings,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """The owner's choices for this project's Cloud Computer."""
    payload = request.model_dump(exclude_none=True)
    apply_now = bool(payload.pop("apply_now", False))
    if apply_now:
        row = await service.set_sandbox_settings(
            user.user_id, project_id, payload, apply_now=True
        )
    else:
        row = await service.set_sandbox_settings(user.user_id, project_id, payload)
    desktop_entitled = await _desktop_entitled(service, user.user_id, project_id)
    return public_sandbox(row, desktop_entitled=desktop_entitled)


def _screen(app, service):
    screen = getattr(app.state, "workspace_screen", None)
    if screen is None or screen.service is not service:
        screen = app.state.workspace_screen = WorkspaceScreen(service)
    return screen


def _client_geo_hints(headers) -> tuple[str | None, str | None]:
    country = (
        headers.get("cf-ipcountry")
        or headers.get("x-vercel-ip-country")
        or headers.get("x-client-country")
    )
    region = headers.get("x-puppyone-region") or headers.get("fly-region")
    return country, region


@router.post("/screen/session")
async def screen_session(
    project_id: str,
    request: Request,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """A one-time ticket for the screen WebSocket; it is never a session token."""
    response.headers["Cache-Control"] = "no-store"
    country, region = _client_geo_hints(request.headers)
    return await _screen(request.app, service).session(
        user.user_id,
        project_id,
        client_country=country,
        client_region=region,
    )


@router.websocket("/screen/stream")
async def screen_stream(websocket: WebSocket, project_id: str):
    """Bridge the Cloud Computer's screen. Authority comes only from the ticket
    in the subprotocol header; failures close before accepting the upgrade."""
    service = getattr(websocket.app.state, "workbench_service", None)
    if service is None:
        from src.platform.access.composition import build_workbench_service

        service = websocket.app.state.workbench_service = build_workbench_service()
    screen = _screen(websocket.app, service)
    ticket = ticket_from_protocols(websocket.headers.get("sec-websocket-protocol", ""))
    try:
        if not ticket:
            raise PermissionError("screen_ticket_missing")
        row, context = await screen.admit(project_id, ticket)
    except (PermissionError, WorkspaceError) as exc:
        logger.info("workspace_screen_refused", extra={"reason": type(exc).__name__})
        await websocket.close(code=1008)
        return
    await websocket.accept(subprotocol=SUBPROTOCOL)
    try:
        await screen.bridge(websocket, row, context, endings=(WebSocketDisconnect,))
    except WebSocketDisconnect:
        return
    except Exception:
        logger.exception("workspace_screen_failed")
        with suppress(Exception):
            await websocket.close(code=1011)
        return
    with suppress(Exception):
        await websocket.close(code=1000)


@router.websocket("/screen/signal")
async def screen_signal(websocket: WebSocket, project_id: str):
    """WebRTC SDP/ICE signaling relay for the Cloud Computer screen.

    Authority comes solely from the single-use ticket in the subprotocol header.
    Zero video frames traverse this server; media flows peer-to-peer or through
    the regional TURN edge once ICE completes.
    """
    service = getattr(websocket.app.state, "workbench_service", None)
    if service is None:
        from src.platform.access.composition import build_workbench_service

        service = websocket.app.state.workbench_service = build_workbench_service()
    screen = _screen(websocket.app, service)
    ticket = ticket_from_protocols(websocket.headers.get("sec-websocket-protocol", ""))
    try:
        if not ticket:
            raise PermissionError("screen_ticket_missing")
        row, context = await screen.admit(project_id, ticket, service_name="screen_signal")
    except (PermissionError, WorkspaceError) as exc:
        logger.info("workspace_screen_signal_refused", extra={"reason": type(exc).__name__})
        await websocket.close(code=1008)
        return
    await websocket.accept(subprotocol=SIGNAL_SUBPROTOCOL)
    country, region = _client_geo_hints(websocket.headers)
    try:
        await screen.signal(
            websocket,
            row,
            context,
            client_country=country,
            client_region=region,
            endings=(WebSocketDisconnect,),
        )
    except WebSocketDisconnect:
        return
    except Exception:
        logger.exception("workspace_screen_signal_failed")
        with suppress(Exception):
            await websocket.close(code=1011)
        return
    with suppress(Exception):
        await websocket.close(code=1000)


def public_personal_agent(row):
    if row is None:
        return None
    base = public_workbench(row)
    return {
        **base,
        "user_id": row.get("user_id"),
        "workbench_kind": row.get("workbench_kind", "personal_agent"),
        "host_workbench_id": row.get("host_workbench_id"),
        "collaboration_mode": row.get("collaboration_mode"),
        "internet_access": bool(row.get("internet_access", False)),
    }


class PersonalAgentAuthStartRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    method: Literal["loopback", "device_code"] | None = None


class PersonalAgentAuthCallbackRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: str = Field(min_length=1, max_length=128)
    callback_url: str | None = Field(default=None, max_length=4096)
    code: str | None = Field(default=None, max_length=1024)


class PersonalAgentRunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: Literal["claude", "codex", "opencode", "pi"]
    prompt: str = Field(min_length=1, max_length=200_000)
    model: str | None = Field(default=None, max_length=128)
    reasoning_effort: Literal["low", "medium", "high", "xhigh", "max"] | None = None
    cwd: str | None = Field(default=None, max_length=4096)
    session_id: str | None = Field(default=None, max_length=128)
    run_id: str | None = Field(default=None, max_length=128)


@router.get("/personal-agent")
def personal_agent_status(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Zero-allocation status of the caller's own Personal BYO Agent VM in this Project."""
    response.headers["Cache-Control"] = "no-store"
    row = service.personal_agent_status(user.user_id, project_id)
    return {"personal_agent": public_personal_agent(row)}


@router.post("/personal-agent/open")
async def open_personal_agent(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Lazily provision and wake the caller's own Personal BYO Agent VM mounted onto /workspace/repo."""
    response.headers["Cache-Control"] = "no-store"
    async with _opening("personal_agent_open", project_id):
        row = await service.open_personal_agent(user.user_id, project_id)
    response.status_code = 200 if row.get("state") == "running" else 202
    return {"personal_agent": public_personal_agent(row)}


@router.get("/personal-agent/agents")
async def discover_personal_agents(
    project_id: str,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Discover installed BYO CLIs and auth state strictly inside the caller's Personal Agent VM."""
    response.headers["Cache-Control"] = "no-store"
    return await service.personal_agent_control(user.user_id, project_id, "agent-discover")


@router.get("/personal-agent/agents/{agent_id}")
async def inspect_personal_agent(
    project_id: str,
    agent_id: Literal["claude", "codex", "opencode", "pi"],
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Inspect models, modes, and auth state of one CLI inside the caller's Personal Agent VM."""
    response.headers["Cache-Control"] = "no-store"
    return await service.personal_agent_control(
        user.user_id, project_id, "agent-inspect", {"agent_id": agent_id}
    )


@router.post("/personal-agent/agents/{agent_id}/install")
async def install_personal_agent_cli(
    project_id: str,
    agent_id: Literal["claude", "codex", "opencode", "pi"],
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Install or upgrade an allowlisted BYO CLI into the caller's persistent /home/node/.local."""
    return await service.personal_agent_control(
        user.user_id,
        project_id,
        "agent-install",
        {"agent_id": agent_id},
        timeout_seconds=360.0,
    )


@router.post("/personal-agent/agents/{agent_id}/auth/start")
async def start_personal_agent_auth(
    project_id: str,
    agent_id: Literal["claude", "codex", "opencode", "pi"],
    response: Response,
    body: PersonalAgentAuthStartRequest | None = None,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Start a headless PKCE or RFC 8628 device-code OAuth login inside the caller's Personal Agent VM."""
    response.headers["Cache-Control"] = "no-store"
    payload: dict = {"agent_id": agent_id}
    if body is not None and body.method:
        payload["method"] = body.method
    return await service.personal_agent_control(
        user.user_id, project_id, "agent-auth-start", payload
    )


@router.get("/personal-agent/agents/{agent_id}/auth/status")
async def poll_personal_agent_auth(
    project_id: str,
    agent_id: Literal["claude", "codex", "opencode", "pi"],
    response: Response,
    session_id: str = Query(min_length=1, max_length=128),
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Poll status of an in-flight OAuth (e.g. device-code) login inside the caller's Personal Agent VM."""
    response.headers["Cache-Control"] = "no-store"
    return await service.personal_agent_control(
        user.user_id,
        project_id,
        "agent-auth-status",
        {"agent_id": agent_id, "session_id": session_id},
    )


@router.post("/personal-agent/agents/{agent_id}/auth/callback")
async def complete_personal_agent_auth(
    project_id: str,
    agent_id: Literal["claude", "codex", "opencode", "pi"],
    body: PersonalAgentAuthCallbackRequest,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Relay loopback OAuth callback or paste code into the caller's Personal Agent VM."""
    response.headers["Cache-Control"] = "no-store"
    return await service.personal_agent_control(
        user.user_id,
        project_id,
        "agent-auth-callback",
        {"agent_id": agent_id, **body.model_dump(exclude_none=True)},
    )


@router.post("/personal-agent/agents/{agent_id}/auth/logout")
async def logout_personal_agent_auth(
    project_id: str,
    agent_id: Literal["claude", "codex", "opencode", "pi"],
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Sign out and remove credentials for one CLI strictly inside the caller's Personal Agent VM."""
    response.headers["Cache-Control"] = "no-store"
    return await service.personal_agent_control(
        user.user_id,
        project_id,
        "agent-auth-logout",
        {"agent_id": agent_id},
    )


@router.post("/personal-agent/runs")
async def run_personal_agent_turn(
    project_id: str,
    body: PersonalAgentRunRequest,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Execute one BYO CLI turn strictly inside the caller's own Personal Agent VM.

    Even when continuing a project-shared chat thread (session_id), execution
    always routes to the sender's own Personal Agent VM — never another member's.
    """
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
    result = await service.personal_agent_control(
        user.user_id,
        project_id,
        "agent-run",
        payload,
        timeout_seconds=1800.0,
    )
    return {**result, "sender_user_id": user.user_id}


@router.post("/personal-agent/runs/{run_id}/stop")
async def stop_personal_agent_run(
    project_id: str,
    run_id: str,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Stop an active BYO CLI run inside the caller's own Personal Agent VM."""
    return await service.personal_agent_control(
        user.user_id, project_id, "agent-stop", {"run_id": run_id}
    )


def _personal_agent_exec(app, service):
    bridge = getattr(app.state, "personal_agent_exec", None)
    if bridge is None or bridge.service is not service:
        bridge = app.state.personal_agent_exec = PersonalAgentExecBridge(service)
    return bridge


@router.post("/personal-agent/exec/ticket")
async def issue_personal_agent_exec_ticket(
    project_id: str,
    request: Request,
    response: Response,
    user=Depends(get_current_user),
    service=Depends(get_workbench_service),
):
    """Issue a single-use ticket for the caller's Personal Agent VM thin execd WebSocket."""
    response.headers["Cache-Control"] = "no-store"
    return await _personal_agent_exec(request.app, service).issue_ticket(
        user.user_id, project_id
    )


@router.websocket("/personal-agent/exec/stream")
async def personal_agent_exec_stream(websocket: WebSocket, project_id: str):
    """Bidirectional NDJSON bridge to the caller's Personal Agent VM thin `execd`."""
    service = getattr(websocket.app.state, "workbench_service", None)
    if service is None:
        from src.platform.access.composition import build_workbench_service

        service = websocket.app.state.workbench_service = build_workbench_service()
    bridge = _personal_agent_exec(websocket.app, service)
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


def workspace_error_handler(request, error: WorkspaceError):
    """Preserve the existing HTTP error contract at the adapter boundary."""
    from src.exception_handler import http_exception_handler

    return http_exception_handler(request, HTTPException(error.status_code, error.detail))
