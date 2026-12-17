"""A new cloud computer is running before its Host has installed and enrolled.

The Host is a background provisioning layer (``host``), so the first turn on a
fresh computer can arrive while the row says ``running`` without a
``host_device_id``. That turn waits for the Host within the runner's budget;
only a computer that will never get a Host is answered with ``cloud_computer_no_host``.
"""

from __future__ import annotations

from uuid import UUID

import pytest
from fastapi import HTTPException

from src.platform.agent.host_runner import HostAgentRunner

OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
DEVICE = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
FOLDER = UUID("cccccccc-cccc-4ccc-8ccc-cccccccccccc")


class _HostRepository:
    def command(self, name: str, **params):
        if name == "host_device_catalog":
            return [
                {
                    "id": str(DEVICE),
                    "name": "Cloud computer",
                    "online": True,
                    "folders": [
                        {
                            "id": str(FOLDER),
                            "name": "workspace",
                            "capabilities": ["folder.read", "folder.write", "folder.agent"],
                        }
                    ],
                }
            ]
        if name == "host_device_key":
            return {"public_key": "00" * 32}
        raise AssertionError(f"unexpected {name}: {params}")


def _running(host_layer: dict | None, device: UUID | None = None) -> dict:
    layers = {"system-base": {"state": "ready", "version": 1}}
    if host_layer is not None:
        layers["host"] = host_layer
    return {
        "state": "running",
        "user_id": OWNER,
        "host_device_id": str(device) if device else None,
        "resource": {"layers": layers},
    }


def _runner(rows: list[dict], *, wait: float = 2.0) -> tuple[HostAgentRunner, list[dict]]:
    seen: list[dict] = []

    async def resolver(_owner: str, _project: str, _wake: bool) -> dict:
        row = rows[min(len(seen), len(rows) - 1)]
        seen.append(row)
        return row

    runner = HostAgentRunner(
        machine_resolver=resolver,
        host_repository=_HostRepository(),
        host_wait_seconds=wait,
        poll_initial=0.01,
        poll_max=0.02,
    )
    return runner, seen


async def test_host_wait_observes_one_open_and_preserves_poll_refusal_before_using_old_device():
    calls = []

    def resolve(_owner, _project, wake):
        calls.append(wake)
        row = _running({"state": "ready"}, device=DEVICE)
        if len(calls) == 1:
            return {**row, "open_requested": True}
        return {**row, "operation_error": "workbench_plan_required", "operation_retryable": False}

    runner = HostAgentRunner(machine_resolver=resolve, host_repository=_HostRepository(), poll_initial=0.01)
    with pytest.raises(HTTPException) as raised:
        await runner._resolve_target(OWNER, "proj-1", wake=True)
    assert calls == [True, False]
    assert raised.value.status_code == 402
    assert raised.value.detail == {"code": "workbench_plan_required", "retryable": False}


async def test_a_running_computer_still_installing_its_host_waits_for_it():
    runner, seen = _runner(
        [
            _running({"state": "not_installed", "version": 1}),
            _running({"state": "installing", "version": 1}),
            _running({"state": "ready", "version": 1}),
            _running({"state": "ready", "version": 1}, device=DEVICE),
        ]
    )

    target, remaining = await runner._resolve_target(OWNER, "proj-1", wake=True)

    assert target.device_id == DEVICE
    assert remaining > 0
    assert len(seen) == 4


async def test_a_host_that_never_arrives_times_out_instead_of_saying_no_host():
    runner, _ = _runner([_running({"state": "installing", "version": 1})], wait=0.1)

    with pytest.raises(HTTPException) as raised:
        await runner._resolve_target(OWNER, "proj-1", wake=True)

    assert raised.value.status_code == 503
    assert raised.value.detail["code"] == "cloud_computer_host_timeout"


@pytest.mark.parametrize(
    "host_layer",
    [None, {"state": "failed", "version": 1}],
    ids=["computer-from-before-the-host", "host-layer-failed"],
)
async def test_a_computer_that_will_not_get_a_host_says_so_at_once(host_layer):
    runner, seen = _runner([_running(host_layer)])

    with pytest.raises(HTTPException) as raised:
        await runner._resolve_target(OWNER, "proj-1", wake=True)

    assert raised.value.status_code == 409
    assert raised.value.detail["code"] == "cloud_computer_no_host"
    assert len(seen) == 1


async def test_read_only_status_does_not_wake_or_misclassify_a_host_enrolling():
    runner, seen = _runner([_running({"state": "installing"})])
    target, state, remaining = await runner.resolve_target_status(OWNER, "proj-1")
    assert (target, state, remaining) == (None, "running", 0)
    assert len(seen) == 1


async def test_vm_starting_with_old_device_binding_is_not_ready():
    runner, seen = _runner(
        [
            dict(_running(None, DEVICE), state="starting"),
            _running(None, DEVICE),
        ]
    )
    target, _ = await runner._resolve_target(OWNER, "proj-1", wake=True)
    assert target.device_id == DEVICE
    assert len(seen) == 2


@pytest.mark.parametrize("state,stage", [("starting", "machine"), ("running", "enrollment")])
async def test_timeout_identifies_the_readiness_stage(state, stage):
    runner, _ = _runner([dict(_running({"state": "installing"}), state=state)], wait=0.02)
    with pytest.raises(HTTPException) as raised:
        await runner._resolve_target(OWNER, "proj-1", wake=True)
    assert raised.value.detail["stage"] == stage


async def test_personal_image_boot_receipt_waits_for_registration_without_a_layer():
    machine = dict(
        _running(None),
        workbench_kind="personal_agent",
        resource={"host_export": {"host_bootstrap": 1}},
    )
    runner, seen = _runner([machine, dict(machine, host_device_id=str(DEVICE))])
    target, _ = await runner._resolve_target(OWNER, "proj-1", wake=True)
    assert target and len(seen) == 2


async def test_read_only_status_distinguishes_device_connection_from_enrollment():
    machine = _running(None, device=UUID("dddddddd-dddd-4ddd-8ddd-dddddddddddd"))
    runner, seen = _runner([machine])
    target, state, _, stage = await runner.host_readiness(OWNER, "proj-1")
    assert (target, state, stage) == (None, "running", "connection")
    assert seen == [machine]


@pytest.mark.parametrize("state", ["retired", "pausing"])
async def test_first_turn_waits_for_a_queued_open_before_worker_dispatch(state):
    queued = {"state": state, "open_requested": True, "user_id": OWNER}
    runner, seen = _runner(
        [queued, {"state": "allocating"}, _running({"state": "ready"}, device=DEVICE)]
    )

    target, remaining = await runner._resolve_target(OWNER, "proj-1", wake=True)

    assert target.device_id == DEVICE
    assert remaining > 0
    assert len(seen) == 3


@pytest.mark.parametrize(
    ("wake", "requested", "wait", "error"),
    [
        (True, False, 2, None),
        (False, True, 2, None),
        (True, True, 0, None),
        (True, True, 2, "workbench_start_failed"),
    ],
)
async def test_retired_computer_waits_only_for_a_live_open(wake, requested, wait, error):
    runner, seen = _runner(
        [{"state": "retired", "open_requested": requested, "operation_error": error}], wait=wait
    )

    with pytest.raises(HTTPException) as raised:
        await runner._resolve_target(OWNER, "proj-1", wake=wake)

    assert raised.value.status_code == 409
    assert len(seen) == 1
