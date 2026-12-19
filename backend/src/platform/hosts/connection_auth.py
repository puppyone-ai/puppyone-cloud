"""One-use Ed25519 device proof, separate from a human JWT and Agent credentials."""

import base64
import binascii
import hashlib
import secrets
import threading
import time
from collections import OrderedDict
from uuid import UUID, uuid4

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException

from .repository import HostRepository

MAX_PROOF_BYTES = 128
# A device-signed challenge request is accepted this far from the server clock.
DEVICE_REQUEST_SKEW_SECONDS = 300

# Sign the role prefix as part of the address. Never retry a failed Client proof as a Host.
CLIENT_PREFIX = "client:"
CLIENT_SCOPES = frozenset({"ssh-certificate", "tunnel", "screen", "statuses", "statuses-stream", "revoke-client"})
CALLER_DEVICE_HEADER = "X-PuppyOne-Device-Id"
CALLER_TIMESTAMP_HEADER = "X-PuppyOne-Device-Timestamp"
CALLER_SIGNATURE_HEADER = "X-PuppyOne-Device-Signature"


def proof_message(owner: str, device: UUID, challenge: UUID, epoch: UUID, nonce: str) -> bytes:
    return (f"puppyone-device-v1\n{owner}\n{device}\n{challenge}\n{epoch}\n{nonce}").encode()


def device_request_message(owner: str, device: UUID, timestamp: int) -> bytes:
    """What a host signs to ask for a challenge with no signed-in person on it."""
    return f"puppyone-device-challenge-v1\n{owner}\n{device}\n{timestamp}".encode()


def caller_request_message(owner: str, caller_device: UUID | str, scope: str, target: str, timestamp: int) -> bytes:
    """What a calling device signs to prove it is an active, non-revoked device of owner."""
    return f"puppyone-host-caller-v1\n{owner}\n{caller_device}\n{scope}\n{target}\n{timestamp}".encode()


# (device, session) pairs this process has already recorded. Recording is
# idempotent in the database; this only spares a write on every request.
_BOUND: OrderedDict[tuple[str, str], None] = OrderedDict()
_BOUND_LIMIT = 4096
_BOUND_LOCK = threading.Lock()


def _recently_bound(device: str, session: str) -> bool:
    with _BOUND_LOCK:
        if (device, session) in _BOUND:
            _BOUND.move_to_end((device, session))
            return True
        return False


def _remember_bound(device: str, session: str):
    with _BOUND_LOCK:
        _BOUND[(device, session)] = None
        while len(_BOUND) > _BOUND_LIMIT:
            _BOUND.popitem(last=False)


def sign_in_session(session_id: str | None) -> str | None:
    """The caller's sign-in session id as a UUID string, or None when the token carries none."""
    if not session_id:
        return None
    try:
        return str(UUID(str(session_id)))
    except (ValueError, TypeError):
        return None


def caller_refusal(exc: Exception) -> HTTPException:
    """Maps a host_caller_* refusal: a removed computer, or a sign-in session retired with one."""
    code = getattr(exc, "code", "")
    if code == "PT403":
        return HTTPException(403, {"code": "session_revoked"})
    if code == "42501":
        return HTTPException(403, {"code": "device_revoked"})
    return HTTPException(503, {"code": "device_unavailable"})


def caller_key(repository: HostRepository, owner: str, address: str, caller: UUID, session: str | None):
    """Resolve the signed role for admission and renewal. A Client is never a Host key fallback."""
    if address.startswith(CLIENT_PREFIX):
        if not session:
            raise HTTPException(401, {"code": "session_required"})
        return repository.command("host_client_key", p_owner=owner, p_client=str(caller), p_session=session)
    return repository.command("host_caller_key", p_owner=owner, p_device=str(caller), p_session=session)


