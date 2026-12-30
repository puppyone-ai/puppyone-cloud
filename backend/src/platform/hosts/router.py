"""Authenticated human API for the owner's devices and registered folders.

The Cloud keeps the inventory (devices, folders, capabilities) and admits each
connection; folder content is reached only inside an SSH session that ends on
the device, through a byte tunnel (``tunnel.py``): the client gets a short
certificate here and the host verifies it. Device sockets are served by the
``device_gateway`` role (see ``routing.py``), or in-process in development.
"""

import asyncio
import json
from datetime import datetime
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, WebSocket
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.auth.dependencies import get_current_user
from src.platform.auth.models import CurrentUser

from .chat_history import get_owner_chat_session_events, list_owner_chat_sessions
from .connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    HostConnectionAuth,
)
from .gateway import HostGateway
from .mobile_push import MobilePushRegistration, register_push
from .rollout import disabled_for, project_catalog
from .routing import ForwardingRoute, LocalRoute, forward_websocket
from .service import HostService
from .socket_auth import is_person
from .ssh_authority import device_host_key, host_ssh_authority
from .status_events import HostStatusBroadcaster, get_status_broadcaster
from .tunnel import serve_tunnel

SSE_HEARTBEAT_SECONDS = 20.0


def require_host_devices_enabled():
    if not settings.HOST_DEVICES_ENABLED:
        raise HTTPException(404, "Not found")


def session_of(user) -> str | None:
    """The sign-in session behind a person's token (None for tokens that carry none)."""
    return getattr(user, "session_id", None)


def get_person(user: CurrentUser = Depends(get_current_user)) -> CurrentUser:
    """Hosts serve a person's own sign-in only: never an anonymous session, and never a
    runtime credential (Agent, Sandbox, MCP, CLI) or PuppyOne's own cloud Agents."""
    if not is_person(user):
        raise HTTPException(403, {"code": "person_required"})
    return user


router = APIRouter(prefix="/api/v1/hosts", tags=["hosts"],
                   dependencies=[Depends(require_host_devices_enabled)])


