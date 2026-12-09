"""Guest platform slot: Linux and Windows are available, macOS stays reserved."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import get_args
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from src.platform.sandbox import (
    GUEST_PLATFORMS,
    STREAM_COMMANDS,
    PlatformUnavailable,
    guest_platform,
    guest_platform_for,
    load_catalog,
    platform_family,
    read_binding_metadata,
)
from src.platform.sandbox.catalog.loader import CATALOG_DIR, OSFamily
from src.platform.sandbox.platforms import available_families, require_available
from src.platform.sandbox.provisioning import layers as provisioning_layers
from src.platform.workspace.execution.pi_worker import PiWorker
from src.platform.workspace.execution.shell import WorkspaceShell
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.execution.workbench_task import WorkbenchTask

LAYERS_DIR = Path(__file__).resolve().parents[4] / "agent-worker" / "layers"

# Exact argv the backend sent to Linux computers before the guest platform slot existed.
LEGACY_LINUX_STREAM_COMMANDS = {
    "screen": ["node", "/opt/puppyone-agent/desktop-relay.mjs"],
    "screen_signal": ["node", "/opt/puppyone-agent/desktop-signal-relay.mjs"],
    "agent_exec": ["node", "/opt/puppyone-agent/exec-relay.mjs"],
}


def _fake_adapter(name="docker"):
    return SimpleNamespace(
        name=name,
        artifact=Mock(return_value="img"),
        initialize=Mock(),
        running_connection=AsyncMock(),
        connect_task=AsyncMock(),
        open_channel=AsyncMock(),
    )


def _row(binding_extra=None, provider="docker"):
    return {
        "id": str(uuid4()),
        "generation": str(uuid4()),
        "project_id": "p",
        "is_default": True,
        "agent_registration_id": None,
        "workbench_kind": "project_host",
        "host_workbench_id": None,
        "internet_access": False,
        "state": "running",
        "binding": {
            "provider": provider,
            "profile": "base",
            "artifact": "img@sha256:" + "a" * 64,
            **(binding_extra or {}),
        },
        "resource": None,
    }


def test_families_agree_across_catalog_layers_and_platforms():
    assert set(GUEST_PLATFORMS) == set(get_args(OSFamily))
    assert frozenset(GUEST_PLATFORMS) == provisioning_layers.VALID_PLATFORMS
    assert available_families() == frozenset({"linux", "windows"})
    assert GUEST_PLATFORMS["linux"].status == "available"
    assert GUEST_PLATFORMS["linux"].reserved_reason is None
    assert GUEST_PLATFORMS["windows"].status == "available"
    assert GUEST_PLATFORMS["windows"].reserved_reason is None
    assert GUEST_PLATFORMS["macos"].status == "reserved"
    assert GUEST_PLATFORMS["macos"].reserved_reason
    assert (
        GUEST_PLATFORMS["linux"].tunnel_credential_file
        == "/run/puppyone-workbench/tunnel/reconnect.cred"
    )
    assert (
        GUEST_PLATFORMS["windows"].tunnel_credential_file
        == "C:\\ProgramData\\PuppyOne\\run\\tunnel\\reconnect.cred"
    )
    assert (
        GUEST_PLATFORMS["macos"].tunnel_credential_file
        == "/Library/Application Support/PuppyOne/run/tunnel/reconnect.cred"
    )


def test_linux_stream_commands_are_unchanged():
    assert STREAM_COMMANDS == LEGACY_LINUX_STREAM_COMMANDS
    assert guest_platform("linux").stream_commands == LEGACY_LINUX_STREAM_COMMANDS


@pytest.mark.parametrize("provider", ["docker", "fly", "sprites", "e2b"])
def test_workbench_channels_start_the_same_linux_entries(provider):
    row = _row(provider=provider)
    lifecycle = WorkbenchChannel(row, store=Mock())
    files = WorkbenchChannel(row, purpose="files", store=Mock())
    assert lifecycle.control_command() == [
        "node",
        "/opt/puppyone-agent/workbench-lifecycle.mjs",
        lifecycle.workbench_id,
        lifecycle.generation,
    ]
    assert files.control_command() == ["node", "/opt/puppyone-agent/workbench-file-client.mjs"]


def test_new_linux_binding_and_legacy_binding_start_identical_commands():
    legacy = WorkbenchChannel(_row(), purpose="files", store=Mock())
    tagged = WorkbenchChannel(
        _row({"platform": "linux", "os_version": "debian-12"}), purpose="files", store=Mock()
    )
    assert legacy.control_command() == tagged.control_command()


def test_pi_worker_task_and_shell_start_the_same_linux_entries():
    worker = PiWorker(str(uuid4()), "p", adapter=_fake_adapter(), store=Mock())
    assert worker.control_command() == ["node", "/opt/puppyone-agent/controller.mjs"]

    execution, workbench, generation = (str(uuid4()) for _ in range(3))
    task = WorkbenchTask(
        execution,
        "p",
        workbench_id=workbench,
        generation=generation,
        task_uid=20001,
        adapter=_fake_adapter(),
        store=Mock(),
    )
    assert task.control_command() == [
        "node",
        "/opt/puppyone-agent/workbench-controller.mjs",
        "20001",
        workbench,
        generation,
        execution,
    ]

    identity, project = str(uuid4()), str(uuid4())
    connection = dict(
        id=identity,
        workbench_id=workbench,
        generation=generation,
        task_uid=20001,
        project_id=project,
        binding={"provider": "docker", "artifact": "pinned"},
        resource=dict(
            task_execution_id=identity,
            task_uid=20001,
            workbench_id=workbench,
            workbench_generation=generation,
            project_id=project,
            provider="docker",
        ),
    )
    shell = WorkspaceShell(connection, adapter=_fake_adapter())
    assert shell.control_command() == [
        "node",
        "/opt/puppyone-agent/workbench-shell.mjs",
        "20001",
        workbench,
        generation,
        identity,
    ]


def test_hosts_follow_the_binding_platform():
    files = WorkbenchChannel(_row({"platform": "windows"}), purpose="files", store=Mock())
    assert files.control_command() == [
        "node.exe",
        "C:\\ProgramData\\PuppyOne\\agent\\workbench-file-client.mjs",
    ]
    task = WorkbenchTask(
        str(uuid4()),
        "p",
        workbench_id=str(uuid4()),
        generation=str(uuid4()),
        task_uid=20001,
        adapter=_fake_adapter(),
        platform="windows",
        store=Mock(),
    )
    assert task.control_command()[:2] == [
        "node.exe",
        "C:\\ProgramData\\PuppyOne\\agent\\workbench-controller.mjs",
    ]


def test_platform_family_reads_bindings_like_placement():
    assert platform_family(None) == "linux"
    assert platform_family({"provider": "fly"}) == "linux"
    assert platform_family({"platform": "Windows "}) == "windows"
    assert platform_family({}, {"platform": "macos"}) == "macos"
    assert guest_platform_for({"platform": "windows"}).family == "windows"
    for binding in ({"provider": "fly"}, {"platform": "linux", "os_version": "debian-12"}):
        assert platform_family(binding) == read_binding_metadata(binding).platform
    with pytest.raises(ValueError):
        guest_platform("solaris")


def test_reserved_platforms_refuse_to_be_required():
    assert require_available(guest_platform("linux")).family == "linux"
    assert require_available(guest_platform("windows")).family == "windows"
    with pytest.raises(PlatformUnavailable, match="reserved"):
        require_available(guest_platform("macos"))


@pytest.mark.parametrize("entry", ["", "a/b", "a\\b", "controller.mjs"])
def test_agent_command_takes_bare_entry_names(entry):
    with pytest.raises(ValueError):
        guest_platform("linux").agent_command(entry)


def test_layer_hashed_files_follow_declared_platforms():
    assert provisioning_layers.HASHED_LAYER_FILES == ("layer.json", "install.sh", "check.sh")
    assert (
        provisioning_layers.layer_hashed_files(["linux"]) == provisioning_layers.HASHED_LAYER_FILES
    )
    assert provisioning_layers.layer_hashed_files(["linux", "macos"]) == (
        "layer.json",
        "install.sh",
        "check.sh",
    )
    assert provisioning_layers.layer_hashed_files(["windows", "linux"]) == (
        "layer.json",
        "install.sh",
        "check.sh",
        "install.ps1",
        "check.ps1",
    )


def _write_layer(root: Path, layer_id: str, platforms: list[str], files: dict[str, str]):
    layer_dir = root / layer_id
    layer_dir.mkdir(parents=True)
    meta = {
        "id": layer_id,
        "version": 1,
        "needs": [],
        "feature": None,
        "when": "create",
        "network": [],
        "timeout_seconds": 60,
        "platforms": platforms,
    }
    (layer_dir / "layer.json").write_text(json.dumps(meta), encoding="utf-8")
    for name, body in files.items():
        (layer_dir / name).write_text(body, encoding="utf-8")
    return layer_dir


def test_layer_declaring_windows_must_ship_powershell_scripts(tmp_path):
    _write_layer(tmp_path, "base", ["linux", "windows"], {"install.sh": "#", "check.sh": "#"})
    lock = {"base": {"version": 1, "sha256": "0" * 64}}
    (tmp_path / "versions.lock.json").write_text(json.dumps(lock), encoding="utf-8")
    with pytest.raises(ValueError, match=r"lacks install\.ps1"):
        provisioning_layers.verify_versions_lock(tmp_path)


def test_layers_and_catalog_load_from_the_api_image_file_set(tmp_path):
    # backend/.dockerignore ships only layer.json and versions.lock.json to the API
    # image; the release job imports load_layers there. Scripts must stay optional.
    image_layers = tmp_path / "layers"
    image_layers.mkdir()
    shutil.copy(LAYERS_DIR / "versions.lock.json", image_layers / "versions.lock.json")
    for meta in LAYERS_DIR.glob("*/layer.json"):
        (image_layers / meta.parent.name).mkdir()
        shutil.copy(meta, image_layers / meta.parent.name / "layer.json")
    assert not list(image_layers.glob("*/*.sh"))

    loaded = provisioning_layers.load_layers(image_layers)
    assert set(loaded) >= {"system-base", "computer-use", "desktop"}
    assert set(loaded) == set(provisioning_layers.load_layers(LAYERS_DIR))
    load_catalog(layers_dir=image_layers)


@pytest.mark.skipif(shutil.which("node") is None, reason="node is required for lock.mjs parity")
def test_python_and_lock_mjs_agree_on_platform_scripts_and_hashes(tmp_path):
    lock = LAYERS_DIR / "lock.mjs"
    layer_dir = _write_layer(
        tmp_path,
        "base",
        ["windows", "linux"],
        {"install.sh": "a", "check.sh": "b", "install.ps1": "c", "check.ps1": "d"},
    )
    script = (
        f"import {{ PLATFORM_SCRIPTS, hashLayerDir }} from {json.dumps(lock.as_uri())};"
        f"console.log(JSON.stringify({{scripts: PLATFORM_SCRIPTS,"
        f" hash: await hashLayerDir({json.dumps(str(layer_dir))})}}));"
    )
    out = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    result = json.loads(out)
    assert result["scripts"] == {
        family: list(platform.layer_scripts.files) for family, platform in GUEST_PLATFORMS.items()
    }
    assert list(result["scripts"]) == list(GUEST_PLATFORMS)
    assert result["hash"] == provisioning_layers.hash_layer_dir(layer_dir)


def test_repository_layers_and_lock_are_unchanged():
    provisioning_layers.verify_versions_lock(LAYERS_DIR)


def _catalog_copy(tmp_path: Path) -> Path:
    target = tmp_path / "catalog"
    shutil.copytree(CATALOG_DIR, target, ignore=shutil.ignore_patterns("*.py", "__pycache__"))
    return target


def test_catalog_refuses_enabled_offering_on_a_reserved_platform(tmp_path):
    root = _catalog_copy(tmp_path)
    versions = json.loads((root / "os_versions.json").read_text(encoding="utf-8"))
    versions["macos-15"] = {
        "family": "macos",
        "display_name": "macOS 15",
        "arch": ["arm64"],
        "status": "available",
        "supported_until": "2028-09-01",
        "agent_runtime": True,
        "computer_use": True,
        "known_issues": [],
    }
    (root / "os_versions.json").write_text(json.dumps(versions), encoding="utf-8")
    offerings_path = root / "offerings" / "docker.json"
    offerings = json.loads(offerings_path.read_text(encoding="utf-8"))
    template = dict(offerings[0])
    template.update({"os_version": "macos-15", "arch": "arm64", "status": "enabled"})
    offerings.append(template)
    offerings_path.write_text(json.dumps(offerings), encoding="utf-8")

    with pytest.raises(ValueError, match="guest platform is not available"):
        load_catalog(root, layers_dir=LAYERS_DIR)

    # Disabled and explicitly not offered, the reserved family without layers is still rejected.
    offerings[-1]["status"] = "disabled"
    offerings_path.write_text(json.dumps(offerings), encoding="utf-8")
    versions["macos-15"]["not_offered"] = True
    (root / "os_versions.json").write_text(json.dumps(versions), encoding="utf-8")
    with pytest.raises(ValueError, match="lack provisioning layers"):
        load_catalog(root, layers_dir=LAYERS_DIR)


def test_shipped_catalog_still_loads():
    catalog = load_catalog()
    assert {catalog.os_versions[o.os_version].family for o in catalog.offerings.values()} == {
        "linux"
    }
    enabled_windows = [
        o
        for o in catalog.offerings.values()
        if catalog.os_versions[o.os_version].family == "windows" and o.status == "enabled"
    ]
    assert enabled_windows == []
