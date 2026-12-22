"""Unit tests for declarative provisioning layer loading, validation, plans, and version lock."""

from __future__ import annotations

import ast
import json
import sys
from pathlib import Path

import pytest

from src.config import settings
from src.platform.sandbox import PROFILES
from src.platform.sandbox.provisioning.layers import (
    DEFAULT_LAYERS_DIR,
    background_layer_ids,
    create_layer_ids,
    desktop_layer_id,
    feature_layer_ids,
    initial_plan_for_features,
    layers_for_feature,
    layers_for_platform,
    load_layers,
    order,
    plan,
    required_network_domains,
    verify_versions_lock,
)

REPO_BACKEND = Path(__file__).resolve().parents[4]


def _write_layer(
    root: Path, layer_id: str, meta: dict, install: str = "#!/bin/sh\n", check: str = "#!/bin/sh\n"
):
    layer_dir = root / layer_id
    layer_dir.mkdir(parents=True, exist_ok=True)
    (layer_dir / "layer.json").write_text(json.dumps(meta), encoding="utf-8")
    (layer_dir / "install.sh").write_text(install, encoding="utf-8")
    (layer_dir / "check.sh").write_text(check, encoding="utf-8")


def test_real_layers_load_order_and_versions_lock_pass():
    layers = load_layers()
    assert set(layers) == {
        "system-base",
        "computer-use",
        "desktop",
        "host",
        "windows-system-base",
        "windows-computer-use",
        "windows-desktop",
        "windows-host",
    }
    linux_layers = layers_for_platform("linux", layers=layers)
    windows_layers = layers_for_platform("windows", layers=layers)
    assert set(linux_layers) == {"system-base", "computer-use", "desktop", "host"}
    assert set(windows_layers) == {
        "windows-system-base",
        "windows-computer-use",
        "windows-desktop",
        "windows-host",
    }
    assert all(layer.platforms == ("linux",) for layer in linux_layers.values())
    assert all(layer.platforms == ("windows",) for layer in windows_layers.values())
    assert desktop_layer_id("linux", layers=layers) == "desktop"
    assert desktop_layer_id("windows", layers=layers) == "windows-desktop"
    assert feature_layer_ids("linux", "desktop", layers=layers) == ("computer-use", "desktop")
    assert feature_layer_ids("windows", "desktop", layers=layers) == (
        "windows-computer-use",
        "windows-desktop",
    )
    assert set(layers_for_feature("windows", "desktop", when="create", layers=layers)) == {
        "windows-computer-use"
    }
    assert order(["desktop"], layers=layers) == ["system-base", "computer-use", "desktop"]
    assert order(["computer-use"], layers=layers) == ["system-base", "computer-use"]
    assert order(["windows-desktop"], layers=layers) == [
        "windows-system-base",
        "windows-computer-use",
        "windows-desktop",
    ]
    assert required_network_domains(["computer-use"], layers=layers) == (
        "archive.ubuntu.com",
        "security.ubuntu.com",
        "*.ubuntu.com",
    )
    assert "dl.google.com" in required_network_domains(["desktop"], layers=layers)
    assert "github.com" in required_network_domains(["windows-computer-use"], layers=layers)
    verify_versions_lock(DEFAULT_LAYERS_DIR)


def test_layer_platforms_defaults_to_linux_and_rejects_invalid(tmp_path):
    default_dir = tmp_path / "default"
    _write_layer(
        default_dir,
        "a",
        {
            "id": "a",
            "version": 1,
            "needs": [],
            "feature": None,
            "when": "create",
            "network": [],
            "timeout_seconds": 10,
        },
    )
    loaded = load_layers(default_dir)
    assert loaded["a"].platforms == ("linux",)

    bad_dir = tmp_path / "bad_platforms"
    _write_layer(
        bad_dir,
        "a",
        {
            "id": "a",
            "version": 1,
            "needs": [],
            "feature": None,
            "when": "create",
            "network": [],
            "timeout_seconds": 10,
            "platforms": ["plan9"],
        },
    )
    with pytest.raises(ValueError, match="platforms must be a non-empty list"):
        load_layers(bad_dir)