class MachineProof(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: UUID
    previous_key: str = Field(min_length=44, max_length=44)
    signature: str = Field(min_length=88, max_length=88)
    successor_signature: str = Field(min_length=88, max_length=88)
    timestamp: int = Field(ge=0, le=2**40)


class DeviceIdentityProof(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: UUID
    identity_key: str = Field(min_length=44, max_length=44)
    timestamp: int = Field(ge=0, le=2**40)
    signature: str = Field(min_length=88, max_length=88)
    identity_signature: str = Field(min_length=88, max_length=88)


class DeviceRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    public_key: str = Field(min_length=40, max_length=64)
    name: str = Field(min_length=1, max_length=120)
    platform: Literal["darwin", "win32", "linux"]
    refresh: MachineProof | None = None
    identity: DeviceIdentityProof | None = None


class ClientRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    public_key: str = Field(min_length=44, max_length=44)
    name: str = Field(min_length=1, max_length=120)
    platform: Literal["darwin", "win32", "linux", "ios", "android"]
    timestamp: int = Field(ge=0, le=2**40)
    signature: str = Field(min_length=88, max_length=88)

class DeviceChallengeRequest(BaseModel):
    """Signed by the device key over owner, device and time; no human JWT."""
    model_config = ConfigDict(extra="forbid")
    owner: UUID
    timestamp: int = Field(ge=0, le=2**40)
    signature: str = Field(min_length=86, max_length=128)


class HostSshCertificateRequest(BaseModel):
    """The client's own SSH key; the certificate lets it log in to this device's host service."""
    model_config = ConfigDict(extra="forbid")
    public_key: str = Field(min_length=60, max_length=200)
    exec_folder_id: UUID | None = None
    read_folder_id: UUID | None = None
    exec_grant: UUID | None = None
    apps: Literal["v1"] | None = None

    @model_validator(mode="after")
    def one_scope(self):
        if sum(map(bool, (self.exec_folder_id, self.read_folder_id, self.exec_grant, self.apps))) > 1:
            raise ValueError("At most one restricted scope is allowed")
        return self

    def proof_target(self, device: UUID) -> str:
        if self.apps:
            return f"apps-v1:{device}:{self.public_key}"
        if self.exec_grant:
            return f"device-exec-v1:{device}:{self.exec_grant}:{self.public_key}"
        if self.read_folder_id:
            return f"read-v1:{device}:{self.read_folder_id}:{self.public_key}"
        if self.exec_folder_id:
            return f"exec-v1:{device}:{self.exec_folder_id}:{self.public_key}"
        return str(device)


class AttachmentChange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    kind: Literal["phone", "tablet"]
    adapter: Literal["apple_mirroring", "adb"]
    name: str = Field(min_length=1, max_length=80, pattern=r"^[^\x00-\x1f\x7f]+$")
    action: Literal["add", "remove"]
    timestamp: int
    signature: str = Field(max_length=128)


class FolderRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    folder_id: UUID  # client-chosen: a lost response retries the same identity
    name: str = Field(min_length=1, max_length=120)
    writable: bool = False
    # Only the signing desktop can request this, never a remote path.
    personal_home: Literal["initial", "selected"] | None = None
    timestamp: int | None = Field(default=None, ge=0, le=2**40)
    signature: str | None = Field(default=None, min_length=86, max_length=128)


class HostFolderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=120)
    writable: bool
    expected_revision: int = Field(ge=1)
    # Running things in the folder; each also needs writable and the host's own consent.
    terminal: bool = False
    git: bool = False
    agent: bool = False


SessionStatusState = Literal["running", "needs_approval", "needs_answer", "finished", "failed", "closed"]
ActiveSessionStatusState = Literal["running", "needs_approval", "needs_answer", "finished", "failed"]


class SessionStatusReport(BaseModel):
    """Opaque session status transition reported by Machine A's Window.

    Never accepts titles, filesystem paths, prompts, or conversation content.
    """

    model_config = ConfigDict(extra="forbid")
    folder_id: UUID
    session_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9:._-]+$")
    state: SessionStatusState
    generation: int = Field(default=0, ge=0)
    revision: int = Field(ge=0)
    occurred_at: datetime


class SessionStatusSnapshotEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    folder_id: UUID
    session_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9:._-]+$")
    state: ActiveSessionStatusState
    generation: int = Field(default=0, ge=0)
    revision: int = Field(ge=0)
    occurred_at: datetime


class SessionStatusSnapshotRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    complete: bool
    sessions: list[SessionStatusSnapshotEntry] = Field(default_factory=list, max_length=512)


class WindowHeartbeatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease_seconds: int = Field(default=30, ge=5, le=120)


def get_host_service() -> HostService:
    return HostService()


def get_signed_in_person(user: CurrentUser = Depends(get_person),
                         service: HostService = Depends(get_host_service)) -> CurrentUser:
    """A person whose sign-in session has not been retired by removing a computer it acted as.

    Managing computers and folders is refused to such a session (``session_revoked``) until
    that computer signs in again, so a removed computer cannot remove or rename the others."""
    service.admit_session(user.user_id, session_of(user))
    return user


def get_connection_auth() -> HostConnectionAuth:
    return HostConnectionAuth()


_gateway: HostGateway | None = None
_forwarding: ForwardingRoute | None = None


def forwarding() -> bool:
    return bool(settings.HOST_GATEWAY_INTERNAL_URL)


def get_gateway() -> HostGateway:
    global _gateway
    if _gateway is None:
        _gateway = HostGateway()
    return _gateway


