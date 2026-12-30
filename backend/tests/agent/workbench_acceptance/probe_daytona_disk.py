"""Explicit paid Linux disk acceptance. Never use the default Daytona image.

Run this file explicitly with the optional Daytona extra, a dedicated staging
DAYTONA_API_KEY, DAYTONA_PROJECT_ID and CLOUD_AGENT_TEST_DAYTONA_PROJECT
matching that project, and CLOUD_AGENT_TEST_DAYTONA_IMAGE set to its img_ ID.
Only this invocation's random allocation can be stopped or deleted. This tests
provider compute, filesystem and Git, not the PuppyOne control channel.
"""

import asyncio
import os
from uuid import uuid4

import pytest

from src.platform.sandbox.integrations.daytona.compute import Allocation, DaytonaCompute


async def _wait(compute, allocation, handle, *, running):
    expected = "started" if running else "stopped"
    async with asyncio.timeout(240):
        while True:
            state = await compute.set_running(allocation, handle, running=running)
            if state == expected:
                return
            if state not in {"starting", "stopping", "creating", "queued", "started", "stopped"}:
                raise RuntimeError("Daytona disk probe encountered an unexpected state")
            await asyncio.sleep(2)


async def _check_disk(api, allocation, handle, marker, *, initialize):
    vm = await api.get(handle)
    allocation.check(vm, handle)
    assert vm.state == "started"
    path = "/workspace/.puppyone-probe-" + allocation.key

    async def git(*args):
        result = await vm.exec(argv=["git", "-C", path, *args], timeout=30)
        if result.exit_code != 0:
            raise RuntimeError("Guest Git operation failed")
        return result.stdout.strip()

    if initialize:
        made = await vm.exec(argv=["mkdir", "-m", "700", path], timeout=30)
        assert made.exit_code == 0
        await git("init", "-q")
        await vm.fs.write_bytes(path + "/marker", marker, atomic=True)
        await git("add", "--", "marker")
        await git(
            "-c",
            "user.name=Probe",
            "-c",
            "user.email=probe@example.invalid",
            "commit",
            "-qm",
            "disk acceptance",
        )
    assert await vm.fs.read_bytes(path + "/marker", max_response_bytes=4096) == marker
    assert await git("status", "--porcelain") == ""
    await git("fsck", "--strict", "--no-dangling")
    revision = await git("rev-parse", "--verify", "HEAD")
    assert revision
    return revision


async def exercise(compute, allocation):
    # The allocation key can be used to reconcile a lost create response.
    print(f"Temporary Daytona allocation: {allocation.key}", flush=True)
    handle = await compute.create(allocation)
    try:
        marker = b"\x00\xff\n" + uuid4().bytes
        await _wait(compute, allocation, handle, running=True)
        async with asyncio.timeout(150):
            before = await _check_disk(compute.api, allocation, handle, marker, initialize=True)
        await _wait(compute, allocation, handle, running=False)
        await _wait(compute, allocation, handle, running=True)
        async with asyncio.timeout(150):
            after = await _check_disk(compute.api, allocation, handle, marker, initialize=False)
        assert before == after
    finally:
        async with asyncio.timeout(240):
            while not await compute.delete(allocation, handle):
                await asyncio.sleep(2)


@pytest.mark.asyncio
@pytest.mark.skipif(
    not os.getenv("CLOUD_AGENT_TEST_DAYTONA_PROJECT"),
    reason="Requires explicit billable staging project opt-in",
)
async def test_daytona_persistent_git_and_files():
    from daytona import AsyncDaytona, DaytonaConfig

    project = os.environ["CLOUD_AGENT_TEST_DAYTONA_PROJECT"].strip()
    if not project or os.environ.get("DAYTONA_PROJECT_ID") != project:
        pytest.fail("Select the opted-in staging project")
    if not os.environ.get("DAYTONA_API_KEY", "").strip() or os.environ.get("DAYTONA_JWT_TOKEN"):
        pytest.fail("Use a dedicated staging API key")
    allocation = Allocation(uuid4(), uuid4(), os.environ["CLOUD_AGENT_TEST_DAYTONA_IMAGE"])
    config = DaytonaConfig(api_key=os.environ["DAYTONA_API_KEY"], project_id=project)
    async with AsyncDaytona(config) as client:
        await exercise(DaytonaCompute.from_client(client), allocation)
