"""Requests a computer signs with its own device key, with no person signed in.

A headless PuppyOne Host (a cloud computer) has no person's token. It signs
each request with its device key for one purpose (the scope): over the
method, the path exactly as sent with its query, and the body's SHA-256. It
names its owner account in ``X-PuppyOne-Device-Owner``, which the signature
covers. The desktop's signer is ``po-workspace``'s device identity.
"""

import hashlib
from uuid import UUID

from fastapi import Depends, HTTPException, Request

from src.infra.execution.runner import run_blocking

from .connection_auth import (
    CALLER_DEVICE_HEADER,
    CALLER_SIGNATURE_HEADER,
    CALLER_TIMESTAMP_HEADER,
    HostConnectionAuth,
)
from .repository import HostRepository

OWNER_HEADER = "X-PuppyOne-Device-Owner"


def signed_target(method: str, path: str, body: bytes) -> str:
    """What a device-signed request's signature covers."""
    return f"{method} {path} sha256:{hashlib.sha256(body).hexdigest()}"


def signed_path(request: Request) -> str:
    """The path exactly as the client sent it (percent-encoded), with its query."""
    raw = request.scope.get("raw_path")
    path = raw.decode("latin-1").split("?", 1)[0] if raw else request.url.path
    query = request.scope.get("query_string", b"").decode("latin-1")
    return f"{path}?{query}" if query else path


def get_repository() -> HostRepository:
    return HostRepository()


def get_device_auth(repository: HostRepository = Depends(get_repository)) -> HostConnectionAuth:
    return HostConnectionAuth(repository)


async def verify_device_request(
    device_id: UUID, request: Request, connection: HostConnectionAuth, scope: str,
) -> str:
    """The owner of the device named in the path, proving itself with its own key for ``scope``."""
    owner_header = request.headers.get(OWNER_HEADER)
    if not owner_header:
        raise HTTPException(401, {"code": "device_proof_required"})
    try:
        owner = str(UUID(owner_header.strip()))
    except ValueError as exc:
        raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
    body = await request.body()
    await run_blocking(
        connection.verify_caller,
        owner,
        request.headers.get(CALLER_DEVICE_HEADER),
        request.headers.get(CALLER_TIMESTAMP_HEADER),
        request.headers.get(CALLER_SIGNATURE_HEADER),
        scope=scope,
        target=signed_target(request.method, signed_path(request), body),
        expected_device=device_id,
    )
    return owner