def get_route() -> LocalRoute | ForwardingRoute:
    global _forwarding
    if not forwarding():
        return LocalRoute(get_gateway())
    if _forwarding is None:
        _forwarding = ForwardingRoute(settings.HOST_GATEWAY_INTERNAL_URL,
                                      settings.HOST_GATEWAY_INTERNAL_SECRET)
    return _forwarding


def get_file_route(gateway: HostGateway = Depends(get_gateway)) -> LocalRoute | ForwardingRoute:
    return get_route() if forwarding() else LocalRoute(gateway)


@router.websocket("/devices/{device_id}/connect")
async def connect_device(websocket: WebSocket, device_id: UUID):
    # This path has no human JWT: the owner-bound, one-use challenge and
    # signature are verified before any file request can be delivered. When a
    # device_gateway is deployed, API workers only carry the socket to it.
    if not settings.HOST_DEVICES_ENABLED:
        await websocket.close(code=4003)
        return
    if forwarding():
        await forward_websocket(websocket, f"/api/v1/hosts/devices/{device_id}/connect")
        return
    await get_gateway().connected(device_id, websocket)


@router.websocket("/devices/{device_id}/screen")
async def device_screen(websocket: WebSocket, device_id: UUID):
    if not settings.HOST_DEVICES_ENABLED:
        await websocket.close(code=4003)
        return
    if forwarding():
        await forward_websocket(websocket, f"/api/v1/hosts/devices/{device_id}/screen")
        return
    from src.platform.auth.dependencies import get_auth_service
    from .screen import serve_screen
    await serve_screen(get_gateway(), websocket, device_id, get_auth_service().get_current_user)


@router.websocket("/devices/{device_id}/apps")
async def apps(websocket: WebSocket, device_id: UUID):
    if not settings.HOST_DEVICES_ENABLED:
        await websocket.close(code=4003)
        return
    if forwarding():
        await forward_websocket(websocket, f"/api/v1/hosts/devices/{device_id}/apps")
        return
    from src.platform.auth.dependencies import get_auth_service
    await serve_tunnel(get_gateway(), websocket, device_id, get_auth_service().get_current_user, apps=True)


@router.websocket("/devices/{device_id}/tunnel")
async def device_exec(websocket: WebSocket, device_id: UUID):
    if not settings.HOST_DEVICES_ENABLED:
        await websocket.close(code=4003)
        return
    if forwarding():
        await forward_websocket(websocket, f"/api/v1/hosts/devices/{device_id}/tunnel")
        return
    from src.platform.auth.dependencies import get_auth_service
    await serve_tunnel(get_gateway(), websocket, device_id, get_auth_service().get_current_user, device_exec=True)


@router.websocket("/folders/{folder_id}/tunnel")
async def folder_tunnel(websocket: WebSocket, folder_id: UUID):
    # Bytes only: the SSH session inside ends on the host, encrypted end to end.
    if not settings.HOST_DEVICES_ENABLED:
        await websocket.close(code=4003)
        return
    if forwarding():
        await forward_websocket(websocket, f"/api/v1/hosts/folders/{folder_id}/tunnel")
        return
    from src.platform.auth.dependencies import get_auth_service

    await serve_tunnel(get_gateway(), websocket, folder_id, get_auth_service().get_current_user)


@router.get("/ssh-authority")
def ssh_authority():
    """The key hosts trust for SSH user certificates. Public by nature."""
    return {"keys": [host_ssh_authority().public_key()]}


