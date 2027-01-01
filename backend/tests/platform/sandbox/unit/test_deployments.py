"""Exercise the same placement, runtime channel, service plans and public status path as production."""

from uuid import uuid4

import pytest

from src.config import settings
from src.platform import sandbox
from src.platform.sandbox.integrations.sprites.policy import (
    select_policy_profile,
    task_internet_mode,
)
from src.platform.sandbox.providers.sprites_v2.services import build_services_for_host
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.lifecycle import new_binding

IMAGE = "example.invalid/worker@sha256:" + "c" * 64


@pytest.fixture
def machine(monkeypatch):
    for name, value in {
        "SANDBOX_PROVIDER": "sprites_v2",
        "SPRITES_IMAGE": IMAGE,
        "SPRITES_V2_SINGLE_IMAGE": IMAGE.replace("worker", "single"),
        "SPRITES_V2_TOKEN": "fixture",
        "SPRITES_IMAGE_AUTH": "",
    }.items():
        monkeypatch.setattr(settings, "CLOUD_AGENT_" + name, value)
    return dict(
        project_id="project",
        user_id="owner",
        is_default=True,
        id=str(uuid4()),
        generation=str(uuid4()),
        workbench_kind="project_host",
        internet_access=True,
        state="retired",
        binding={},
        resource=None,
        sandbox_deployment="sprites_v2_single",
    )


@pytest.mark.parametrize("pin", ["sprites_v2_single", "sprites_v2_isolated", None])
def test_end_to_end_placement_to_service_manifest(machine, pin):
    machine["sandbox_deployment"] = pin
    single = pin == "sprites_v2_single"
    assert (sandbox.row_capabilities(machine).topology == "single_host") is single
    binding = new_binding(sandbox.runtime_provider(), machine)
    assert binding.get("deployment") == pin
    assert binding["topology"] == ("single_host" if single else "host_and_agents")
    assert binding["profile"] == ("desktop" if single else "base")
    assert binding["artifact"] == (IMAGE.replace("worker", "single") if single else IMAGE)
    assert binding["workspace_link"] == ("none" if single else "provider_service")
    row = dict(machine, state="allocating", binding=binding)
    assert sandbox.row_capabilities(row).topology == binding["topology"]
    channel = WorkbenchChannel(row)
    mode = task_internet_mode(select_policy_profile(channel))
    services = build_services_for_host(channel, internet_mode=mode)
    env = services["puppyone-files"]["process"]["env"]
    if single:
        assert set(services) == {"puppyone-files"}
        assert env["PUPPYONE_COMPUTER_ROLE"] == "combined"
        assert mode == "open"
        assert "puppyone_host" in env["PUPPYONE_SANDBOX_FEATURES"]
        assert env["PUPPYONE_PERSIST_HOME"] == "1"
        assert env["PUPPYONE_WORKSPACE_MOUNT_MODE"] == "local"
        assert not any("EXPORT" in key for key in env)
    else:
        assert "workspace" in services
        assert env["PUPPYONE_COMPUTER_ROLE"] == "files_only"
        assert mode == "restricted"


@pytest.mark.parametrize(
    "change",
    [
        {"deployment_version": 2},
        {"deployment": "invalid"},
        {"topology": "host_and_agents"},
        {"workspace_link": "provider_service"},
        {"deployment_version": True},
    ],
)
def test_conflicting_binding_fails_before_allocation(machine, change):
    binding = new_binding(sandbox.runtime_provider(), machine)
    with pytest.raises(ValueError):
        sandbox.bound_provider({**binding, **change})


def test_children_and_implicit_downgrades_are_refused(machine):
    binding = new_binding(sandbox.runtime_provider(), machine)
    active = dict(machine, state="running", binding=binding)
    with pytest.raises(ValueError):
        new_binding(
            sandbox.runtime_provider(), {"workbench_kind": "personal_agent"}, host_row=active
        )
    with pytest.raises(ValueError):
        sandbox.row_capabilities(dict(active, sandbox_deployment="sprites_v2_isolated"))
    with pytest.raises(ValueError):
        sandbox.workbench_mount_env(binding, host_workbench_id=str(uuid4()))
    with pytest.raises(ValueError):
        sandbox.bound_provider(
            binding,
            {
                "provider": "sprites_v2",
                "deployment": "sprites_v2_isolated",
                "deployment_version": 1,
            },
        )


def test_deployment_is_never_downgraded_to_legacy_alias(machine, monkeypatch):
    from src.platform.sandbox.identity import binding_for_write

    binding = new_binding(sandbox.runtime_provider(), machine)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    assert binding_for_write(binding)["provider"] == "sprites_v2"


@pytest.mark.parametrize("explicit", [False, True])
def test_single_never_inherits_another_members_shell(machine, explicit):
    from types import SimpleNamespace

    from src.platform.workspace.screen.session import WorkspaceScreen
    from src.platform.workspace.service import WorkbenchAdmission, WorkspaceError

    machine["owner_deleted_at"] = None
    repo = SimpleNamespace(default=lambda *_: machine, get=lambda *_: machine)
    ctx = SimpleNamespace(project_id="project", user_id="owner", policy={"revision": 1})
    identity = machine["id"] if explicit else None

    def admit():
        return WorkbenchAdmission.admit(SimpleNamespace(repository=repo), ctx, identity)

    def screen():
        return WorkspaceScreen._validate_personal_agent_row(machine, ctx.user_id, ctx.project_id)

    assert admit() == screen() == machine
    ctx.user_id = "member"
    for route in (admit, screen):
        with pytest.raises(WorkspaceError, match="personal_agent_ownership_mismatch"):
            route()


