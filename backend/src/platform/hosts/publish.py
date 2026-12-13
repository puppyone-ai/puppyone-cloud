"""A cloud computer's Host publishes its workspace changes to Git (step 15c).

When the built-in Agent runs its ``publish_to_git`` tool (after explicit user
approval over Host Channel 1), a cloud computer's headless Host signs this
request with its device key (scope ``workspace-publish``) and names its owner
in ``X-PuppyOne-Device-Owner``. The actual Git publication runs through the
installed composition handler (:func:`register_device_publisher`), which reuses
``WorkspaceGit.publish`` (ProjectWriteLease + RefTransactionService CAS) while
keeping ``hosts`` decoupled from ``workspace``.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .connection_auth import HostConnectionAuth
from .device_requests import get_device_auth, verify_device_request

PUBLISH_SCOPE = "workspace-publish"

DevicePublisher = Callable[[str, UUID, str | None], Awaitable[dict]]
_publisher: DevicePublisher | None = None

router = APIRouter(prefix="/devices/{device_id}", tags=["hosts"])


class DevicePublishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message: str | None = Field(default=None, max_length=500)


def register_device_publisher(publisher: DevicePublisher | None) -> DevicePublisher | None:
    """Install (or restore) the composition-root handler that publishes a device's workspace."""
    global _publisher
    previous = _publisher
    _publisher = publisher
    return previous


@router.post("/publish")
async def publish_device_workspace(
    device_id: UUID,
    request: Request,
    response: Response,
    body: DevicePublishRequest | None = None,
    connection: HostConnectionAuth = Depends(get_device_auth),
):
    owner = await verify_device_request(device_id, request, connection, PUBLISH_SCOPE)
    response.headers["Cache-Control"] = "no-store"
    publisher = _publisher
    if publisher is None:
        raise HTTPException(503, {"code": "host_publish_unavailable"})
    message = body.message if body is not None else None
    return await publisher(owner, device_id, message)