def test_versions_lock_fails_when_layer_script_changes_without_version_bump(tmp_path):
    layers_copy = tmp_path / "layers"
    layers_copy.mkdir()
    for name, files in (
        ("system-base", ("layer.json", "install.sh", "check.sh")),
        ("computer-use", ("layer.json", "install.sh", "check.sh")),
        ("desktop", ("layer.json", "install.sh", "check.sh")),
        ("host", ("layer.json", "install.sh", "check.sh")),
        ("windows-system-base", ("layer.json", "install.ps1", "check.ps1")),
        ("windows-computer-use", ("layer.json", "install.ps1", "check.ps1")),
        ("windows-desktop", ("layer.json", "install.ps1", "check.ps1")),
        ("windows-host", ("layer.json", "install.ps1", "check.ps1")),
    ):
        src = DEFAULT_LAYERS_DIR / name
        dst = layers_copy / name
        dst.mkdir()
        for fname in files:
            (dst / fname).write_bytes((src / fname).read_bytes())
    (layers_copy / "versions.lock.json").write_bytes(
        (DEFAULT_LAYERS_DIR / "versions.lock.json").read_bytes()
    )

    # Unmodified copy passes
    verify_versions_lock(layers_copy)

    # Mutating install.sh without updating version & lockfile must fail
    (layers_copy / "desktop" / "install.sh").write_text(
        "#!/bin/sh\necho changed\n", encoding="utf-8"
    )
    with pytest.raises(ValueError, match="without bumping version"):
        verify_versions_lock(layers_copy)


@pytest.mark.parametrize(
    ("meta", "match"),
    [
        (
            {
                "id": "wrong",
                "version": 1,
                "needs": [],
                "feature": None,
                "when": "create",
                "network": [],
                "timeout_seconds": 30,
            },
            "must match folder",
        ),
        (
            {
                "id": "bad",
                "version": 0,
                "needs": [],
                "feature": None,
                "when": "create",
                "network": [],
                "timeout_seconds": 30,
            },
            "positive integer",
        ),
        (
            {
                "id": "bad",
                "version": True,
                "needs": [],
                "feature": None,
                "when": "create",
                "network": [],
                "timeout_seconds": 30,
            },
            "positive integer",
        ),
        (
            {
                "id": "bad",
                "version": 1,
                "needs": [],
                "feature": "nonexistent",
                "when": "create",
                "network": [],
                "timeout_seconds": 30,
            },
            "unknown feature",
        ),
        (
            {
                "id": "bad",
                "version": 1,
                "needs": [],
                "feature": None,
                "when": "always",
                "network": [],
                "timeout_seconds": 30,
            },
            "when must be one of",
        ),
        (
            {
                "id": "bad",
                "version": 1,
                "needs": [],
                "feature": None,
                "when": "create",
                "network": [],
                "timeout_seconds": -5,
            },
            "positive integer",
        ),
    ],
)
def test_layer_validation_rejects_invalid_metadata(tmp_path, meta, match):
    _write_layer(tmp_path, "bad", meta)
    with pytest.raises(ValueError, match=match):
        load_layers(tmp_path)


def test_layer_validation_rejects_cycles_and_unknown_dependencies(tmp_path):
    cyc_dir = tmp_path / "cycle"
    _write_layer(
        cyc_dir,
        "a",
        {
            "id": "a",
            "version": 1,
            "needs": ["b"],
            "feature": None,
            "when": "create",
            "network": [],
            "timeout_seconds": 10,
        },
    )
    _write_layer(
        cyc_dir,
        "b",
        {
            "id": "b",
            "version": 1,
            "needs": ["a"],
            "feature": None,
            "when": "create",
            "network": [],
            "timeout_seconds": 10,
        },
    )
    with pytest.raises(ValueError, match="cycle"):
        load_layers(cyc_dir)

    missing_dir = tmp_path / "missing"
    _write_layer(
        missing_dir,
        "a",
        {
            "id": "a",
            "version": 1,
            "needs": ["ghost"],
            "feature": None,
            "when": "create",
            "network": [],
            "timeout_seconds": 10,
        },
    )
    with pytest.raises(ValueError, match="unknown layer"):
        load_layers(missing_dir)


