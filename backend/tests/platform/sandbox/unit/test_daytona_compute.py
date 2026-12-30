from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from src.platform.sandbox.deployments.daytona.lifecycle import DaytonaMachine
from src.platform.sandbox.integrations.daytona.compute import Allocation, DaytonaCompute


@pytest.fixture
def machine():
    allocation = Allocation(uuid4(), uuid4(), "img_123")
    sandbox = SimpleNamespace(
        id="sb_1",
        image=SimpleNamespace(id=allocation.image),
        labels=allocation.labels,
        persistent=True,
        state="started",
        start=AsyncMock(),
        stop=AsyncMock(),
        delete=AsyncMock(),
    )
    api = SimpleNamespace(
        create=AsyncMock(return_value=sandbox), get=AsyncMock(return_value=sandbox)
    )
    compute = DaytonaCompute(api, not_found=FileNotFoundError)
    return DaytonaMachine(
        compute, SimpleNamespace(ready=AsyncMock(return_value=False)), allocation, sandbox.id
    )


@pytest.mark.asyncio
async def test_create_is_repeatable_and_waits_for_real_guest(machine):
    compute, allocation = machine.compute, machine.allocation
    for _ in range(2):
        assert await compute.create(allocation) == machine.resource_id
    first, second = compute.api.create.await_args_list
    assert first == second
    assert first.kwargs["persistent"] is True and first.kwargs["idempotency_key"] == allocation.key
    assert await machine.open() == "waiting_for_server"
    machine.guest.ready.return_value = True
    assert await machine.open() == "running"
    machine.guest.ready.assert_awaited_with(allocation, machine.resource_id)


@pytest.mark.asyncio
async def test_start_stop_and_deletion_are_observed(machine):
    api = machine.compute.api
    vm = api.get.return_value
    vm.stop.side_effect = lambda **_: setattr(vm, "state", "stopped")
    vm.start.side_effect = lambda **_: setattr(vm, "state", "started")
    assert await machine.stop()
    assert await machine.stop()
    vm.stop.assert_awaited_once()
    assert await machine.open() == "waiting_for_server"
    vm.start.assert_awaited_once()
    vm.delete.side_effect = lambda **_: setattr(vm, "state", "destroying")
    assert not await machine.destroy()
    assert not await machine.destroy()
    vm.delete.assert_awaited_once()
    api.get.side_effect = PermissionError
    with pytest.raises(PermissionError):
        await machine.destroy()
    api.get.side_effect = FileNotFoundError
    assert await machine.destroy()
    with pytest.raises(LookupError):
        await machine.open()
    api.create.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "key,value", [("labels", {}), ("persistent", False), ("image", None), ("id", "other")]
)
async def test_reject_foreign_or_ephemeral_resource_before_mutation(machine, key, value):
    vm = machine.compute.api.get.return_value
    setattr(vm, key, value)
    with pytest.raises(ValueError):
        await machine.destroy()
    vm.delete.assert_not_called()


@pytest.mark.asyncio
async def test_optional_v2_sdk_signatures_without_network():
    """Run with the Daytona extra. The preflight must not allocate billable VMs."""
    from unittest.mock import create_autospec

    pytest.importorskip("daytona")
    from daytona.v2.daytona import AsyncDaytona
    from daytona.v2.sandbox import AsyncSandbox

    api = create_autospec(AsyncDaytona, instance=True)
    allocation = Allocation(uuid4(), uuid4(), "img_fixture")
    vm = create_autospec(AsyncSandbox, instance=True)
    vm.labels = allocation.labels
    vm.persistent = True
    vm.state = "started"
    vm.image = SimpleNamespace(id=allocation.image)
    vm.id = "sandbox-id"
    api.create.return_value = api.get.return_value = vm
    compute = DaytonaCompute.from_client(SimpleNamespace(v2=api))
    assert await compute.create(allocation) == vm.id
    await compute.set_running(allocation, vm.id, running=False)
    vm.state = "stopped"
    await compute.set_running(allocation, vm.id, running=True)
    assert not await compute.delete(allocation, vm.id)
    vm.start.assert_awaited_once()
    vm.stop.assert_awaited_once()
    vm.delete.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("disk_lost", [False, True])
async def test_disk_probe_checks_real_git_and_cleans_up_after_failure(machine, tmp_path, disk_lost):
    """Exercise the probe locally against the SDK signatures without allocating."""
    import subprocess
    from unittest.mock import create_autospec

    pytest.importorskip("daytona")
    from daytona.v2.filesystem import AsyncFileSystemService
    from daytona.v2.sandbox import AsyncSandbox

    from tests.agent.workbench_acceptance.probe_daytona_disk import exercise

    api = machine.compute.api
    vm = api.get.return_value
    vm.fs = create_autospec(AsyncFileSystemService, instance=True)
    vm.exec = create_autospec(AsyncSandbox, instance=True).exec
    root = tmp_path / "repo"
    path = "/workspace/.puppyone-probe-" + machine.allocation.key

    async def execute(*, argv, timeout):
        assert argv[0] in {"mkdir", "git"} and path in argv
        cmd = [str(root) if arg == path else arg for arg in argv]
        result = subprocess.run(cmd, timeout=timeout, capture_output=True, text=True)
        return SimpleNamespace(stdout=result.stdout, exit_code=result.returncode)

    async def write(name, content, *, atomic):
        assert name == path + "/marker" and atomic
        (root / "marker").write_bytes(content)

    async def read(name, *, max_response_bytes):
        assert name == path + "/marker"
        return (root / "marker").read_bytes()[:max_response_bytes]

    async def stop(**_):
        vm.state = "stopped"
        if disk_lost:
            (root / "marker").unlink()

    async def delete(**_):
        api.get.side_effect = FileNotFoundError

    vm.exec.side_effect = execute
    vm.fs.read_bytes.side_effect = read
    vm.fs.write_bytes.side_effect = write
    vm.stop.side_effect = stop
    vm.start.side_effect = lambda **_: setattr(vm, "state", "started")
    vm.delete.side_effect = delete
    if disk_lost:
        with pytest.raises(FileNotFoundError):
            await exercise(machine.compute, machine.allocation)
    else:
        await exercise(machine.compute, machine.allocation)
    vm.start.assert_awaited_once()
    vm.stop.assert_awaited_once()
    vm.delete.assert_awaited_once()
    assert vm.fs.read_bytes.await_count == 2