@router.post("/devices/{device_id}/ssh-certificate")
def ssh_certificate(device_id: UUID, body: HostSshCertificateRequest, request: Request,
                    user: CurrentUser = Depends(get_person),
                    connection: HostConnectionAuth = Depends(get_connection_auth)):
    """A five-minute certificate for one of the owner's own active devices, and its host key.

    Also requires proof that the requesting computer itself is an active,
    non-revoked device of ``user`` (revoking B blocks B from issuing new certs).
    """
    caller = connection.verify_caller(
        user.user_id,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope="ssh-certificate",
        # A proof for a scoped request cannot be reused to mint a desktop
        # certificate or redirected to another folder or ephemeral key.
        target=body.proof_target(device_id),
        session_id=session_of(user),
    )
    try:
        record = connection.repository.command("host_device_key", p_owner=user.user_id, p_device=str(device_id))
    except Exception as exc:
        if getattr(exc, "code", "") == "42501":
            raise HTTPException(404, {"code": "device_unavailable"}) from exc
        raise HTTPException(503, {"code": "device_unavailable"}) from exc
    # Scoped CLI tickets can be checked here. Multiplexed desktop certificates
    # never encode a module; their channel permissions remain with the Host.
    disabled = disabled_for(user.user_id)
    if (
        ((body.exec_grant or body.exec_folder_id) and "exec" in disabled)
        or ((body.exec_folder_id or body.read_folder_id) and "files" in disabled)
        or (body.exec_folder_id and "terminal" in disabled)
    ):
        raise HTTPException(403, {"code": "not_allowed"})
    if body.apps:
        from .socket_auth import personal_pair
        if ("apps" in disabled or not isinstance(caller, UUID) or caller == device_id
                or not personal_pair(user.user_id, caller, device_id)):
            raise HTTPException(403, {"code": "not_allowed"})
    if body.exec_grant and _exec_grants(user.user_id, [str(device_id)]).get(str(device_id)) != str(body.exec_grant):
        raise HTTPException(403, {"code": "not_allowed"})
    issued = host_ssh_authority().issue(user.user_id, device_id, body.public_key,
                                        exec_folder_id=body.exec_folder_id,
                                        read_folder_id=body.read_folder_id, exec_grant=body.exec_grant,
                                        **({"apps_caller": caller} if body.apps else {}))
    return {**issued, "host_key": device_host_key(record["public_key"]),
            "gateway_url": settings.HOST_GATEWAY_PUBLIC_URL or None}


@router.post("/devices/{device_id}/device-challenge")
def device_challenge(device_id: UUID, body: DeviceChallengeRequest,
                     connection: HostConnectionAuth = Depends(get_connection_auth)):
    # A host keeps sharing with its own key while nobody is signed in on it. The
    # signature is checked against the registered key before anything is issued.
    issued = connection.issue_for_device(str(body.owner), device_id, body.timestamp, body.signature)
    return with_connect_url(issued, device_id)


def with_connect_url(issued: dict, device_id: UUID) -> dict:
    if settings.HOST_GATEWAY_PUBLIC_URL:
        issued["connect_url"] = (settings.HOST_GATEWAY_PUBLIC_URL.rstrip("/") +
                                 f"/api/v1/hosts/devices/{device_id}/connect")
    return issued


def _exec_grants(owner: str, registrations: list[str]) -> dict[str, str]:
    """One lookup per catalog, never infer access from a folder or a stale online flag."""
    if not registrations:
        return {}
    try:
        devices = [UUID(device) for device in registrations]
    except ValueError:
        return {}
    return get_route().exec_grants(str(owner), devices)


@router.post("/guests/{guest_id}/enrollment")
def issue_guest_enrollment(
    guest_id: UUID,
    response: Response,
    user: CurrentUser = Depends(get_signed_in_person),
    service: HostService = Depends(get_host_service),
):
    """Issue a short-lived personal device code for one explicitly selected Guest."""
    from .enrollment import HostEnrollments

    response.headers["Cache-Control"] = "no-store"
    return {"code": HostEnrollments(service.repository).issue_guest(user.user_id, guest_id)}