def test_plan_generation_across_profiles_entitlements_and_deployment_switches(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", "")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES", "")

    # 1. Headless base profile: desktop/computer-use not installed
    base_plan = plan(PROFILES["base"], entitled=lambda _: True)
    assert base_plan["layers"]["system-base"]["allowed"] is True
    assert base_plan["layers"]["computer-use"] == {
        "version": 1,
        "allowed": False,
        "reason": "not_installed",
    }
    assert base_plan["layers"]["desktop"] == {
        "version": 1,
        "allowed": False,
        "reason": "not_installed",
    }
    assert create_layer_ids(base_plan) == ["system-base"]
    # A headless computer still installs its PuppyOne Host once it is ready.
    assert background_layer_ids(base_plan) == ["host"]

    # 2. Desktop profile, paid org: all layers allowed
    paid_plan = plan(PROFILES["desktop"], entitled=lambda _: True)
    assert paid_plan["layers"]["system-base"]["allowed"] is True
    assert paid_plan["layers"]["computer-use"]["allowed"] is True
    assert paid_plan["layers"]["desktop"] == {"version": 1, "allowed": True, "reason": None}
    assert create_layer_ids(paid_plan) == ["system-base", "computer-use"]
    assert background_layer_ids(paid_plan) == ["desktop", "host"]

    # 3. Desktop profile, free org: computer-use STILL allowed at create, desktop not_entitled!
    free_plan = plan(PROFILES["desktop"], entitled=lambda _: False)
    assert free_plan["layers"]["computer-use"] == {"version": 1, "allowed": True, "reason": None}
    assert free_plan["layers"]["desktop"] == {
        "version": 1,
        "allowed": False,
        "reason": "not_entitled",
    }
    assert create_layer_ids(free_plan) == ["system-base", "computer-use"]
    # The PuppyOne Host is no plan feature: a free account's computer carries it.
    assert background_layer_ids(free_plan) == ["host"]

    # 4. Desktop profile, entitlement not yet evaluated (provider create time): desktop pending
    pending_plan = plan(PROFILES["desktop"], entitled=None)
    assert pending_plan["layers"]["computer-use"]["allowed"] is True
    assert pending_plan["layers"]["desktop"] == {
        "version": 1,
        "allowed": False,
        "reason": "pending",
    }

    # 5. Deployment disabled switch disables both computer-use and desktop
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", "desktop")
    disabled_plan = plan(PROFILES["personal_agent"], entitled=lambda _: True)
    assert disabled_plan["layers"]["computer-use"] == {
        "version": 1,
        "allowed": False,
        "reason": "disabled",
    }
    assert disabled_plan["layers"]["desktop"] == {
        "version": 1,
        "allowed": False,
        "reason": "disabled",
    }

    # 6. initial_plan_for_features works without catalog Profile
    init_desktop = initial_plan_for_features(("desktop", "screen_stream", "browser"))
    assert init_desktop["layers"]["computer-use"]["allowed"] is True
    assert init_desktop["layers"]["desktop"] == {
        "version": 1,
        "allowed": False,
        "reason": "pending",
    }
    init_empty = initial_plan_for_features(())
    assert init_empty["layers"]["computer-use"] == {
        "version": 1,
        "allowed": False,
        "reason": "not_installed",
    }