def test_bootstrap_requires_current_guest_and_private_mount(machine):
    from src.platform.sandbox import provisioning

    resource = {}
    for capabilities in (
        {}, {"combined_host": True, "host_export": 0}, {"combined_host": 1, "host_export": 1},
        {"combined_host": 1, "host_export": False}, {"combined_host": 1.0, "host_export": 0},
    ):
        with pytest.raises(RuntimeError, match="combined_host"):
            provisioning.verify_host_bootstrap(machine, capabilities, resource)
    assert not resource
    assert not provisioning.image_host_ready({**machine, "resource": {"combined_host": True}})
    provisioning.verify_host_bootstrap(machine, {"combined_host": 1, "host_export": 0}, resource)
    assert provisioning.image_host_ready({**machine, "resource": resource})
    assert not provisioning.image_host_ready(
        {**machine, "resource": resource, "sandbox_deployment": None}
    )


def test_single_image_requires_explicit_digest_and_isolated_ignores_it(machine, monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_V2_SINGLE_IMAGE", "latest")
    with pytest.raises(ValueError, match="digest-pinned Single"):
        new_binding(sandbox.runtime_provider(), machine)
    machine["sandbox_deployment"] = None
    assert new_binding(sandbox.runtime_provider(), machine)["artifact"] == IMAGE


@pytest.mark.asyncio
async def test_single_allocation_cold_wake_and_enrollment_use_one_resource(machine, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from src.platform.sandbox import provisioning
    from src.platform.workspace.lifecycle import schedule_post_ready_provisioning

    runtime = sandbox.runtime_provider()
    binding = new_binding(runtime, machine)
    row = dict(machine, binding=binding, state="allocating")
    host = WorkbenchChannel(row)
    runtime.initialize(host)
    instances = {}

    async def create(spec):
        assert not instances
        instances[spec["name"]] = {**spec, "id": "allocated", "status": "running"}

    async def get(name, **_):
        return instances.get(name)

    api = SimpleNamespace(
        create_sprite=AsyncMock(side_effect=create),
        get_sprite=AsyncMock(side_effect=get),
        get_service=AsyncMock(return_value={"runtime": {"running": True}}),
        start_sprite=AsyncMock(),
        set_network_policy=AsyncMock(),
        keep_awake=AsyncMock(),
    )
    monkeypatch.setattr(runtime, "api", api)
    monkeypatch.setattr(runtime, "exec_client", SimpleNamespace(execute=AsyncMock()))
    monkeypatch.setattr(runtime, "rate_limiter", SimpleNamespace(acquire=AsyncMock()))
    await runtime.allocate(host)
    resource = host.resource
    name = resource["resource_id"]
    from src.platform.sandbox.registry import binding_capabilities

    assert binding_capabilities(None, resource).owner_only_execution
    assert binding_capabilities(None, resource).host_export_transport == "none"
    with pytest.raises(ValueError, match="Conflicting sandbox deployments"):
        WorkbenchChannel(dict(row, resource=dict(resource, deployment="sprites_v2_isolated")))
    assert set(instances[name]["services"]) == {"puppyone-files"}
    config = instances[name]["config"]
    assert config["max_cpus"] == host.machine_guest["cpus"]
    assert config["max_ram_gb"] * 1024 == host.machine_guest["memory_mb"]
    assert config["ephemeral_disk"] is False
    provisioning.verify_host_bootstrap(row, {"combined_host": 1, "host_export": 0}, resource)
    row.update(state="resuming", resource=resource)
    instances[name]["status"] = "warm"
    await runtime.resume(WorkbenchChannel(row))
    assert api.create_sprite.await_count == 1
    api.start_sprite.assert_awaited_once_with(name, cold=True)
    assert all(c.args[1] == "puppyone-files" for c in api.get_service.await_args_list)

    delivered = asyncio.Event()
    secret = {"code": "one-use-only", "deployment": "https://example.invalid/api/v1"}
    channel = SimpleNamespace(
        connect=AsyncMock(), close=AsyncMock(side_effect=delivered.set), control=AsyncMock()
    )
    service = SimpleNamespace(
        channel_factory=lambda _: channel,
        host_enrollment=AsyncMock(return_value=secret),
    )
    row["state"] = "running"
    await schedule_post_ready_provisioning(service, row)
    await asyncio.wait_for(delivered.wait(), 2)
    channel.control.assert_awaited_once_with("host-enrollment", secret, timeout=30)
    row["host_device_id"] = str(uuid4())
    await schedule_post_ready_provisioning(service, row)
    service.host_enrollment.assert_awaited_once_with(row["user_id"], row["id"])
    assert secret["code"] not in str(row)
    assert secret["code"] not in str(instances)


def test_files_only_sizing_does_not_override_combined_desktop():
    from src.platform.sandbox.providers.sprites_v2.images import guest_sizing

    profile = {"cpus": 3, "memory_mb": 4096}
    assert guest_sizing("project_host", profile) == (1, 1.0)
    assert guest_sizing("project_host", profile, combined=True) == (3, 4.0)
    with pytest.raises(ValueError):
        guest_sizing("personal_agent", profile, combined=True)
    with pytest.raises(ValueError):
        guest_sizing("project_host", None, combined=True)