@router.get("")
def catalog(response: Response, user: CurrentUser = Depends(get_signed_in_person),
            service: HostService = Depends(get_host_service)):
    response.headers["Cache-Control"] = "no-store"
    # Where clients attach terminals: the device gateway when one is deployed.
    devices = [dict(row) for row in service.catalog(user.user_id)]
    personal = {str(d.get("registration_id") or d["id"]): d for d in devices
                if d.get("online") and d.get("state") == "active" and not d.get("managed_by")
                and not d.get("inbound_paused")}
    for key, grant in _exec_grants(user.user_id, list(personal)).items():
        if key in personal:
            personal[key]["exec_grant"] = grant
    return {"devices": project_catalog(devices, disabled_for(user.user_id)),
            "gateway_url": settings.HOST_GATEWAY_PUBLIC_URL.rstrip("/") or None}


@router.post("/clients", status_code=201)
def register_client(body: ClientRegistration, user: CurrentUser = Depends(get_person),
                    service: HostService = Depends(get_host_service)):
    """Register an outbound caller, not a computer or a listening endpoint."""
    return {"client_id": service.register_client(user.user_id, session_of(user), **body.model_dump())}

@router.get("/clients")
def list_clients(response: Response, user: CurrentUser = Depends(get_signed_in_person),
                 service: HostService = Depends(get_host_service)):
    response.headers["Cache-Control"] = "no-store"
    return {"clients": service.clients(user.user_id)}

@router.delete("/clients/{client_id}")
async def revoke_client(client_id: UUID, request: Request, user: CurrentUser = Depends(get_signed_in_person),
                        service: HostService = Depends(get_host_service),
                        connection: HostConnectionAuth = Depends(get_connection_auth),
                        route=Depends(get_file_route), broadcaster=Depends(get_status_broadcaster)):
    await run_blocking(connection.verify_caller, user.user_id, request.headers.get(CALLER_DEVICE_HEADER),
                       request.headers.get(CALLER_TIMESTAMP_HEADER), request.headers.get(CALLER_SIGNATURE_HEADER),
                       scope="revoke-client", target=str(client_id), session_id=session_of(user))
    revoked = await run_blocking(service.revoke_client, user.user_id, client_id, session_of(user))
    if revoked:
        await route.revoked(client_id)
        await broadcaster.revoke_device(str(client_id))
    return {"revoked": bool(revoked)}

@router.post("/devices", status_code=201)
def register_device(body: DeviceRegistration, user: CurrentUser = Depends(get_person),
                    service: HostService = Depends(get_host_service)):
    if body.identity is not None:
        if body.refresh is not None:
            raise HTTPException(400, "Use a separate request to rotate a registration key")
        registration = service.register_identity(
            user.user_id, body.public_key, body.name, body.platform,
            session_id=session_of(user), **body.identity.model_dump())
        return {"device_id": str(body.identity.device_id), "registration_id": registration}
    if body.refresh is not None:
        identity = service.refresh_device(user.user_id, body.public_key, body.name, body.platform,
                                          session_id=session_of(user), **body.refresh.model_dump())
    else:
        identity = service.register_device(user.user_id, body.public_key, body.name, body.platform,
                                           session_id=session_of(user))
    return {"device_id": identity}


@router.post("/devices/{device_id}/attachments")
def change_attachment(device_id: UUID, body: AttachmentChange,
                      user: CurrentUser = Depends(get_signed_in_person),
                      service: HostService = Depends(get_host_service)):
    if body.id.int == 0 or not body.name.strip():
        raise HTTPException(400, "Invalid attachment")
    return service.change_attachment(user.user_id, device_id, **body.model_dump())


@router.post("/devices/{device_id}/folders", status_code=201)
def register_folder(device_id: UUID, body: FolderRegistration,
                    user: CurrentUser = Depends(get_signed_in_person),
                    service: HostService = Depends(get_host_service)):
    if body.personal_home is not None:
        if not body.writable or body.name != "Home" or body.timestamp is None or body.signature is None:
            raise HTTPException(400, "Invalid personal home registration")
        return service.register_home(user.user_id, device_id, body.folder_id, body.personal_home,
                                     body.timestamp, body.signature)
    if body.signature is not None or body.timestamp is not None:
        raise HTTPException(400, "Unexpected folder proof")
    identity = service.register_folder(user.user_id, device_id, body.folder_id, body.name, body.writable)
    return {"folder_id": identity}