def test_bootstrap_is_stdlib_only_and_provisioning_respects_boundaries():
    bootstrap_path = REPO_BACKEND / "src/platform/sandbox/providers/sprites_v1/bootstrap.py"
    tree = ast.parse(bootstrap_path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                top = alias.name.split(".")[0]
                assert top in sys.stdlib_module_names, (
                    f"bootstrap.py must stay stdlib-only: {alias.name}"
                )
        elif isinstance(node, ast.ImportFrom):
            assert node.level == 0, "bootstrap.py must not use relative imports"
            top = (node.module or "").split(".")[0]
            assert top in sys.stdlib_module_names, (
                f"bootstrap.py must stay stdlib-only: {node.module}"
            )

    prov_dir = REPO_BACKEND / "src/platform/sandbox/provisioning"
    forbidden = (
        "src.platform.workspace",
        "src.platform.access",
        "src.platform.agent",
        "src.platform.entitlements",
        "fastapi",
        "starlette",
    )
    for py_file in prov_dir.glob("*.py"):
        ptree = ast.parse(py_file.read_text(encoding="utf-8"))
        for node in ast.walk(ptree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert not alias.name.startswith(forbidden), (
                        f"{py_file.name} imports forbidden {alias.name}"
                    )
            elif isinstance(node, ast.ImportFrom) and node.module:
                assert not node.module.startswith(forbidden), (
                    f"{py_file.name} imports forbidden {node.module}"
                )


def test_dockerignore_retains_backend_read_manifests_only():
    """Verify backend/.dockerignore keeps layer manifests, lockfile, and CLI catalog while excluding worker code."""
    import fnmatch

    lines = [
        line.strip()
        for line in (REPO_BACKEND / ".dockerignore").read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    assert "agent-worker/**" in lines
    assert "!agent-worker/layers/*/layer.json" in lines
    assert "!agent-worker/layers/versions.lock.json" in lines
    assert "!agent-worker/agent-compute/catalog.json" in lines

    def is_ignored(rel_path: str) -> bool:
        ignored = False
        for raw in lines:
            neg = raw.startswith("!")
            pat = raw[1:] if neg else raw
            matched = False
            if pat.endswith("/**"):
                prefix = pat[:-3]
                matched = rel_path.startswith(prefix + "/")
            else:
                matched = fnmatch.fnmatch(rel_path, pat)
            if matched:
                ignored = not neg
        return ignored

    for must_keep in (
        "agent-worker/layers/versions.lock.json",
        "agent-worker/layers/system-base/layer.json",
        "agent-worker/layers/computer-use/layer.json",
        "agent-worker/layers/desktop/layer.json",
        "agent-worker/layers/windows-system-base/layer.json",
        "agent-worker/layers/windows-computer-use/layer.json",
        "agent-worker/layers/windows-desktop/layer.json",
        "agent-worker/agent-compute/catalog.json",
    ):
        assert (REPO_BACKEND / must_keep).is_file()
        assert not is_ignored(must_keep), f".dockerignore must NOT exclude {must_keep}"

    for must_exclude in (
        "agent-worker/Dockerfile",
        "agent-worker/host-supervisor.mjs",
        "agent-worker/layers/run.mjs",
        "agent-worker/layers/desktop/install.sh",
        "agent-worker/layers/windows-desktop/install.ps1",
        "agent-worker/sprites-init.mjs",
    ):
        assert is_ignored(must_exclude), f".dockerignore must exclude {must_exclude}"


def test_linux_plan_snapshot_is_verbatim_unchanged_and_windows_plan_isolates_platform(monkeypatch):
    """Linux plans must never include windows-* layers; Windows plans must include only windows-* layers."""
    from datetime import UTC, datetime

    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_DISABLED_FEATURES", "")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PREVIEW_FEATURES", "")
    fixed_now = datetime(2026, 12, 9, 0, 0, 0, tzinfo=UTC)

    # Exact Linux snapshot: pre-F2, plus the PuppyOne Host every new cloud
    # computer carries (ADR-025 decision A).
    linux_paid = plan(PROFILES["desktop"], entitled=lambda _: True, now=fixed_now)
    assert linux_paid == {
        "written_at": "2026-12-09T00:00:00Z",
        "layers": {
            "computer-use": {"version": 1, "allowed": True, "reason": None},
            "desktop": {"version": 1, "allowed": True, "reason": None},
            "host": {"version": 1, "allowed": True, "reason": None},
            "system-base": {"version": 1, "allowed": True, "reason": None},
        },
    }
    assert create_layer_ids(linux_paid) == ["system-base", "computer-use"]
    assert background_layer_ids(linux_paid) == ["desktop", "host"]

    # Windows plan uses only windows-* layers
    win_paid = plan(PROFILES["desktop"], entitled=lambda _: True, platform="windows", now=fixed_now)
    assert win_paid == {
        "written_at": "2026-12-09T00:00:00Z",
        "layers": {
            "windows-computer-use": {"version": 1, "allowed": True, "reason": None},
            "windows-desktop": {"version": 1, "allowed": True, "reason": None},
            "windows-host": {"version": 1, "allowed": True, "reason": None},
            "windows-system-base": {"version": 1, "allowed": True, "reason": None},
        },
    }
    assert create_layer_ids(win_paid, platform="windows") == [
        "windows-system-base",
        "windows-computer-use",
    ]
    assert background_layer_ids(win_paid, platform="windows") == ["windows-desktop", "windows-host"]

    win_free = plan(
        PROFILES["desktop"], entitled=lambda _: False, platform="windows", now=fixed_now
    )
    assert win_free["layers"]["windows-computer-use"] == {
        "version": 1,
        "allowed": True,
        "reason": None,
    }
    assert win_free["layers"]["windows-desktop"] == {
        "version": 1,
        "allowed": False,
        "reason": "not_entitled",
    }
    assert background_layer_ids(win_free, platform="windows") == ["windows-host"]

    win_init = initial_plan_for_features(("desktop",), platform="windows", now=fixed_now)
    assert set(win_init["layers"]) == {
        "windows-system-base",
        "windows-computer-use",
        "windows-desktop",
        "windows-host",
    }
    assert win_init["layers"]["windows-desktop"] == {
        "version": 1,
        "allowed": False,
        "reason": "pending",
    }
