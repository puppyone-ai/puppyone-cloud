"""Owner-scoped device registration. Device registration alone grants no file access."""

import base64
import binascii
import logging
import time
from collections.abc import Callable
from uuid import UUID

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException

from .connection_auth import DEVICE_REQUEST_SKEW_SECONDS, caller_refusal, sign_in_session
from .repository import HostRepository


class HostService:
    def __init__(
        self,
        repository: HostRepository | None = None,
        *,
        cloud_devices: Callable[[str, list[str]], set[str]] | None = None,
    ):
        self.repository = repository or HostRepository()
        self.cloud_devices = cloud_devices

    @staticmethod
    def _command(repository: HostRepository, name: str, **params):
        try:
            return repository.command(name, **params)
        except Exception as exc:
            code = getattr(exc, "code", "")
            if code == "42501":
                raise HTTPException(403, "Host access denied") from exc
            if code == "23505":
                raise HTTPException(409, "Host identity already registered") from exc
            if code == "22023":
                raise HTTPException(400, "Invalid host operation") from exc
            if code == "PT403":
                raise HTTPException(403, {"code": "session_revoked"}) from exc
            if code == "PT409":
                raise HTTPException(409, {"code": "folder_changed"}) from exc
            raise HTTPException(503, "Host inventory unavailable") from exc

    def register_client(self, owner: str, session_id: str | None, *, public_key: str, name: str,
                        platform: str, timestamp: int, signature: str):
        session = sign_in_session(session_id)
        if not session:
            raise HTTPException(401, {"code": "session_required"})
        if abs(int(time.time()) - timestamp) > DEVICE_REQUEST_SKEW_SECONDS:
            raise HTTPException(401, {"code": "device_clock_skew"})
        message = f"puppyone-client-v1\n{owner}\n{public_key}\n{platform}\n{timestamp}\n{name}".encode()
        try:
            key = base64.b64decode(public_key, validate=True)
            Ed25519PublicKey.from_public_bytes(key).verify(base64.b64decode(signature, validate=True), message)
        except (ValueError, InvalidSignature, binascii.Error) as exc:
            raise HTTPException(401, {"code": "device_proof_invalid"}) from exc
        try:
            return self.repository.command("host_client_register", p_owner=owner, p_key="\\x" + key.hex(),
                                           p_name=name, p_platform=platform, p_session=session)
        except Exception as exc:
            if getattr(exc, "code", "") == "22023":
                raise HTTPException(400, {"code": "invalid_client"}) from exc
            raise caller_refusal(exc) from exc

    def clients(self, owner: str):
        return self._command(self.repository, "host_client_catalog", p_owner=owner)

    def revoke_client(self, owner: str, client_id: UUID, session_id: str | None):
        return self._command(self.repository, "host_client_revoke", p_owner=owner, p_client=str(client_id),
                             p_session=sign_in_session(session_id))

    def register_device(self, owner: str, key: str, name: str, platform: str,
                        session_id: str | None = None):
        """Registers this computer. A sign-in session retired by removing a computer it acted
        as cannot register another one (``session_revoked``): it has to sign in again."""
        try:
            public_key = base64.b64decode(key, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise HTTPException(400, "Invalid device public key") from exc
        if len(public_key) != 32:
            raise HTTPException(400, "Invalid device public key")
        return self._command(self.repository, "host_device_register_session", p_owner=owner,
                             p_key="\\x" + public_key.hex(), p_name=name, p_platform=platform,
                             p_session=sign_in_session(session_id))

    def register_identity(self, owner: str, key: str, name: str, platform: str, *,
                          session_id: str | None, device_id: UUID, identity_key: str,
                          timestamp: int, signature: str, identity_signature: str):
        """Bind the Host ID to a grant without making the ID a credential."""
        if abs(int(time.time()) - timestamp) > DEVICE_REQUEST_SKEW_SECONDS:
            raise HTTPException(401, {"code": "device_clock_skew"})
        message = (f"puppyone-device-id-v1\n{owner}\n{device_id}\n{key}\n{identity_key}\n"
                   f"{platform}\n{timestamp}\n{name}").encode()
        try:
            current = base64.b64decode(key, validate=True)
            continuity = base64.b64decode(identity_key, validate=True)
            for raw, proof in ((current, signature), (continuity, identity_signature)):
                Ed25519PublicKey.from_public_bytes(raw).verify(base64.b64decode(proof, validate=True), message)
        except (ValueError, InvalidSignature, binascii.Error) as exc:
            raise HTTPException(403, {"code": "invalid_device_identity"}) from exc
        return self._command(self.repository, "host_device_register_identity", p_owner=owner,
                             p_key="\\x" + current.hex(), p_name=name, p_platform=platform,
                             p_session=sign_in_session(session_id), p_identity=str(device_id),
                             p_identity_key="\\x" + continuity.hex())

    def refresh_device(self, owner: str, key: str, name: str, platform: str, *, session_id: str | None,
                       device_id: UUID, previous_key: str, signature: str, successor_signature: str,
                       timestamp: int):
        """Verify possession of both keys. The RPC checks the current key under lock."""
        if abs(int(time.time()) - timestamp) > DEVICE_REQUEST_SKEW_SECONDS:
            raise HTTPException(401, {"code": "device_clock_skew"})
        message = (f"puppyone-machine-v1\n{owner}\n{device_id}\n{previous_key}\n{key}\n"
                   f"{platform}\n{timestamp}\n{name}").encode()
        try:
            previous = base64.b64decode(previous_key, validate=True)
            successor = base64.b64decode(key, validate=True)
            for raw, proof in ((previous, signature), (successor, successor_signature)):
                Ed25519PublicKey.from_public_bytes(raw).verify(base64.b64decode(proof, validate=True), message)
        except (ValueError, InvalidSignature, binascii.Error) as exc:
            raise HTTPException(403, {"code": "invalid_machine_proof"}) from exc
        return self._command(self.repository, "host_device_refresh", p_owner=owner, p_device=str(device_id),
                             p_previous="\\x" + previous.hex(), p_key="\\x" + successor.hex(),
                             p_name=name, p_platform=platform, p_session=sign_in_session(session_id))

    def admit_session(self, owner: str, session_id: str | None):
        """Refuses (403 ``session_revoked``) a sign-in session retired with a removed computer."""
        session = sign_in_session(session_id)
        if session is not None:
            self._command(self.repository, "host_session_admit", p_owner=owner, p_session=session)

    def catalog(self, owner: str):
        """One machine with independently granted paths. The owner catalog
        never exposes local roots. A folder ID is the wire address even
        when two grants have the same display name.
        """
        devices = self._command(self.repository, "host_device_catalog", p_owner=owner)
        # Presence comes from the device lease, not a folder count. Cloud
        # linkage is display metadata only, never a grant or a project ID.
        devices = [d for d in devices if d.get("state") != "revoked"]
        linked = set()
        if devices and self.cloud_devices is not None:
            try:
                linked = self.cloud_devices(owner, [str(d["id"]) for d in devices])
            except Exception:
                # Provider metadata is optional. A failed lookup cannot grant
                # new capabilities or hide the owner's personal computers.
                logging.getLogger(__name__).warning("Cloud Host links unavailable")
        machine_fields = ("id", "device_id", "registration_id", "name", "platform", "state", "revision", "online",
                          "last_seen_at", "protocol", "app_version", "inbound_paused")
        folder_fields = ("id", "name", "state", "revision", "capabilities")
        return [
            {
                **{key: device[key] for key in machine_fields if key in device},
                **({"routes": [
                    {key: route[key] for key in ("kind", "instance_id", "epoch") if key in route}
                    for route in device["routes"] if route.get("kind") == "relay" and device.get("online")
                ]} if "routes" in device else {}),
                # Even the home is one folder grant. Old clients still see an
                # ordinary folder. Only a signed registration can mark it.
                "sharing_scope": "folders",
                **({"managed_by": "cloud"} if str(device["id"]) in linked else {}),
                **({"attachments": [
                    {key: item[key] for key in ("id", "kind", "adapter", "name")}
                    for item in device["attachments"]
                ]} if "attachments" in device and str(device["id"]) not in linked else {}),
                "folders": [
                    {
                        **{key: folder[key] for key in folder_fields if key in folder},
                        **({"is_home": True} if folder.get("is_home") is True and str(device["id"]) not in linked else {}),
                    }
                    for folder in (device.get("folders") or ())
                ],
            }
            for device in devices
        ]

    def _verify_machine(self, owner: str, device: UUID, timestamp: int, signature: str, message: bytes) -> bytes:
        if abs(int(time.time()) - timestamp) > DEVICE_REQUEST_SKEW_SECONDS:
            raise HTTPException(401, {"code": "device_clock_skew"})
        record = self._command(self.repository, "host_device_key", p_owner=owner, p_device=str(device))
        try:
            key = bytes.fromhex(record["public_key"])
            Ed25519PublicKey.from_public_bytes(key).verify(base64.b64decode(signature, validate=True), message)
        except (ValueError, KeyError, TypeError, InvalidSignature, binascii.Error) as exc:
            raise HTTPException(403, {"code": "invalid_machine_proof"}) from exc
        return key

    def change_attachment(self, owner: str, device: UUID, *, id: UUID, kind: str, adapter: str,
                          name: str, action: str, timestamp: int, signature: str):
        message = (f"puppyone-attachment-v1\n{owner}\n{device}\n{id}\n{action}\n"
                   f"{kind}\n{adapter}\n{timestamp}\n{name}").encode()
        key = self._verify_machine(owner, device, timestamp, signature, message)
        return self._command(self.repository, "host_attachment_apply", p_owner=owner, p_device=str(device),
                             p_key="\\x" + key.hex(), p_id=str(id), p_kind=kind, p_adapter=adapter,
                             p_name=name, p_action=action)

    def register_home(self, owner: str, device: UUID, folder: UUID, mode: str, timestamp: int, signature: str):
        message = f"puppyone-personal-home-v1\n{owner}\n{device}\n{folder}\n{mode}\n{timestamp}".encode()
        key = self._verify_machine(owner, device, timestamp, signature, message)
        return self._command(self.repository, "host_personal_home_register", p_owner=owner, p_device=str(device),
                             p_folder=str(folder), p_key="\\x" + key.hex(), p_initial=mode == "initial")

    def register_folder(self, owner: str, device: UUID, folder: UUID, name: str, writable: bool):
        return self._command(self.repository, "host_folder_register", p_owner=owner,
                             p_device=str(device), p_folder=str(folder), p_name=name,
                             p_capabilities=["folder.read", "folder.write"] if writable else ["folder.read"])

    def update_folder(self, owner: str, device: UUID, folder: UUID, name: str, writable: bool,
                      expected_revision: int, *, terminal: bool = False, git: bool = False, agent: bool = False):
        capabilities = ["folder.read", "folder.write"] if writable else ["folder.read"]
        if (terminal or git or agent) and not writable:
            raise HTTPException(400, "Allow editing before running anything in this folder.")
        capabilities += [capability for capability, on in (("folder.shell", terminal), ("folder.git", git),
                                                           ("folder.agent", agent)) if on]
        return self._command(self.repository, "host_folder_update", p_owner=owner,
                             p_device=str(device), p_folder=str(folder), p_name=name,
                             p_capabilities=capabilities, p_expected_revision=expected_revision)

    def revoke_access(self, owner: str, device: UUID, caller: UUID, session_id: str | None):
        return self._command(self.repository, "host_device_revoke_access", p_owner=owner,
                             p_device=str(device), p_caller=str(caller), p_session=sign_in_session(session_id))

    def set_paused(self, owner: str, device: UUID, paused: bool):
        return self._command(self.repository, "host_device_set_paused", p_owner=owner,
                             p_device=str(device), p_paused=paused)

    def revoke_device(self, owner: str, device: UUID):
        return self._command(self.repository, "host_device_revoke", p_owner=owner, p_device=str(device))

    def remove_folder(self, owner: str, device: UUID, folder: UUID):
        return self._command(self.repository, "host_folder_remove", p_owner=owner,
                             p_device=str(device), p_folder=str(folder))

    def report_session_status(
        self,
        owner: str,
        device: UUID,
        folder: UUID,
        session_id: str,
        state: str,
        generation: int,
        revision: int,
        occurred_at: str,
    ):
        return self._command(
            self.repository,
            "host_session_status_report",
            p_owner=owner,
            p_device=str(device),
            p_folder=str(folder),
            p_session_id=session_id,
            p_state=state,
            p_generation=generation,
            p_revision=revision,
            p_occurred_at=occurred_at,
        )

    def report_session_snapshot(
        self,
        owner: str,
        device: UUID,
        entries: list[dict],
        complete: bool,
    ):
        return self._command(
            self.repository,
            "host_session_status_snapshot",
            p_owner=owner,
            p_device=str(device),
            p_entries=entries,
            p_complete=complete,
        )

    def renew_window_lease(self, owner: str, device: UUID, lease_seconds: int = 30):
        return self._command(
            self.repository,
            "host_window_lease_renew",
            p_owner=owner,
            p_device=str(device),
            p_lease_seconds=lease_seconds,
        )

    def close_window_lease(self, owner: str, device: UUID):
        return self._command(
            self.repository,
            "host_window_lease_close",
            p_owner=owner,
            p_device=str(device),
        )

    def list_session_statuses(self, owner: str):
        return self._command(self.repository, "host_session_statuses_list", p_owner=owner)