@router.patch("/devices/{device_id}/folders/{folder_id}")
def update_folder(device_id: UUID, folder_id: UUID, body: HostFolderUpdate,
                  user: CurrentUser = Depends(get_signed_in_person),
                  service: HostService = Depends(get_host_service)):
    return service.update_folder(user.user_id, device_id, folder_id, body.name, body.writable,
                                 body.expected_revision, terminal=body.terminal, git=body.git, agent=body.agent)


@router.delete("/devices/{device_id}")
async def revoke_device(device_id: UUID, user: CurrentUser = Depends(get_signed_in_person),
                        service: HostService = Depends(get_host_service), route=Depends(get_file_route),
                        broadcaster: HostStatusBroadcaster = Depends(get_status_broadcaster)):
    revoked = bool(await run_blocking(service.revoke_device, user.user_id, device_id))
    return await _finish_revocation(device_id, user, revoked, route, broadcaster)


@router.post("/devices/{device_id}/access/{action}")
async def change_device_access(
    device_id: UUID, action: Literal["pause", "resume", "revoke"], request: Request,
    user: CurrentUser = Depends(get_signed_in_person),
    service: HostService = Depends(get_host_service),
    connection: HostConnectionAuth = Depends(get_connection_auth),
    route=Depends(get_file_route),
    broadcaster: HostStatusBroadcaster = Depends(get_status_broadcaster),
):
    """Only the listener reports its own pause. Only a different device can revoke access."""
    caller = await run_blocking(
        connection.verify_caller, user.user_id, request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER), request.headers.get(CALLER_SIGNATURE_HEADER),
        scope=f"{action}-access", target=str(device_id),
        expected_device=None if action == "revoke" else device_id, session_id=session_of(user),
    )
    if action != "revoke":
        paused = await run_blocking(service.set_paused, user.user_id, device_id, action == "pause")
        return {"paused": paused}
    revoked = await run_blocking(service.revoke_access, user.user_id, device_id, caller, session_of(user))
    return await _finish_revocation(device_id, user, revoked, route, broadcaster)


async def _finish_revocation(device_id, user, revoked, route, broadcaster):
    if revoked:
        # New requests are already denied by the database; this closes both
        # inbound host sockets AND outbound client tunnels + SSE streams of the
        # revoked device immediately across replicas.
        await route.revoked(device_id)
        await broadcaster.revoke_device(str(device_id))
        await broadcaster.publish_device(user.user_id, str(device_id), online=False, window_online=False)
    return {"revoked": revoked}


@router.delete("/devices/{device_id}/folders/{folder_id}")
def remove_folder(device_id: UUID, folder_id: UUID, user: CurrentUser = Depends(get_signed_in_person),
                  service: HostService = Depends(get_host_service)):
    # Admission rechecks the folder on every request and every watch keepalive.
    return {"removed": bool(service.remove_folder(user.user_id, device_id, folder_id))}


@router.get("/devices/{device_id}/chat-history/sessions")
def list_device_chat_history_sessions(
    device_id: UUID,
    response: Response,
    workspace_root: str | None = None,
    provider_id: str | None = None,
    include_archived: bool = False,
    limit: int | None = None,
    offset: int = 0,
    user: CurrentUser = Depends(get_signed_in_person),
    service: HostService = Depends(get_host_service),
):
    """Owner-only, non-waking read of a device's cloud chat sessions (step 17g)."""
    response.headers["Cache-Control"] = "no-store"
    sessions = list_owner_chat_sessions(
        service.repository,
        user.user_id,
        device_id,
        workspace_root=workspace_root,
        provider_id=provider_id,
        include_archived=include_archived,
        limit=limit,
        offset=offset,
    )
    return {"sessions": sessions}


