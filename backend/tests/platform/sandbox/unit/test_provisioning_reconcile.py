"""Unit tests for provisioning reconciliation, network policy brackets, and background deduplication."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from src.platform.sandbox import PROFILES
from src.platform.sandbox.errors import WorkerDisconnected
from src.platform.sandbox.provisioning import (
    BACKGROUND_TASKS,
    clear_background_tasks,
    ensure,
    plan,
    read,
    schedule_background,
)
from src.platform.workspace.lifecycle import schedule_post_ready_provisioning


class FakeLayeredRuntime:
    def __init__(
        self,
        *,
        open_egress: bool = False,
        fail_ensure: bool = False,
        status_override: dict | None = None,
    ):
        self.open_egress = open_egress
        self.fail_ensure = fail_ensure
        self.status_override = status_override
        self.calls: list[tuple[str, object]] = []
        self.network_events: list[tuple[str, tuple[str, ...]]] = []
        self.written_plan: dict | None = None
        self.closed = False

    @asynccontextmanager
    async def install_network(self, host, domains=()):
        if not self.open_egress and domains:
            self.network_events.append(("enter", tuple(domains)))
        try:
            yield
        finally:
            if not self.open_egress and domains:
                self.network_events.append(("exit", tuple(domains)))

    async def run_layers(self, host, argv, *, stdin=None, timeout=120.0):
        self.calls.append((argv[0], list(argv)))
        if argv[0] == "plan":
            self.written_plan = json.loads(stdin)
            if "--status" not in argv:
                return ""
            # Dispatch through self so subclasses that fake "status" see the combined
            # call, but keep it recorded as the single remote exec it really is.
            result = await self.run_layers(host, ["status"], timeout=timeout)
            if self.calls and self.calls[-1][1] == ["status"]:
                self.calls.pop()
            return result
        if argv[0] == "ensure":
            if self.fail_ensure:
                raise WorkerDisconnected("layer install failed")
            return '{"event":"done"}\n'
        if argv[0] == "status":
            if self.status_override is not None:
                return json.dumps(self.status_override)
            return json.dumps(
                {
                    "layers": {
                        "system-base": {"available": 1, "installed": 1, "state": "ready"},
                        "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                        "desktop": {
                            "available": 1,
                            "installed": None if self.fail_ensure else 1,
                            "state": "failed" if self.fail_ensure else "ready",
                            "error": "apt failed" if self.fail_ensure else None,
                        },
                    },
                    "plan_written_at": (self.written_plan or {}).get("written_at"),
                }
            )
        raise AssertionError(f"Unexpected run_layers argv: {argv}")

    async def aclose(self):
        self.closed = True


@pytest.mark.asyncio
async def test_ensure_relaxes_and_restores_network_for_restricted_egress_and_skips_when_open():
    host = SimpleNamespace(resource={"resource_id": "pw-test", "provisioning": "layers"})
    plan_payload = plan(PROFILES["desktop"], entitled=lambda _: True)

    # Restricted egress: opens layer network domains and always restores
    rt = FakeLayeredRuntime(open_egress=False)
    status = await ensure(host, rt, ["desktop"], plan=plan_payload, respect_plan=True)
    assert rt.written_plan == plan_payload
    assert rt.network_events[0][0] == "enter"
    assert "dl.google.com" in rt.network_events[0][1]
    assert "archive.ubuntu.com" in rt.network_events[0][1]
    assert rt.network_events[1][0] == "exit"
    assert status["layers"]["desktop"]["state"] == "ready"
    assert any(
        argv == ["ensure", "--respect-plan", "system-base", "computer-use", "desktop"]
        for _, argv in rt.calls
    )

    # Open egress: never touches network policy
    rt_open = FakeLayeredRuntime(open_egress=True)
    await ensure(host, rt_open, ["desktop"], plan=plan_payload)
    assert rt_open.network_events == []


@pytest.mark.asyncio
async def test_ensure_restores_network_on_failure_and_ignores_outdated_without_looping():
    host = SimpleNamespace(resource={"resource_id": "pw-fail", "provisioning": "layers"})

    # Failure restores network and propagates error while failed receipt stays readable
    rt_fail = FakeLayeredRuntime(open_egress=False, fail_ensure=True)
    with pytest.raises(WorkerDisconnected):
        await ensure(host, rt_fail, ["desktop"])
    assert [ev[0] for ev in rt_fail.network_events] == ["enter", "exit"]
    receipt = await read(host, rt_fail)
    assert receipt["layers"]["desktop"]["state"] == "failed"

    # Outdated script version (older bundle on VM) does not fail or loop
    rt_outdated = FakeLayeredRuntime(
        open_egress=True,
        fail_ensure=False,
        status_override={
            "layers": {
                "system-base": {"available": 1, "installed": 1, "state": "ready"},
                "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                "desktop": {"available": 1, "installed": 1, "state": "outdated", "outdated": True},
            },
            "plan_written_at": "2026-12-08T10:00:00Z",
        },
    )
    out = await ensure(host, rt_outdated, ["desktop"])
    assert out["layers"]["desktop"]["state"] == "outdated"


@pytest.mark.asyncio
async def test_schedule_background_deduplicates_and_moment2_respects_entitlement():
    clear_background_tasks()
    try:
        gate = asyncio.Event()
        ensure_calls = 0

        class SlowRuntime(FakeLayeredRuntime):
            def __init__(self, **kw):
                super().__init__(**kw)
                self.installed = False

            async def run_layers(self, host, argv, *, stdin=None, timeout=120.0):
                nonlocal ensure_calls
                if argv[0] == "status":
                    return json.dumps(
                        {
                            "layers": {
                                "system-base": {"available": 1, "installed": 1, "state": "ready"},
                                "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                                "desktop": {
                                    "available": 1,
                                    "installed": 1 if self.installed else None,
                                    "state": "ready" if self.installed else "not_installed",
                                },
                            },
                            "plan_written_at": (self.written_plan or {}).get("written_at"),
                        }
                    )
                if argv[0] == "ensure":
                    ensure_calls += 1
                    await gate.wait()
                    self.installed = True
                return await super().run_layers(host, argv, stdin=stdin, timeout=timeout)

        row = {
            "id": "wb-1",
            "user_id": "u-1",
            "binding": {
                "provider": "sprites",
                "profile": "desktop",
                "artifact": "sha256:" + "a" * 64,
            },
            "resource": {
                "provider": "sprites",
                "api_version": "v1",
                "resource_id": "pw-dedupe",
                "provisioning": "layers",
            },
        }

        def factory(r):
            return SimpleNamespace(resource=r["resource"], runtime=SlowRuntime(open_egress=True))

        plan_payload = plan(PROFILES["desktop"], entitled=lambda _: True)

        t1 = schedule_background(row, factory, plan_payload, ids=("desktop",))
        t2 = schedule_background(row, factory, plan_payload, ids=("desktop",))
        assert t1 is t2
        assert "pw-dedupe" in BACKGROUND_TASKS
        gate.set()
        res = await t1
        assert res["layers"]["desktop"]["state"] == "ready"
        assert ensure_calls == 1
        await asyncio.sleep(0)
        assert "pw-dedupe" not in BACKGROUND_TASKS

        # Moment 2 helper skips non-layered computers completely
        legacy_row = {
            **row,
            "resource": {"provider": "sprites", "api_version": "v1", "resource_id": "pw-legacy"},
        }
        legacy_service = SimpleNamespace(
            channel_factory=lambda r: (_ for _ in ()).throw(
                AssertionError("Must not call for legacy")
            ),
            desktop_entitled=AsyncMock(return_value=(True, "paid")),
        )
        await schedule_post_ready_provisioning(legacy_service, legacy_row, org_id="org-1")
        legacy_service.desktop_entitled.assert_not_awaited()

        # Moment 2 on free org syncs not_entitled plan without scheduling desktop install
        # (the PuppyOne Host, no plan feature, still installs)
        free_rt = FakeLayeredRuntime(open_egress=True)
        free_service = SimpleNamespace(
            channel_factory=lambda r: SimpleNamespace(resource=r["resource"], runtime=free_rt),
            desktop_entitled=AsyncMock(return_value=(False, "desktop_plan_required")),
        )
        await schedule_post_ready_provisioning(free_service, row, org_id="org-free")
        await asyncio.sleep(0.05)
        assert free_rt.written_plan is not None
        assert free_rt.written_plan["layers"]["desktop"] == {
            "version": 1,
            "allowed": False,
            "reason": "not_entitled",
        }
        ensured = [argv for cmd, argv in free_rt.calls if cmd == "ensure"]
        assert ensured and all("desktop" not in argv for argv in ensured)
        assert all("host" in argv for argv in ensured)
    finally:
        clear_background_tasks()


@pytest.mark.asyncio
async def test_runner_moment4_passes_computer_use_and_schedules_background_on_layered_sprite(
    monkeypatch,
):
    from src.platform.agent.runtime.control.runner import RunSupervisor

    clear_background_tasks()
    try:
        rt = FakeLayeredRuntime(
            open_egress=True,
            status_override={
                "layers": {
                    "system-base": {"available": 1, "installed": 1, "state": "ready"},
                    "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                    "desktop": {"available": 1, "installed": None, "state": "not_installed"},
                },
                "plan_written_at": "2026-12-08T10:00:00Z",
            },
        )
        scheduled_calls: list[dict] = []
        entitled_flag = True

        async def fake_check_entitled(*, user_id, org_id, **kw):
            return entitled_flag, "paid_plan" if entitled_flag else "desktop_plan_required"

        def fake_schedule_background(row, factory, plan_payload, ids=("desktop",), **kw):
            scheduled_calls.append({"row": row, "plan": plan_payload, "ids": tuple(ids)})
            return None

        monkeypatch.setattr(
            "src.platform.agent.runtime.control.runner.check_desktop_entitled",
            fake_check_entitled,
        )
        monkeypatch.setattr(
            "src.platform.agent.runtime.control.runner.provisioning.schedule_background",
            fake_schedule_background,
        )

        row = {
            "id": "wb-run-1",
            "user_id": "user-1",
            "project_id": "proj-1",
            "binding": {
                "provider": "sprites",
                "profile": "desktop",
                "artifact": "sha256:" + "a" * 64,
                "api_version": "v1",
            },
            "resource": {
                "provider": "sprites",
                "api_version": "v1",
                "resource_id": "pw-run-1",
                "provisioning": "layers",
            },
        }
        supervisor = object.__new__(RunSupervisor)
        supervisor.run = {"id": "run-1", "user_id": "user-1", "project_id": "proj-1"}
        supervisor.context = SimpleNamespace(grant=SimpleNamespace(org_id="org-1"))
        supervisor.shared_tasks = SimpleNamespace(row=row)
        supervisor.worker = SimpleNamespace(resource=dict(row["resource"]), runtime=rt)

        # 1. Paid org, desktop not installed yet -> preparing + compat desktop_enabled=True + background scheduled
        desktop_enabled, cu = await supervisor._resolve_computer_use_config()
        assert desktop_enabled is True
        assert cu["state"] == "preparing"
        assert cu["reason"] == "not_installed"
        assert rt.written_plan["layers"]["desktop"]["allowed"] is True
        assert len(scheduled_calls) == 1
        assert scheduled_calls[0]["ids"] == ("desktop", "host")
        # Writing the plan and reading receipts is one remote exec per Agent run.
        assert [argv for _, argv in rt.calls] == [["plan", "--write", "--status"]]

        # 2. Free org -> not_enabled + desktop_enabled=False + NO background scheduled
        entitled_flag = False
        desktop_enabled_free, cu_free = await supervisor._resolve_computer_use_config()
        assert desktop_enabled_free is False
        assert cu_free == {"state": "not_enabled", "eta_seconds": None, "reason": "not_entitled"}
        assert len(scheduled_calls) == 1

        # 3. Legacy non-layered v1 Sprite -> computer_use=None, calls legacy is_desktop_installed
        entitled_flag = True
        legacy_row = {
            **row,
            "resource": {"provider": "sprites", "api_version": "v1", "resource_id": "pw-legacy-1"},
        }
        legacy_rt = SimpleNamespace(is_desktop_installed=AsyncMock(return_value=False))
        supervisor.shared_tasks = SimpleNamespace(row=legacy_row)
        supervisor.worker = SimpleNamespace(
            resource=dict(legacy_row["resource"]), runtime=legacy_rt
        )
        legacy_enabled, legacy_cu = await supervisor._resolve_computer_use_config()
        assert legacy_enabled is False
        assert legacy_cu is None
        legacy_rt.is_desktop_installed.assert_awaited_once()
    finally:
        clear_background_tasks()


@pytest.mark.asyncio
async def test_windows_reconcile_resolves_windows_desktop_and_enforces_d10_never_reinstall():
    """Windows reconciliation selects windows-* layers by (platform, feature) and NEVER reinstalls outdated layers (D10)."""
    clear_background_tasks()
    try:
        win_plan = plan(PROFILES["desktop"], entitled=lambda _: True, platform="windows")
        assert set(win_plan["layers"]) == {
            "windows-system-base",
            "windows-computer-use",
            "windows-desktop",
        }

        win_row = {
            "id": "wb-win-1",
            "user_id": "u-win-1",
            "binding": {
                "provider": "docker",
                "profile": "desktop",
                "platform": "windows",
                "artifact": "win-image-v1",
            },
            "resource": {
                "provider": "docker",
                "platform": "windows",
                "resource_id": "win-d10-1",
                "provisioning": "layers",
            },
        }

        # 1. Default schedule_background (ids omitted) resolves ("windows-desktop",) from platform+feature
        captured_calls: list[list[str]] = []

        class WinFakeRuntime(FakeLayeredRuntime):
            async def run_layers(self, host, argv, *, stdin=None, timeout=120.0):
                captured_calls.append(list(argv))
                if argv[0] == "status" or (argv[0] == "plan" and "--status" in argv):
                    if stdin:
                        self.written_plan = json.loads(stdin)
                    return json.dumps(self.status_override)
                return await super().run_layers(host, argv, stdin=stdin, timeout=timeout)

        rt_fresh = WinFakeRuntime(
            open_egress=True,
            status_override={
                "layers": {
                    "windows-system-base": {"available": 1, "installed": 1, "state": "ready"},
                    "windows-computer-use": {"available": 1, "installed": 1, "state": "ready"},
                    "windows-desktop": {
                        "available": 1,
                        "installed": None,
                        "state": "not_installed",
                    },
                }
            },
        )
        task = schedule_background(
            win_row,
            lambda r: SimpleNamespace(resource=r["resource"], runtime=rt_fresh),
            win_plan,
        )
        assert task is not None
        await task
        assert any(
            argv
            == [
                "ensure",
                "--respect-plan",
                "windows-system-base",
                "windows-computer-use",
                "windows-desktop",
            ]
            for argv in captured_calls
        )

        # 2. D10 Never Reinstall: when an already-installed Windows computer sees a bumped plan version
        #    and reports state="outdated", check_first=True returns immediately WITHOUT running `ensure`
        #    and WITHOUT modifying binding["artifact"] / swapping the image.
        captured_calls.clear()
        bumped_plan = {
            "written_at": "2026-12-09T01:00:00Z",
            "layers": {
                "windows-system-base": {"version": 1, "allowed": True, "reason": None},
                "windows-computer-use": {"version": 1, "allowed": True, "reason": None},
                "windows-desktop": {"version": 2, "allowed": True, "reason": None},
            },
        }
        rt_outdated = WinFakeRuntime(
            open_egress=False,
            status_override={
                "layers": {
                    "windows-system-base": {"available": 1, "installed": 1, "state": "ready"},
                    "windows-computer-use": {"available": 1, "installed": 1, "state": "ready"},
                    "windows-desktop": {
                        "available": 1,
                        "installed": 1,
                        "state": "outdated",
                        "outdated": True,
                    },
                }
            },
        )
        host = SimpleNamespace(resource=dict(win_row["resource"]))
        res = await ensure(
            host,
            rt_outdated,
            ["windows-desktop"],
            plan=bumped_plan,
            respect_plan=True,
            check_first=True,
        )
        assert res["layers"]["windows-desktop"]["state"] == "outdated"
        assert not any(argv[0] == "ensure" for argv in captured_calls), (
            f"D10 violated: outdated Windows layer triggered reinstall: {captured_calls}"
        )
        assert rt_outdated.network_events == []
        assert win_row["binding"]["artifact"] == "win-image-v1"

        # 3. Moment 2/3 post-ready hook skips already-outdated Windows computers (never reinstalls)
        win_row_outdated = {
            **win_row,
            "resource": {
                **win_row["resource"],
                "layers": {"windows-desktop": {"version": 1, "state": "outdated"}},
            },
        }
        called_factory = False

        def unexpected_factory(_r):
            nonlocal called_factory
            called_factory = True
            raise AssertionError(
                "Must not schedule background provisioning for outdated Windows layer"
            )

        svc = SimpleNamespace(
            channel_factory=unexpected_factory,
            desktop_entitled=AsyncMock(return_value=(True, None)),
        )
        await schedule_post_ready_provisioning(
            svc, win_row_outdated, org_id="org-1", only_if_missing_desktop=True
        )
        assert called_factory is False
    finally:
        clear_background_tasks()
