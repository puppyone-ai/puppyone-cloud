"""A cloud computer's Host asks for its own model token.

No person is signed in on a cloud computer, so its Host signs the request
with its device key (scope ``model-token``). The token (``managed_ai.model_tokens``)
bills the device's owner and names the device, and this module answers, for
every completion it is used for, whether that device is still active: a
removed computer's tokens stop at once.
"""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from src.config import settings
from src.platform.managed_ai import model_tokens

from .connection_auth import HostConnectionAuth
from .device_requests import get_device_auth, get_repository, verify_device_request
from .repository import HostRepository

MODEL_TOKEN_SCOPE = "model-token"

router = APIRouter(prefix="/devices/{device_id}", tags=["hosts"])


def require_model_tokens():
    if not settings.MANAGED_AI_ENABLED or not model_tokens.enabled():
        raise HTTPException(404, "Model tokens are not enabled")


@router.post("/model-token", dependencies=[Depends(require_model_tokens)])
async def issue_model_token(
    device_id: UUID,
    request: Request,
    response: Response,
    connection: HostConnectionAuth = Depends(get_device_auth),
):
    owner = await verify_device_request(device_id, request, connection, MODEL_TOKEN_SCOPE)
    response.headers["Cache-Control"] = "no-store"
    return model_tokens.mint(owner, device=str(device_id))


def device_active(owner: str, device: str, repository: HostRepository | None = None) -> bool:
    """Whether ``device`` is an active device of ``owner`` (``host_caller_key`` refuses any other)."""
    try:
        (repository or get_repository()).command(
            "host_caller_key", p_owner=owner, p_device=device, p_session=None)
    except Exception:
        return False
    return True


model_tokens.admit_devices(device_active)
