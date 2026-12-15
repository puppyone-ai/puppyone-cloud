"""The PuppyOne Host layer: every new Linux cloud computer carries a Host.

ADR-025 decision A. `agent-worker/layers/host/` installs the headless
`puppyone-host` program from the image's assets and a launcher that runs it
with device keys in files and chat records in the Cloud; the Host enrolls
itself with the one-time code the Cloud writes beside its state, and shares
the workspace. Every Linux Profile installs it right after the computer is
first ready (a background layer: a computer whose image predates the Host,
or whose install fails, still comes up, and the install is tried again).
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
from pathlib import Path

import pytest

from src.platform.sandbox import catalog
from src.platform.sandbox.provisioning.layers import (
    _validate_layer_dict,
    initial_plan_for_features,
    load_layers,
    plan,
)

STAGED = Path(__file__).resolve().parents[4] / "agent-worker" / "layers" / "host"


def _shim(directory: Path, name: str, body: str) -> None:
    path = directory / name
    path.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
    path.chmod(0o755)


def _installed(tmp_path: Path) -> dict[str, str]:
    """Runs install.sh against a scratch root, as root would, with the image's assets faked."""
    assets = tmp_path / "agent" / "host" / "bin"
    assets.mkdir(parents=True, exist_ok=True)
    _shim(assets, "puppyone-host", 'echo "puppyone-host $*"')
    shims = tmp_path / "shims"
    shims.mkdir(exist_ok=True)
    _shim(shims, "id", 'if [ "${1:-}" = "-u" ]; then echo 0; else exec /usr/bin/id "$@"; fi')
    _shim(shims, "chown", "exit 0")
    env = {
        **os.environ,
        "PATH": f"{shims}:{os.environ['PATH']}",
        "PUPPYONE_AGENT_ROOT": str(tmp_path / "agent"),
        "PUPPYONE_BIN_DIR": str(tmp_path / "bin"),
        "PUPPYONE_HOST_DATA_DIR": str(tmp_path / "data"),
    }
    subprocess.run(["/bin/sh", str(STAGED / "install.sh")], env=env, check=True, timeout=30)
    return env


def test_the_host_layer_is_a_valid_background_layer():
    raw = json.loads((STAGED / "layer.json").read_text(encoding="utf-8"))
    layer = _validate_layer_dict("host", raw)
    assert layer.feature == "puppyone_host"
    assert layer.needs == ("system-base",)
    assert layer.when == "background"
    assert layer.platforms == ("linux",)
    assert "registry.npmjs.org" in layer.network


def test_every_new_linux_computer_installs_the_host_once_it_is_ready():
    assert "host" in load_layers()
    for name, profile in catalog.PROFILES.items():
        planned = plan(profile, entitled=lambda _: True, platform="linux")["layers"]["host"]
        assert planned == {"version": 1, "allowed": True, "reason": None}, name
        # Not a plan entitlement decides: a free account's computer carries it too.
        assert plan(profile, entitled=lambda _: False, platform="linux")["layers"]["host"]["allowed"], name
    # Allocation never waits for it.
    created = initial_plan_for_features(catalog.PROFILES["base"].features, platform="linux")
    assert created["layers"]["host"] == {"version": 1, "allowed": False, "reason": "pending"}
    # Windows uses its own dependency tree.
    windows = plan(catalog.PROFILES["base"], entitled=lambda _: False, platform="windows")
    assert windows["layers"]["windows-host"]["allowed"]
    assert "host" not in plan(catalog.PROFILES["base"], entitled=None, platform="windows")["layers"]


def test_a_deployment_can_hold_the_host_back(monkeypatch):
    from src.config import settings

    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", "puppyone_host")
    planned = plan(catalog.PROFILES["base"], entitled=lambda _: True, platform="linux")["layers"]["host"]
    assert planned == {"version": 1, "allowed": False, "reason": "disabled"}


def test_the_scripts_parse():
    for name in ("install.sh", "check.sh"):
        subprocess.run(["/bin/sh", "-n", str(STAGED / name)], check=True, timeout=10)


def test_install_puts_the_host_and_its_launcher_in_place_and_check_passes(tmp_path):
    env = _installed(tmp_path)
    host = tmp_path / "bin" / "puppyone-host"
    launcher = tmp_path / "bin" / "puppyone-host-start"
    assert os.access(host, os.X_OK) and os.access(launcher, os.X_OK)
    data = tmp_path / "data"
    assert stat.S_IMODE(data.stat().st_mode) == 0o700
    subprocess.run(["/bin/sh", str(STAGED / "check.sh")], env=env, check=True, timeout=10)

    # Until the Cloud has written its deployment (with the enrollment code)
    # there is nothing to start: it says so (75), and the supervisor looks again.
    waiting = subprocess.run(["/bin/sh", str(launcher)], env=env, capture_output=True, text=True,
                             timeout=10)
    assert waiting.returncode == 75
    # Then it runs the headless Host with Cloud records for that deployment,
    # enrolling with the code beside its state, sharing the workspace and
    # keeping the Agent CLIs the image's version manifest pins installed.
    (data / "deployment").write_text("https://api.puppyone.ai/api/v1")
    started = subprocess.run(["/bin/sh", str(launcher)], env=env, capture_output=True, text=True,
                             check=True, timeout=10)
    assert started.stdout.split() == [
        "puppyone-host", "--headless", "--records", "cloud",
        "--data-dir", str(data), "--deployment", "https://api.puppyone.ai/api/v1",
        "--enroll-code-file", str(data / "enroll-code"), "--share", "/workspace",
        "--cli-manifest", str(tmp_path / "agent" / "agent-compute" / "catalog.json"),
    ]


def test_install_is_idempotent_and_refuses_without_the_image_assets(tmp_path):
    _installed(tmp_path)
    _installed(tmp_path)
    missing = tmp_path / "missing"
    shims = tmp_path / "shims"
    result = subprocess.run(
        ["/bin/sh", str(STAGED / "install.sh")],
        env={**os.environ, "PATH": f"{shims}:{os.environ['PATH']}",
             "PUPPYONE_AGENT_ROOT": str(missing), "PUPPYONE_BIN_DIR": str(tmp_path / "bin2"),
             "PUPPYONE_HOST_DATA_DIR": str(tmp_path / "data2")},
        capture_output=True, text=True, timeout=30,
    )
    assert result.returncode != 0
    assert "puppyone-host" in result.stderr
    assert not (tmp_path / "bin2" / "puppyone-host").exists()


@pytest.mark.parametrize("script", ["install.sh"])
def test_install_refuses_to_run_as_a_normal_user(tmp_path, script):
    if os.geteuid() == 0:
        pytest.skip("runs as root")
    result = subprocess.run(["/bin/sh", str(STAGED / script)], capture_output=True, text=True,
                            env={**os.environ, "PUPPYONE_AGENT_ROOT": str(tmp_path)}, timeout=10)
    assert result.returncode == 1
    assert "must run as root" in result.stderr
