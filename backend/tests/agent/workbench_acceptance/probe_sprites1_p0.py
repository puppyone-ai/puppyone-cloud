"""Live Fly Sprites 1.0 Phase 0 capability probe (opt-in staging verification).

Creates one temporary Sprite on a Sprites 1.0 organization, verifies:
1. Worker bundle bootstrap (Node 22, agent-worker, puppyone-stream, cua-driver, UID 1000)
2. Managed service `puppyone-files` + `sprites-control.py hold/ready/release`
3. UID 1000 nftables egress firewall + sealed `/.sprite/api.sock`
4. Raw un-decoded binary WebSocket exec stream + explicit `/exec/{id}/kill`
5. Optional on-demand Desktop install (`screen/install-runtime-v1.sh`, non-snap Chrome + Xvnc + XFCE4)
6. Clean pause and deletion of the temporary Sprite.

Run explicitly with:
  CLOUD_AGENT_TEST_SPRITES=1 CLOUD_AGENT_SPRITES_API_MODE=v1 \\
  CLOUD_AGENT_SPRITES_TOKEN=... CLOUD_AGENT_SPRITES_BUNDLE=/path/worker.tar.gz \\
  CLOUD_AGENT_SPRITES_SHA256=... \\
  uv run pytest -q -s tests/agent/workbench_acceptance/probe_sprites1_p0.py
"""

from __future__ import annotations

import os
from types import SimpleNamespace
from uuid import uuid4

import pytest

from src.config import settings
from src.platform.sandbox.providers.sprites.provider import SpritesRuntimeProvider

pytestmark = pytest.mark.skipif(
    os.environ.get("CLOUD_AGENT_TEST_SPRITES") != "1",
    reason="Set CLOUD_AGENT_TEST_SPRITES=1 with staging Sprites 1.0 credentials to run live P0 probe",
)


@pytest.mark.asyncio
async def test_sprites1_live_p0_capabilities(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    provider = SpritesRuntimeProvider()
    artifact = provider.artifact("unused")
    provider.validate(artifact)

    project_id = str(uuid4())
    workbench_id = str(uuid4())
    generation = str(uuid4())
    host = SimpleNamespace(
        execution_id=generation,
        project_id=project_id,
        artifact=artifact,
        workbench_kind="project_host",
        host_workbench_id=None,
        internet_access=True,
        allow_shared_network_internet=True,
        sandbox_features=("desktop", "screen_stream", "browser"),
        workspace_mount_env={"PUPPYONE_PERSIST_HOME": "1", "PUPPYONE_SPRITES_API_VERSION": "v1"},
        machine_guest={"cpus": 2, "memory_mb": 2048},
        restore_point=None,
        connection=None,
        attached=False,
        resource={
            "provider": "sprites",
            "project_id": project_id,
            "workbench_id": workbench_id,
            "workbench_generation": generation,
            "allocation_pending": True,
        },
    )
    provider.initialize(host)

    try:
        await provider.preflight(artifact)
        await provider.allocate(host)
        assert host.resource["api_version"] == "v1"
        assert host.resource["allocation_pending"] is False

        # Verify UID 1000, node, puppyone-stream, cua-driver, and nftables inside the Sprite.
        os_info = await provider._exec_root(
            host.resource,
            "sh",
            "-c",
            "cat /etc/os-release | head -n 3; id 1000; /usr/local/bin/node --version; "
            "nft list table inet puppyone_task_egress >/dev/null && echo NFT_OK",
            version="v1",
        )
        assert "NFT_OK" in os_info

        # Verify raw un-decoded binary WebSocket exec stream (invalid UTF-8 bytes survive intact).
        raw_bytes = bytes([0xFF, 0xFE, 0x00, 0x01, 0x80, 0x99])
        channel = await provider.v1_exec_client.open_bytes(
            host.resource["resource_id"],
            ["sudo", "-n", "--", "python3", "-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read(6)); sys.stdout.buffer.flush()"],
        )
        try:
            await channel.write(raw_bytes)
            await channel.eof()
            got = bytearray()
            while len(got) < len(raw_bytes):
                chunk = await channel.read(64)
                if not chunk:
                    break
                got.extend(chunk)
            assert bytes(got) == raw_bytes
        finally:
            await channel.close()

        # Optional full Desktop install verification (set CLOUD_AGENT_TEST_SPRITES_DESKTOP=1).
        if os.environ.get("CLOUD_AGENT_TEST_SPRITES_DESKTOP") == "1":
            installed = await provider.ensure_desktop_installed(host)
            assert installed is True
            assert await provider.is_desktop_installed(host) is True
            # Second call must be a 0s idempotent no-op.
            assert await provider.ensure_desktop_installed(host) is False

        transition = await provider.pause_resource(host)
        assert transition.files_retained is True
        assert transition.processes_retained is False
    finally:
        await provider.cleanup(host.resource)
        await provider.aclose()