@router.get("/devices/{device_id}/chat-history/sessions/{session_id}/events")
def get_device_chat_history_session_events(
    device_id: UUID,
    session_id: str,
    response: Response,
    after: int = Query(0, ge=0),
    workspace_root: str | None = None,
    user: CurrentUser = Depends(get_signed_in_person),
    service: HostService = Depends(get_host_service),
):
    """Owner-only, non-waking incremental read of a session's chat events (step 17g)."""
    response.headers["Cache-Control"] = "no-store"
    return get_owner_chat_session_events(
        service.repository,
        user.user_id,
        device_id,
        session_id,
        after=after,
        workspace_root=workspace_root,
    )


@router.put("/mobile-push", status_code=204)
def update_mobile_push(
    body: MobilePushRegistration,
    user: CurrentUser = Depends(get_signed_in_person),
    service: HostService = Depends(get_host_service),
):
    """Register this installation, or remove it when both preferences are off."""
    register_push(service.repository, user.user_id, session_of(user), body, settings)
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.post("/devices/{device_id}/sessions/status")
async def report_session_status(
    device_id: UUID,
    body: SessionStatusReport,
    request: Request,
    user: CurrentUser = Depends(get_person),
    service: HostService = Depends(get_host_service),
    connection: HostConnectionAuth = Depends(get_connection_auth),
    broadcaster: HostStatusBroadcaster = Depends(get_status_broadcaster),
):
    await run_blocking(
        connection.verify_caller,
        user.user_id,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope="session-status",
        target=str(device_id),
        expected_device=device_id,
        session_id=session_of(user),
    )
    result = await run_blocking(
        service.report_session_status,
        user.user_id,
        device_id,
        body.folder_id,
        body.session_id,
        body.state,
        body.generation,
        body.revision,
        body.occurred_at.isoformat(),
    )
    if isinstance(result, dict) and result.get("applied"):
        await broadcaster.publish_status(user.user_id, {
            "device_id": str(result["device_id"]),
            "folder_id": str(result["folder_id"]),
            "session_id": result["session_id"],
            "state": result["state"],
            "generation": result["generation"],
            "revision": result["revision"],
            "occurred_at": result["occurred_at"],
        })
    return result


@router.put("/devices/{device_id}/sessions/snapshot")
async def report_session_snapshot(
    device_id: UUID,
    body: SessionStatusSnapshotRequest,
    request: Request,
    user: CurrentUser = Depends(get_person),
    service: HostService = Depends(get_host_service),
    connection: HostConnectionAuth = Depends(get_connection_auth),
    broadcaster: HostStatusBroadcaster = Depends(get_status_broadcaster),
):
    await run_blocking(
        connection.verify_caller,
        user.user_id,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope="session-snapshot",
        target=str(device_id),
        expected_device=device_id,
        session_id=session_of(user),
    )
    entries = [
        {
            "folder_id": str(entry.folder_id),
            "session_id": entry.session_id,
            "state": entry.state,
            "generation": entry.generation,
            "revision": entry.revision,
            "occurred_at": entry.occurred_at.isoformat(),
        }
        for entry in body.sessions
    ]
    result = await run_blocking(
        service.report_session_snapshot,
        user.user_id,
        device_id,
        entries,
        body.complete,
    )
    if isinstance(result, dict):
        for event in result.get("applied") or []:
            await broadcaster.publish_status(user.user_id, event)
        for event in result.get("removed") or []:
            await broadcaster.publish_status(user.user_id, event)
    return result


