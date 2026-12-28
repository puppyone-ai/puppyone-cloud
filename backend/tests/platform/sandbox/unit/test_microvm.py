"""Exercise placement, persisted workbench channels and the engine boundary."""

import json
from uuid import uuid4

import pytest

from src.composition.deployment import describe_deployment
from src.config import settings
from src.platform.sandbox import ComputerRequest, runtime_provider, select_computer
from src.platform.sandbox.errors import WorkerDisconnected, WorkspaceUnavailable
from src.platform.sandbox.identity import bound_provider
from src.platform.sandbox.registry import binding_capabilities, workbench_mount_env
from src.platform.workspace.execution.workbench_host import WorkbenchChannel

IMAGE = "local/worker@sha256:" + "f" * 64
IMAGE_ID = "sha256:" + "c" * 64


@pytest.fixture
def vm(monkeypatch):
    for name, value in {
        "CLOUD_COMPUTE_ENABLED": True,
        "CLOUD_AGENT_SANDBOX_PROVIDER": "microvm",
        "CLOUD_AGENT_MICROVM_IMAGE": IMAGE,
        "CLOUD_AGENT_MICROVM_TARGET_ID": "lab",
        "CLOUD_AGENT_SANDBOX_PROFILE": "base",
        "CLOUD_AGENT_COLLAB_MODE": "shared_machine",
        "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS": "",
        "DOCKER_ROOTLESS_WORKBENCH": False,
    }.items():
        monkeypatch.setattr(settings, name, value)
    return runtime_provider()


def test_vm_binding_follows_the_resource(vm, monkeypatch):
    decision = select_computer()
    binding = decision.binding()
    assert binding["artifact"] == IMAGE and binding["target_id"] == "lab"
    assert "api_version" not in binding
    assert binding_capabilities(binding).topology == "single_host"
    assert workbench_mount_env(binding, {}, host_workbench_id=str(uuid4())) == {}
    public = describe_deployment(settings)["capabilities"]
    assert public["cloudComputers"] and not public["cloudScreen"] and not public["isolatedAgents"]
    with pytest.raises(ValueError):
        select_computer(ComputerRequest(profile="desktop"))
    with pytest.raises(WorkspaceUnavailable):
        runtime_provider("docker")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    assert bound_provider(binding, {"target_id": "lab", "image_id": IMAGE_ID}) == "microvm"
    with pytest.raises(ValueError, match="target"):
        bound_provider(binding, {"target_id": "different"})
    with pytest.raises(WorkspaceUnavailable):
        runtime_provider("microvm")


def channel():
    return WorkbenchChannel(
        {
            "id": str(uuid4()),
            "project_id": str(uuid4()),
            "generation": str(uuid4()),
            "resource": {},
            "is_default": True,
            "binding": select_computer().binding(),
        }
    )


@pytest.mark.asyncio
async def test_vm_create_cold_pause_resume_and_one_project_mount(vm, monkeypatch):
    host = channel()
    assert host.resource["target_id"] == "lab"
    calls = []
    generation = host.resource["workbench_generation"]

    async def engine(*args):
        calls.append(args)
        if args[0] == "info":
            return json.dumps({"kata": {"runtimeType": "/opt/kata/bin/containerd-shim-kata-v2"}})
        if args[0] == "image":
            return json.dumps([{"Id": IMAGE_ID}])
        if args[0] == "container":
            return json.dumps(
                [
                    {
                        "Config": {
                            "Labels": {"puppyone.target": "lab", "puppyone.generation": generation}
                        },
                        "Image": IMAGE_ID,
                        "State": {
                            "Running": not any(c[0] == "stop" for c in calls),
                            "Paused": False,
                        },
                        "HostConfig": {"Runtime": "kata"},
                    }
                ]
            )
        return ""

    monkeypatch.setattr(vm, "_docker", engine)
    await vm.preflight(IMAGE)
    await vm.allocate(host)
    create = next(c for c in calls if c[0] == "create")
    assert create[create.index("--runtime") + 1] == "kata" and "--network=none" in create
    assert sum(v.endswith("target=/workspace") for v in create) == 1
    assert all("type=bind" not in v and "HOST_EXPORT" not in v for v in create)
    assert not vm.capabilities.streams and not vm.capabilities.preserves_processes
    await vm.pause(host)
    await vm.resume(host)
    assert [c[0] for c in calls if c[0] in {"stop", "pause", "start"}] == ["start", "stop", "start"]


@pytest.mark.asyncio
async def test_vm_fails_before_mutation_if_runtime_or_owner_is_wrong(vm, monkeypatch):
    calls = []

    async def engine(*args):
        calls.append(args)
        if args[0] == "info":
            return '{"runc": {"path":"runc"}, "kata": {"path":"runc"}}'
        return '[{"Config":{"Labels":{}},"HostConfig":{"Runtime":"runc"}}]'

    monkeypatch.setattr(vm, "_docker", engine)
    host = channel()
    with pytest.raises(RuntimeError, match="Kata"):
        await vm.allocate(host)
    with pytest.raises(WorkerDisconnected):
        await vm.cleanup(host.resource)
    host.host_workbench_id = str(uuid4())
    with pytest.raises(ValueError, match="single headless"):
        await vm.allocate(host)
    assert [c[0] for c in calls] == ["info", "container"]


def test_retained_vm_can_resume_but_does_not_attract_new_placements(vm, monkeypatch):
    binding = select_computer().binding()
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", IMAGE)
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "microvm")
    assert select_computer().provider == "sprites_v2"
    resource = {"provider": "microvm", "target_id": "lab", "image_id": IMAGE_ID}
    old = runtime_provider(bound_provider(binding, resource))
    old.validate(binding["artifact"], resource)
    assert old.name == "microvm"
    assert binding_capabilities(binding, resource).host_export_transport == "none"
    with pytest.raises(WorkspaceUnavailable):
        runtime_provider("docker")


@pytest.mark.asyncio
async def test_retirement_retries_do_not_remove_foreign_volumes(vm, monkeypatch):
    host = channel()
    calls = []

    async def engine(*args):
        calls.append(args)
        if args[0] == "container":
            raise RuntimeError("No such container")

    monkeypatch.setattr(vm, "_docker", engine)
    with pytest.raises(ValueError):
        await vm.destroy_workspace({**host.resource, "resource_id": "foreign"})
    assert calls == []
    await vm.destroy_workspace(host.resource)
    generation = host.resource["workbench_generation"]
    assert calls[1:] == [
        ("volume", "rm", "-f", f"puppyone-workbench-{kind}-{generation}")
        for kind in ("files", "control")
    ]