class HostConnectionAuth:
    def __init__(self, repository: HostRepository | None = None):
        self.repository = repository or HostRepository()

    def issue(self, owner: str, device: UUID):
        nonce = base64.b64encode(secrets.token_bytes(32)).decode("ascii")
        epoch = uuid4()
        digest = hashlib.sha256(base64.b64decode(nonce)).hexdigest()
        try:
            challenge = self.repository.command("host_challenge_issue", p_owner=owner,
                p_device=str(device), p_epoch=str(epoch), p_nonce_hash="\\x" + digest)
        except Exception as exc:
            # Only a definite denial is 403: a Desktop forgets a revoked device's
            # key, so an outage must never look like revocation.
            if getattr(exc, "code", "") == "42501":
                raise HTTPException(403, {"code": "device_revoked"}) from exc
            if getattr(exc, "code", "") == "22023":
                raise HTTPException(429, {"code": "device_challenge_limit"}) from exc
            raise HTTPException(503, {"code": "device_unavailable"}) from exc
        return {"challenge_id": challenge, "epoch": str(epoch), "nonce": nonce,
                "expires_in": 60}

    def issue_for_device(self, owner: str, device: UUID, timestamp: int, signature: str,
                         now: float | None = None):
        """A challenge for a host that proves its device key instead of a human JWT.

        A bad signature or clock is 401 so the host keeps its key and retries;
        only a device that is not this owner's active device is 403 (revoked).
        """
        current = int(time.time() if now is None else now)
        if abs(current - timestamp) > DEVICE_REQUEST_SKEW_SECONDS:
            raise HTTPException(401, {"code": "device_clock_skew", "server_time": current})
        try:
            raw_signature = base64.b64decode(signature, validate=True)
            if len(raw_signature) != 64 or len(signature) > MAX_PROOF_BYTES:
                raise ValueError("Bad signature size")
        except (ValueError, binascii.Error) as exc:
            raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
        try:
            record = self.repository.command("host_device_key", p_owner=owner, p_device=str(device))
        except Exception as exc:
            if getattr(exc, "code", "") == "42501":
                raise HTTPException(403, {"code": "device_revoked"}) from exc
            raise HTTPException(503, {"code": "device_unavailable"}) from exc
        try:
            key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(record["public_key"]))
            key.verify(raw_signature, device_request_message(owner, device, timestamp))
        except (ValueError, KeyError, TypeError, InvalidSignature) as exc:
            raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
        return self.issue(owner, device)

    def verify_caller(
        self,
        owner: str,
        device_header: str | None,
        timestamp_header: str | None,
        signature_header: str | None,
        *,
        scope: str,
        target: str,
        expected_device: UUID | None = None,
        session_id: str | None = None,
        now: float | None = None,
    ) -> UUID:
        """Verifies that the requesting computer is an active, non-revoked device of ``owner``.

        Prevents a revoked device (B) from obtaining SSH certificates, opening
        tunnels to A, reading/streaming A's statuses, or spoofing A's reports.
        ``session_id`` is the caller's sign-in session: once it has acted as a
        computer that is later removed, it is refused here (``session_revoked``)
        even under another device identity, until that computer signs in again.
        """
        if not device_header or not timestamp_header or not signature_header:
            raise HTTPException(401, {"code": "device_proof_required"})
        address = device_header.strip()
        client = address.startswith(CLIENT_PREFIX)
        if not client and scope == "revoke-client":
            raise HTTPException(403, {"code": "client_required"})
        if client and (scope not in CLIENT_SCOPES or expected_device is not None):
            raise HTTPException(403, {"code": "host_required"})
        try:
            caller_device = UUID(address.removeprefix(CLIENT_PREFIX))
            timestamp = int(timestamp_header.strip())
        except (ValueError, TypeError) as exc:
            raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
        if expected_device is not None and caller_device != expected_device:
            raise HTTPException(403, {"code": "device_mismatch"})
        current = int(time.time() if now is None else now)
        if abs(current - timestamp) > DEVICE_REQUEST_SKEW_SECONDS:
            raise HTTPException(401, {"code": "device_clock_skew", "server_time": current})
        try:
            raw_signature = base64.b64decode(signature_header.strip(), validate=True)
            if len(raw_signature) != 64 or len(signature_header.strip()) > MAX_PROOF_BYTES:
                raise ValueError("Bad signature size")
        except (ValueError, binascii.Error) as exc:
            raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
        session = sign_in_session(session_id)
        try:
            record = caller_key(self.repository, owner, address, caller_device, session)
        except HTTPException:
            raise
        except Exception as exc:
            raise caller_refusal(exc) from exc
        try:
            key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(record["public_key"]))
            signer = f"{CLIENT_PREFIX}{caller_device}" if client else str(caller_device)
            key.verify(raw_signature, caller_request_message(owner, signer, scope, target, timestamp))
        except (ValueError, KeyError, TypeError, InvalidSignature) as exc:
            raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
        if session is not None and not _recently_bound(signer, session):
            try:
                if client:
                    self.repository.command("host_client_bind", p_owner=owner, p_client=str(caller_device),
                                            p_session=session)
                else:
                    self.repository.command("host_caller_bind", p_owner=owner, p_device=str(caller_device),
                                            p_session=session)
            except Exception as exc:
                raise caller_refusal(exc) from exc
            _remember_bound(signer, session)
        return caller_device

    def accept(self, owner: str, device: UUID, challenge: UUID, epoch: UUID,
               nonce: str, signature: str, gateway: str, *, protocol: int, boot_id: UUID,
               app_version: str):
        try:
            raw_nonce = base64.b64decode(nonce, validate=True)
            raw_signature = base64.b64decode(signature, validate=True)
            if len(raw_nonce) != 32 or len(raw_signature) != 64 or len(signature) > MAX_PROOF_BYTES:
                raise ValueError("Bad proof size")
            result = self.repository.command("host_challenge_consume", p_owner=owner,
                p_device=str(device), p_challenge=str(challenge), p_epoch=str(epoch),
                p_nonce_hash="\\x" + hashlib.sha256(raw_nonce).hexdigest())
            key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(result["public_key"]))
            key.verify(raw_signature, proof_message(owner, device, challenge, epoch, nonce))
            # The challenge was consumed above; these are the signed-in host's own
            # description, validated by the gateway and again by the database.
            self.repository.command("host_connection_open", p_device=str(device),
                p_epoch=str(epoch), p_gateway=gateway, p_lease_seconds=30,
                p_protocol=protocol, p_boot_id=str(boot_id), p_app_version=app_version)
            return epoch
        except (ValueError, KeyError, TypeError, binascii.Error, InvalidSignature) as exc:
            raise HTTPException(403, "Invalid device proof") from exc
        except Exception as exc:
            raise HTTPException(403, "Device unavailable") from exc
