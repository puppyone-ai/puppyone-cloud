"""App access has its own issuer, caller and tunnel. No folder or exec grant."""
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import asyncssh
import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from src.platform.hosts import router, socket_auth, tunnel
from src.platform.hosts.ssh_authority import HostSshAuthority


def test_issuer_binds_verified_caller_and_never_accepts_an_apps_grant_from_request(monkeypatch):
    owner, target, caller = str(uuid4()), uuid4(), uuid4()
    key = asyncssh.generate_private_key("ssh-ed25519")
    public = key.export_public_key("openssh").decode()
    authority = HostSshAuthority(key.export_private_key().decode())
    body = router.HostSshCertificateRequest(public_key=public, apps="v1")
    assert body.proof_target(target) == f"apps-v1:{target}:{public}"
    for extra in ({"exec_grant": uuid4()}, {"read_folder_id": uuid4()}, {"apps_caller": caller}):
        with pytest.raises(ValidationError):
            router.HostSshCertificateRequest(public_key=public, apps="v1", **extra)
    monkeypatch.setattr(router, "host_ssh_authority", lambda: authority)
    monkeypatch.setattr(socket_auth, "personal_pair", lambda *args: True)
    connection = Mock()
    connection.verify_caller.return_value = caller
    connection.repository.command.return_value = {"public_key": "11" * 32}

    def issue():
        return router.ssh_certificate(target, body, SimpleNamespace(headers={}),
                                      SimpleNamespace(user_id=owner), connection)
    cert = asyncssh.import_certificate(issue()["certificate"])
    assert cert._key_id == f"apps-v1:{owner}:{caller}"
    assert cert.principals == [str(target)]
    assert "permit-pty" not in cert.options
    monkeypatch.setattr(router, "disabled_for", lambda _: {"apps"})
    with pytest.raises(HTTPException) as error:
        issue()
    assert error.value.status_code == 403


@pytest.mark.asyncio
async def test_apps_tunnel_needs_opt_in_and_personal_pair_but_no_shell(monkeypatch):
    owner, device, caller = str(uuid4()), uuid4(), uuid4()
    frames = []
    async def send(frame):
        frames.append(frame)
        if frame["type"] == "tunnel_open":
            peer.tunnels[frame["stream"]].opened.set_result(None)
    peer = SimpleNamespace(device=device, closed=False, owner=owner, exec_grant=None,
                           apps=False, tunnels={}, send=send)
    gateway = SimpleNamespace(connections={device: peer})
    relay = tunnel.TunnelRelay(gateway)
    relay._pump = AsyncMock(return_value="ok")
    socket = AsyncMock()
    monkeypatch.setattr(tunnel, "personal_pair", lambda *args: True)
    await relay.run(owner, device, socket, client_device=caller, apps=True)
    assert not frames
    peer.apps = True
    await relay.run(owner, device, socket, client_device=caller, device_exec=True)
    assert not frames
    await relay.run(owner, device, socket, client_device=caller, apps=True)
    assert frames[0]["apps_caller"] == str(caller)
    assert set(frames[0]) == {"type", "stream", "apps_caller"}
    assert not peer.tunnels
    monkeypatch.setattr(tunnel, "personal_pair", lambda *args: False)
    await relay.run(owner, device, socket, client_device=caller, apps=True)
    assert len(frames) == 2
