"""Unit verification of the Fly Cloud Computer lifecycle driver (create -> connect -> write/read -> delete)."""

from __future__ import annotations

import json

import httpx
import pytest

from src.config import settings
from src.platform.sandbox.providers.fly.provider import FlyRuntimeProvider
from tests.platform.sandbox.fly_lifecycle_support import run_fly_lifecycle

DIGEST_IMAGE = "registry.fly.io/puppyone-test-fly@sha256:" + "a" * 64


class FakeFlyMachinesApi:
    """In-memory fake of Fly Machines + Volumes HTTP API."""

    def __init__(self, *, detach_delay_calls: int = 0):
        self.volumes: dict[str, dict] = {}
        self.machines: dict[str, dict] = {}
        self.detach_delay_calls = detach_delay_calls
        self.volume_delete_attempts = 0
        self.requests: list[tuple[str, str]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.requests.append((request.method, path))
        assert request.headers.get("Authorization") == "Bearer fixture-fly-token"

        if path == "/v1/apps/puppyone-test-fly/volumes" and request.method == "GET":
            return httpx.Response(200, json=list(self.volumes.values()))

        if path == "/v1/apps/puppyone-test-fly/volumes" and request.method == "POST":
            body = json.loads(request.content)
            vol_id = f"vol_{len(self.volumes) + 1}"
            row = {
                "id": vol_id,
                "name": body["name"],
                "region": body["region"],
                "size_gb": body["size_gb"],
                "state": "created",
                "attached_machine_id": None,
            }
            self.volumes[vol_id] = row
            return httpx.Response(200, json=row)

        if path.startswith("/v1/apps/puppyone-test-fly/volumes/") and request.method == "DELETE":
            vol_id = path.rsplit("/", 1)[-1]
            self.volume_delete_attempts += 1
            if self.volume_delete_attempts <= self.detach_delay_calls:
                return httpx.Response(412, json={"error": "volume still attached"})
            if vol_id not in self.volumes:
                return httpx.Response(404, json={"error": "not found"})
            self.volumes.pop(vol_id)
            return httpx.Response(200, json={"id": vol_id, "state": "pending_destroy"})

        if path == "/v1/apps/puppyone-test-fly/machines" and request.method == "GET":
            return httpx.Response(200, json=list(self.machines.values()))

        if path == "/v1/apps/puppyone-test-fly/machines" and request.method == "POST":
            body = json.loads(request.content)
            machine_id = f"mach_{len(self.machines) + 1}"
            vol_id = body["config"]["mounts"][0]["volume"]
            self.volumes[vol_id]["attached_machine_id"] = machine_id
            row = {
                "id": machine_id,
                "name": body["name"],
                "state": "started",
                "region": body["region"],
                "private_ip": "fdaa::1",
                "config": body["config"],
            }
            self.machines[machine_id] = row
            return httpx.Response(200, json=row)

        if path.endswith("/wait") and request.method == "GET":
            return httpx.Response(200, json={"ok": True})

        if path.startswith("/v1/apps/puppyone-test-fly/machines/") and request.method == "GET":
            machine_id = path.rsplit("/", 1)[-1]
            row = self.machines.get(machine_id)
            if not row:
                return httpx.Response(404, json={"error": "not found"})
            return httpx.Response(200, json=row)

        if path.startswith("/v1/apps/puppyone-test-fly/machines/") and request.method == "DELETE":
            machine_id = path.rsplit("/", 1)[-1]
            row = self.machines.pop(machine_id, None)
            if not row:
                return httpx.Response(404, json={"error": "not found"})
            for vol in self.volumes.values():
                if vol.get("attached_machine_id") == machine_id:
                    vol["attached_machine_id"] = None
            return httpx.Response(200, json={"ok": True})

        return httpx.Response(404, json={"error": f"unhandled {request.method} {path}"})


@pytest.mark.asyncio
async def test_fly_lifecycle_creates_connects_round_trips_file_and_deletes(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_APP", "puppyone-test-fly")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_TOKEN", "fixture-fly-token")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_IMAGE", DIGEST_IMAGE)
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_ORG", "")

    api = FakeFlyMachinesApi(detach_delay_calls=1)
    client = httpx.AsyncClient(
        base_url="https://api.machines.dev",
        transport=httpx.MockTransport(api.handler),
    )
    provider = FlyRuntimeProvider(client=client)
    seen_commands: list[list[str]] = []

    async def fake_exec(resource, command):
        seen_commands.append(command)
        assert resource["resource_id"] in api.machines
        # Simulate `printf '%s' '<nonce>' > '<path>' && cat '<path>' && rm -f '<path>'`
        script = command[-1]
        token = script.split("printf '%s' ", 1)[1].split(" > ", 1)[0].strip("'")
        return token

    async def no_sleep(_seconds: float) -> None:
        return None

    receipt = await run_fly_lifecycle(
        provider,
        artifact=DIGEST_IMAGE,
        region="sin",
        exec_command=fake_exec,
        sleep=no_sleep,
    )
    assert receipt["created"] is True
    assert receipt["connected"] is True
    assert receipt["file_round_trip"] is True
    assert receipt["deleted"] is True
    assert api.machines == {}
    assert api.volumes == {}
    assert api.volume_delete_attempts == 2
    assert len(seen_commands) == 1
    await client.aclose()


@pytest.mark.asyncio
async def test_fly_lifecycle_destroys_machine_and_volume_even_when_readback_fails(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_APP", "puppyone-test-fly")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_TOKEN", "fixture-fly-token")
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_IMAGE", DIGEST_IMAGE)
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_ORG", "")

    api = FakeFlyMachinesApi()
    client = httpx.AsyncClient(
        base_url="https://api.machines.dev",
        transport=httpx.MockTransport(api.handler),
    )
    provider = FlyRuntimeProvider(client=client)

    async def corrupted_exec(_resource, _command):
        return "corrupted-content"

    async def no_sleep(_seconds: float) -> None:
        return None

    with pytest.raises(RuntimeError, match="Fly file round-trip mismatch"):
        await run_fly_lifecycle(
            provider,
            artifact=DIGEST_IMAGE,
            region="sin",
            exec_command=corrupted_exec,
            sleep=no_sleep,
        )
    # Teardown still destroyed both Machine and Volume so no paid Fly resource leaks.
    assert api.machines == {}
    assert api.volumes == {}
    await client.aclose()
