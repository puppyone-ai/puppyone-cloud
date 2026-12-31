"""A new cloud computer's PuppyOne Host enrolls itself (ADR-025 decision A).

No person is signed in on a cloud computer. When the Cloud creates one it
issues the machine a one-time enrollment code (:meth:`HostEnrollments.issue`,
kept only as its SHA-256) and hands it to the machine; the Host spends it once
(``POST /hosts/devices/enroll``) with its own public key and becomes a device
of the machine's owner sharing its workspace for Agents. The machine row
remembers the device (``cloud_workbenches.host_device_id``). The code is
256 random bits, so it is its own proof: no other credential is asked for.
"""

import base64
import binascii
import hashlib
import secrets
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from .device_requests import get_repository
from .repository import HostRepository
from .service import HostService

# How long a machine has to enroll its Host after it was created.
ENROLLMENT_TTL_SECONDS = 6 * 3600

router = APIRouter(prefix="/devices", tags=["hosts"])


def code_hash(code: str) -> str:
    return hashlib.sha256(code.strip().encode()).hexdigest()


class HostEnrollments:
    """Issues and spends enrollment codes for the owner's cloud computers."""

    def __init__(self, repository: HostRepository | None = None):
        self.repository = repository or get_repository()

    def issue(self, owner: str, machine: str | UUID,
              ttl_seconds: int = ENROLLMENT_TTL_SECONDS) -> str | None:
        """A new code for ``machine`` (replacing its open one), or ``None`` once
        its Host has enrolled; refused (403) unless it is ``owner``'s."""
        code = secrets.token_urlsafe(32)
        expires = HostService._command(self.repository, "host_enrollment_issue", p_owner=owner,
                                       p_workbench=str(machine), p_code_hash=code_hash(code),
                                       p_ttl_seconds=ttl_seconds)
        return code if expires else None

    def issue_guest(self, owner: str, guest: UUID) -> str:
        code = "lima." + secrets.token_urlsafe(32)
        deadline = HostService._command(
            self.repository, "host_guest_issue", p_owner=owner,
            p_guest=str(guest), p_code_hash=code_hash(code),
        )
        if not deadline:
            raise HTTPException(409, {"code": "guest_already_enrolled"})
        return code

    def enroll(self, code: str, public_key: str, name: str, folder: UUID, folder_name: str) -> dict:
        try:
            key = base64.b64decode(public_key, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise HTTPException(400, "Invalid device public key") from exc
        if len(key) != 32:
            raise HTTPException(400, "Invalid device public key")
        command = "host_guest_enroll" if code.strip().startswith("lima.") else "host_device_enroll"
        return HostService._command(self.repository, command, p_code_hash=code_hash(code),
                                    p_key="\\x" + key.hex(), p_name=name, p_folder=str(folder),
                                    p_folder_name=folder_name)


class Enrollment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str = Field(min_length=32, max_length=128)
    public_key: str = Field(min_length=40, max_length=64)
    name: str = Field(min_length=1, max_length=120)
    folder_id: UUID  # client-chosen; a replay keeps the first one
    folder_name: str = Field(min_length=1, max_length=120)


@router.post("/enroll", status_code=201)
def enroll(body: Enrollment, response: Response,
           repository: HostRepository = Depends(get_repository)):
    response.headers["Cache-Control"] = "no-store"
    return HostEnrollments(repository).enroll(body.code, body.public_key,
                                              body.name, body.folder_id, body.folder_name)
