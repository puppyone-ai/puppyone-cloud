"""The PuppyOne Host layer for cloud computers, staged but not yet provisioned.

`agent-worker/host/` holds a provisioning layer in the format of
`agent-worker/layers/*`: it installs the headless `puppyone-host` program from
the image's assets and a launcher that runs it with device keys in files and
chat records in the Cloud. It is not in `layers/` yet, so no computer's
plan.json changes until the rollout is decided (host-migration PLAN §6).
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
from pathlib import Path

import pytest

from src.platform.sandbox import catalog
from src.platform.sandbox.catalog.loader import SandboxFeature
from src.platform.sandbox.provisioning.layers import _validate_layer_dict, load_layers

STAGED = Path(__file__).resolve().parents[4] / "agent-worker" / "host"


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


def test_the_staged_host_layer_is_a_valid_layer_once_its_feature_exists(monkeypatch):
    raw = json.loads((STAGED / "layer.json").read_text(encoding="utf-8"))
    monkeypatch.setitem(catalog.FEATURES, "puppyone_host",
                        SandboxFeature("puppyone_host", "puppyone_host"))
    layer = _validate_layer_dict("host", raw)
    assert layer.feature == "puppyone_host"
    assert layer.needs == ("system-base",)
    assert layer.when == "create"
    assert layer.platforms == ("linux",)
    assert "registry.npmjs.org" in layer.network


def test_no_computer_is_provisioned_with_the_host_yet():
    assert "host" not in load_layers()
    assert "puppyone_host" not in catalog.FEATURES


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

    # The launcher runs the headless Host with Cloud records for the deployment it is given.
    started = subprocess.run(
        ["/bin/sh", str(launcher)],
        env={**env, "PUPPYONE_HOST_DEPLOYMENT": "https://api.puppyone.ai/api/v1"},
        capture_output=True, text=True, check=True, timeout=10,
    )
    assert started.stdout.split() == [
        "puppyone-host", "--headless", "--records", "cloud",
        "--data-dir", str(data), "--deployment", "https://api.puppyone.ai/api/v1",
    ]
    # Without a deployment it refuses to start rather than guess one.
    refused = subprocess.run(["/bin/sh", str(launcher)], env=env, capture_output=True, text=True,
                             timeout=10)
    assert refused.returncode != 0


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
