"""One disposable Single in a staging org. Opt in with CLOUD_AGENT_TEST_SINGLE_ORG.

This probe bills a temporary Sprite. It cannot target an existing project.
It covers the image, cold wake and retained data, not human login or billing.
"""

from __future__ import annotations

import asyncio
import os
from uuid import uuid4

import pytest

from src.config import settings
from src.platform import sandbox
from src.platform.sandbox import provisioning
from src.platform.sandbox.integrations.sprites.naming import WORKSPACE_SERVICE_NAME
from src.platform.sandbox.integrations.sprites.services import MOUNT_SERVICE
from src.platform.workspace.execution.runtime_contract import validate_runtime
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.lifecycle import new_binding


async def _guest_ready(host: WorkbenchChannel, row: dict) -> None:
    try:
        await host.connect()
        caps = await host.control("capabilities")
        validate_runtime(caps.get("runtime"))
        provisioning.verify_host_bootstrap(row, caps, host.resource)
        assert caps.get("workbench_lifecycle") == 1
    finally:
        await host.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    not os.getenv("CLOUD_AGENT_TEST_SINGLE_ORG"),
    reason="Requires explicit staging org opt-in for a billable Single probe",
)
async def test_combined_image_retains_workspace_and_home_on_one_sprite():
    expected = os.environ["CLOUD_AGENT_TEST_SINGLE_ORG"].strip()
    if not expected or expected != settings.CLOUD_AGENT_SPRITES_V2_ORG.strip():
        pytest.fail("The staging org does not match the configured Sprites V2 org")
    if not settings.CLOUD_AGENT_SPRITES_V2_TOKEN.strip():
        pytest.fail("Use a dedicated staging credential for Sprites V2")
    row = dict(
        project_id=str(uuid4()),
        user_id=str(uuid4()),
        id=str(uuid4()),
        generation=str(uuid4()),
        compute_epoch=1,
        is_default=True,
        workbench_kind="project_host",
        internet_access=True,
        state="retired",
        binding={},
        resource=None,
        sandbox_deployment="sprites_v2_single",
    )
    provider = sandbox.runtime_provider("sprites_v2")
    binding = new_binding(provider, row)
    if binding.get("deployment") != "sprites_v2_single" or binding["provider"] != provider.name:
        pytest.fail("Single is not configured")
    row.update(binding=binding, state="allocating")
    host = WorkbenchChannel(row)
    runtime, resource = host.runtime, host.resource
    if await runtime.inspect(resource, missing=True) is not None:
        pytest.fail("Probe identity collision")
    name = resource["resource_id"]
    print(f"Temporary Single for cleanup verification: {name}")
    marker = f".single-probe-{uuid4().hex}"
    try:
        async with asyncio.timeout(600):
            await host.create()
            before = await runtime.inspect(resource)
            for service in (WORKSPACE_SERVICE_NAME, MOUNT_SERVICE):
                assert await runtime.api.get_service(name, service, missing=True) is None
            await _guest_ready(host, row)
            await runtime.exec_client.execute(
                name,
                [
                    "sh",
                    "-ec",
                    "test -x /usr/local/bin/puppyone-host-start; "
                    "test ! -e /opt/puppyone-agent/workbench-host-export.mjs; "
                    'for root in /workspace /home/node; do printf %s "$1" > "$root/$1"; done',
                    "probe",
                    marker,
                ],
            )
            await runtime.pause(host)
            row.update(resource=resource, state="resuming", compute_epoch=2)
            resumed = WorkbenchChannel(row)
            await resumed.runtime.resume(resumed)
            assert (await runtime.inspect(resource))["id"] == before["id"]
            await _guest_ready(resumed, row)
            await runtime.exec_client.execute(
                name,
                [
                    "sh",
                    "-ec",
                    'for root in /workspace /home/node; do test "$(cat "$root/$1")" = "$1"; done',
                    "probe",
                    marker,
                ],
            )
    finally:
        # Both calls verify the random generation and ownership labels.
        async with asyncio.timeout(180):
            await runtime.destroy_workspace(resource)
            while await runtime.inspect(resource, missing=True) is not None:
                await asyncio.sleep(2)