@router.put("/devices/{device_id}/window/heartbeat")
async def renew_window_heartbeat(
    device_id: UUID,
    request: Request,
    body: WindowHeartbeatRequest | None = None,
    user: CurrentUser = Depends(get_person),
    service: HostService = Depends(get_host_service),
    connection: HostConnectionAuth = Depends(get_connection_auth),
    broadcaster: HostStatusBroadcaster = Depends(get_status_broadcaster),
):
    await run_blocking(
        connection.verify_caller,
        user.user_id,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope="window-heartbeat",
        target=str(device_id),
        expected_device=device_id,
        session_id=session_of(user),
    )
    lease_seconds = body.lease_seconds if body is not None else 30
    result = await run_blocking(service.renew_window_lease, user.user_id, device_id, lease_seconds)
    if isinstance(result, dict) and not result.get("was_online"):
        await broadcaster.publish_device(
            user.user_id,
            str(device_id),
            online=bool(result.get("online")),
            window_online=True,
        )
    return result


@router.delete("/devices/{device_id}/window/heartbeat")
async def close_window_heartbeat(
    device_id: UUID,
    request: Request,
    user: CurrentUser = Depends(get_person),
    service: HostService = Depends(get_host_service),
    connection: HostConnectionAuth = Depends(get_connection_auth),
    broadcaster: HostStatusBroadcaster = Depends(get_status_broadcaster),
):
    await run_blocking(
        connection.verify_caller,
        user.user_id,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope="window-offline",
        target=str(device_id),
        expected_device=device_id,
        session_id=session_of(user),
    )
    result = await run_blocking(service.close_window_lease, user.user_id, device_id)
    if isinstance(result, dict):
        await broadcaster.publish_device(
            user.user_id,
            str(device_id),
            online=bool(result.get("online")),
            window_online=False,
        )
    return result


@router.get("/statuses")
def list_session_statuses(
    request: Request,
    response: Response,
    user: CurrentUser = Depends(get_person),
    service: HostService = Depends(get_host_service),
    connection: HostConnectionAuth = Depends(get_connection_auth),
):
    connection.verify_caller(
        user.user_id,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope="statuses",
        target="*",
        session_id=session_of(user),
    )
    response.headers["Cache-Control"] = "no-store"
    return {"devices": service.list_session_statuses(user.user_id)}


@router.get("/statuses/stream")
async def stream_host_events(
    request: Request,
    user: CurrentUser = Depends(get_person),
    connection: HostConnectionAuth = Depends(get_connection_auth),
    broadcaster: HostStatusBroadcaster = Depends(get_status_broadcaster),
):
    """Owner-scoped SSE stream pushing ``status`` and ``device`` events + keepalive."""
    caller_device = await run_blocking(
        connection.verify_caller,
        user.user_id,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope="statuses-stream",
        target="*",
        session_id=session_of(user),
    )

    async def sse():
        yield ": connected\n\n"
        stream = broadcaster.subscribe(user.user_id, client_device_id=str(caller_device))
        # A heartbeat must not cancel anext(): that closes the subscription.
        pending = asyncio.create_task(anext(stream))
        try:
            while not await request.is_disconnected():
                ready, _ = await asyncio.wait({pending}, timeout=SSE_HEARTBEAT_SECONDS)
                if not ready:
                    yield ": keepalive\n\n"
                    continue
                try:
                    event = pending.result()
                except StopAsyncIteration:
                    return
                yield f"event: {event['event']}\ndata: {json.dumps(event['data'])}\n\n"
                pending = asyncio.create_task(anext(stream))
        finally:
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
            await stream.aclose()

    return StreamingResponse(
        sse(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


# A cloud computer's chat records: device-signed, no person signed in.
from .chat_records import router as chat_records_router  # noqa: E402

router.include_router(chat_records_router)

# A cloud computer's Host asks for its own model token: device-signed.
from .model_token import router as model_token_router  # noqa: E402

router.include_router(model_token_router)

# A new cloud computer's Host enrolls with its one-time code: no person, no device key yet.
from .enrollment import router as enrollment_router  # noqa: E402

router.include_router(enrollment_router)

# A cloud computer's Host publishes workspace changes to Git: device-signed.
from .publish import router as publish_router  # noqa: E402

router.include_router(publish_router)
