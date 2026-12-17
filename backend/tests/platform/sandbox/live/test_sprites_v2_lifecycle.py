"""Opt-in live test of a disposable Sprites 2 Project Host with a real OCI image.

Set CLOUD_AGENT_TEST_SPRITES=1 and configure the V2 org, V2 token, digest-pinned
image and registry auth (for private images) for a test organization.
"""

import asyncio
import base64
import os
from contextlib import aclosing, asynccontextmanager
from types import SimpleNamespace
from uuid import uuid4

import pytest

from src.config import settings
from src.platform.sandbox import runtime_provider
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.lifecycle import WorkbenchLifecycle, new_binding

pytestmark = pytest.mark.skipif(
    os.getenv("CLOUD_AGENT_TEST_SPRITES") != "1",
    reason="Requires a live Sprites 2 test organization",
)


@asynccontextmanager
async def _connected(row, purpose):
    channel = WorkbenchChannel(row, purpose=purpose)
    try:
        yield await channel.connect()
    finally:
        await channel.close()


async def _exercise_workspace(row, content, *, first_boot):
    async with _connected(row, "lifecycle") as lifecycle:
        capabilities = await lifecycle.control("capabilities")
        assert capabilities["workbench_lifecycle"] == 1
        if first_boot:
            await lifecycle.control(
                "initialize",
                {
                    "project_id": row["project_id"],
                    "target_ref": "refs/heads/main",
                    "base_oid": None,
                    "object_format": "sha1",
                    "readonly": False,
                },
            )
        await lifecycle.control("ready")

    async with _connected(row, "files") as files:
        path = "persistence-check.bin"
        if first_boot:
            await files.control(
                "files", {"action": "write", "path": path, "content_base64": content}
            )
        result = await files.control("files", {"action": "read", "path": path})
        assert result["result"]["content_base64"] == content


@asynccontextmanager
async def _computer(project_id, *, host=None):
    if (
        not settings.CLOUD_AGENT_SPRITES_V2_ORG.strip()
        or not settings.CLOUD_AGENT_SPRITES_V2_TOKEN.strip()
    ):
        pytest.fail("Configure a dedicated V2 organization and token")
    row = {
        "id": str(uuid4()),
        "generation": str(uuid4()),
        "project_id": project_id,
        "user_id": str(uuid4()),
        "compute_epoch": 1,
        "workbench_kind": "personal_agent" if host else "project_host",
        "state": "starting",
        "is_default": host is None,
        "host_workbench_id": host["id"] if host else None,
        "resource": None,
    }
    async with aclosing(runtime_provider("sprites_v2")) as provider:
        row["binding"] = new_binding(provider, row, host_row=host)
    assert row["binding"]["provider"] == "sprites_v2"
    channel = WorkbenchChannel(row)
    async with aclosing(channel.runtime) as runtime:
        await runtime.preflight(channel.artifact)
        assert await runtime.inspect(channel.resource, missing=True) is None
        try:
            row["resource"] = await channel.create()
            row["state"] = "running"
            created = await runtime.inspect(channel.resource)
            assert created["backend"] == "sprites_2"
            assert created["config"]["image_url"] == channel.artifact
            yield row, channel
        finally:
            await runtime.destroy_workspace(channel.resource)
            async with asyncio.timeout(60):
                while await runtime.inspect(channel.resource, missing=True) is not None:
                    await asyncio.sleep(1)


@pytest.mark.asyncio
async def test_sprites_v2_create_initialize_pause_resume_and_delete():
    async with _computer(str(uuid4())) as (row, host):
        assert host.resource["workspace_host"]
        content = base64.b64encode(os.urandom(192)).decode()
        await _exercise_workspace(row, content, first_boot=True)
        await host.runtime.pause_resource(host)
        row["compute_epoch"] += 1
        host.compute_epoch = row["compute_epoch"]
        await host.runtime.resume(host)
        await _exercise_workspace(row, content, first_boot=False)
        await host.runtime.pause_resource(host)


@pytest.mark.asyncio
async def test_sprites_v2_member_mount_shares_project_files():
    """Exercise the actual service grant, SSH mount and both ends of the project directory."""
    project_id = str(uuid4())
    content = base64.b64encode(os.urandom(192)).decode()
    async with _computer(project_id) as (host, _):
        await _exercise_workspace(host, content, first_boot=True)
        async with _computer(project_id, host=host) as (member, agent):
            assert host["binding"]["target_id"] == member["binding"]["target_id"]
            receipt = await WorkbenchLifecycle.ensure_host_export_mounted(
                SimpleNamespace(channel_factory=WorkbenchChannel), member, host_row=host
            )
            assert receipt["grant_id"] and receipt["transport"] == "sprites_internal"
            name = member["resource"]["resource_id"]
            data = await agent.runtime.exec_client.execute(
                name, ["base64", "-w0", "/workspace/repo/persistence-check.bin"]
            )
            assert data.strip() == content
            await agent.runtime.exec_client.execute(
                name,
                ["cp", "/workspace/repo/persistence-check.bin", "/workspace/repo/from-member.bin"],
            )
            async with _connected(host, "files") as files:
                result = await files.control("files", {"action": "read", "path": "from-member.bin"})
                assert result["result"]["content_base64"] == content
