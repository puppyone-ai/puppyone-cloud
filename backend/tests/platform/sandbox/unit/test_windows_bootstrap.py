"""Unit tests for M3 shared Windows clean-machine bootstrap and worker bundle builder."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import zipfile
from pathlib import Path

import pytest

from src.platform.sandbox.platforms import (
    WINDOWS_CUA_SHA256,
    WINDOWS_CUA_VERSION,
    WINDOWS_GIT_SHA256,
    WINDOWS_GIT_URL,
    WINDOWS_GIT_VERSION,
    WINDOWS_NODE_SHA256,
    WINDOWS_NODE_URL,
    WINDOWS_NODE_VERSION,
    bootstrap_command,
    bootstrap_script_path,
    pinned_toolchain,
)

BACKEND_DIR = Path(__file__).resolve().parents[4]
AGENT_WORKER_DIR = BACKEND_DIR / "agent-worker"


def _load_bundle_builder():
    script_path = AGENT_WORKER_DIR / "build_windows_bundle.py"
    spec = importlib.util.spec_from_file_location("build_windows_bundle", script_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_windows_bootstrap_pinned_checksums_match_across_python_ps1_and_bundle_builder():
    """Single source of truth guard: windows_bootstrap.py, bootstrap.ps1, cua layer, and bundle builder never drift."""
    builder = _load_bundle_builder()
    toolchain = pinned_toolchain()
    assert toolchain == builder.PINNED_TOOLCHAIN

    # Every pinned SHA-256 must be valid 64-hex lowercase.
    for tool_name, spec in toolchain.items():
        digest = spec["sha256"]
        assert len(digest) == 64 and all(c in "0123456789abcdef" for c in digest), (
            f"Invalid SHA-256 for {tool_name}: {digest!r}"
        )

    ps1_path = bootstrap_script_path()
    assert ps1_path.is_file()
    ps1_text = ps1_path.read_text(encoding="utf-8")
    assert f"$NodeVersion = '{WINDOWS_NODE_VERSION}'" in ps1_text
    assert f"$NodeSha256  = '{WINDOWS_NODE_SHA256}'" in ps1_text
    assert (
        f"https://nodejs.org/dist/v{WINDOWS_NODE_VERSION}/node-v{WINDOWS_NODE_VERSION}-win-x64.zip"
    ) == WINDOWS_NODE_URL
    assert "https://nodejs.org/dist/v$NodeVersion/$NodeAsset" in ps1_text
    assert f"$GitVersion  = '{WINDOWS_GIT_VERSION}'" in ps1_text
    assert f"$GitSha256   = '{WINDOWS_GIT_SHA256}'" in ps1_text
    assert WINDOWS_GIT_URL.rsplit("/", 1)[1] in ps1_text
    assert (
        "https://github.com/git-for-windows/git/releases/download/v$GitVersion/$GitAsset"
        in ps1_text
    )

    cua_ps1 = (AGENT_WORKER_DIR / "layers" / "windows-computer-use" / "install.ps1").read_text(
        encoding="utf-8"
    )
    assert f"$CuaVersion      = '{WINDOWS_CUA_VERSION}'" in cua_ps1
    assert f"$CuaArchiveSha256 = '{WINDOWS_CUA_SHA256}'" in cua_ps1


def test_bootstrap_command_builder_validates_artifact_format():
    digest = "a" * 64
    cmd_url = bootstrap_command(
        "https://releases.puppyone.example/win-worker.zip", f"sha256:{digest}"
    )
    assert cmd_url[0] == "powershell.exe"
    assert "-BundleUrl" in cmd_url
    assert f"sha256:{digest}" in cmd_url

    cmd_path = bootstrap_command("C:\\Temp\\win-worker.zip", f"sha256:{digest}")
    assert "-BundlePath" in cmd_path

    with pytest.raises(ValueError, match="sha256:"):
        bootstrap_command("C:\\Temp\\win-worker.zip", "invalid-digest")


def test_build_windows_bundle_is_deterministic_and_packages_all_required_artifacts(tmp_path: Path):
    builder = _load_bundle_builder()

    fake_helper = tmp_path / "PuppyOneTaskHelper.exe"
    fake_helper.write_bytes(b"MZ-fake-helper-binary-payload")
    fake_stream = tmp_path / "puppyone-stream.exe"
    fake_stream.write_bytes(b"MZ-fake-stream-binary-payload")
    fake_manifest = tmp_path / "runtime-manifest.json"
    fake_manifest.write_text(
        json.dumps({"runtime_protocol": 1, "file_protocol": 1, "test": True}) + "\n",
        encoding="utf-8",
    )

    out1 = tmp_path / "bundle1.zip"
    sha1 = tmp_path / "bundle1.zip.sha256"
    man1 = tmp_path / "bundle1.manifest.json"
    out2 = tmp_path / "bundle2.zip"

    rc = builder.main(
        [
            "--agent-dir",
            str(AGENT_WORKER_DIR),
            "--helper-exe",
            str(fake_helper),
            "--stream-exe",
            str(fake_stream),
            "--runtime-manifest",
            str(fake_manifest),
            "--output",
            str(out1),
            "--sha256-output",
            str(sha1),
            "--manifest-output",
            str(man1),
        ]
    )
    assert rc == 0

    res2 = builder.build(
        agent_dir=AGENT_WORKER_DIR,
        helper_exe=fake_helper,
        stream_exe=fake_stream,
        runtime_manifest_path=fake_manifest,
        output=out2,
    )

    # Bit-for-bit deterministic build across invocations.
    digest1 = hashlib.sha256(out1.read_bytes()).hexdigest()
    digest2 = hashlib.sha256(out2.read_bytes()).hexdigest()
    assert digest1 == digest2 == res2["sha256"]
    assert sha1.read_text(encoding="utf-8").strip() == digest1

    manifest = json.loads(man1.read_text(encoding="utf-8"))
    assert manifest["platform"] == "windows"
    assert manifest["arch"] == "x86_64"
    assert manifest["pinned_toolchain"] == pinned_toolchain()
    assert (
        manifest["binaries"]["bin/PuppyOneTaskHelper.exe"]["sha256"]
        == hashlib.sha256(fake_helper.read_bytes()).hexdigest()
    )
    assert (
        manifest["binaries"]["bin/puppyone-stream.exe"]["sha256"]
        == hashlib.sha256(fake_stream.read_bytes()).hexdigest()
    )

    with zipfile.ZipFile(out1, "r") as zf:
        names = set(zf.namelist())
        for expected in (
            "bundle-manifest.json",
            "agent/runtime-manifest.json",
            "agent/platform/windows.mjs",
            "agent/platform/win32/bootstrap.ps1",
            "agent/layers/windows-system-base/install.ps1",
            "agent/layers/windows-computer-use/install.ps1",
            "agent/layers/windows-desktop/install.ps1",
            "bin/PuppyOneTaskHelper.exe",
            "bin/puppyone-stream.exe",
            "bin/cua-driver.cmd",
            "bin/cua-driver-win.mjs",
            "bin/puppyone-desktop.cmd",
            "bin/puppyone-chromium.cmd",
            "skills/computer-use/SKILL.windows.md",
        ):
            assert expected in names, f"Missing expected entry in Windows bundle: {expected}"
        assert not any("node_modules/" in n for n in names)
        assert not any("/target/" in n for n in names)


def test_build_windows_bundle_rejects_missing_binaries(tmp_path: Path):
    builder = _load_bundle_builder()
    manifest = tmp_path / "runtime-manifest.json"
    manifest.write_text('{"runtime_protocol": 1}\n', encoding="utf-8")
    present = tmp_path / "ok.exe"
    present.write_bytes(b"MZ")

    with pytest.raises(ValueError, match=r"PuppyOneTaskHelper\.exe"):
        builder.build(
            agent_dir=AGENT_WORKER_DIR,
            helper_exe=tmp_path / "missing-helper.exe",
            stream_exe=present,
            runtime_manifest_path=manifest,
            output=tmp_path / "bad.zip",
        )
    with pytest.raises(ValueError, match=r"puppyone-stream\.exe"):
        builder.build(
            agent_dir=AGENT_WORKER_DIR,
            helper_exe=present,
            stream_exe=tmp_path / "missing-stream.exe",
            runtime_manifest_path=manifest,
            output=tmp_path / "bad.zip",
        )


def test_windows_host_requires_a_pinned_binary_and_matching_manifest(tmp_path):

    builder = _load_bundle_builder()
    manifest = tmp_path / "runtime.json"
    manifest.write_text("{}")
    exe = tmp_path / "host.exe"
    exe.write_bytes(b"MZ-test-host")
    digest = hashlib.sha256(exe.read_bytes()).hexdigest()
    args = dict(
        agent_dir=AGENT_WORKER_DIR,
        helper_exe=exe,
        stream_exe=exe,
        runtime_manifest_path=manifest,
        output=tmp_path / "worker.zip",
    )
    for partial in (
        {"host_exe": exe},
        {"host_sha256": digest},
        {"host_exe": exe, "host_sha256": "0" * 64},
    ):
        with pytest.raises(ValueError, match="Windows Host"):
            builder.build(**args, **partial)
        assert not args["output"].exists()
    builder.build(**args, host_exe=exe, host_sha256=digest)
    with zipfile.ZipFile(args["output"]) as bundle:
        entry = "bin/puppyone-host.exe"
        metadata = json.loads(bundle.read("bundle-manifest.json"))
        assert metadata["file_count"] == len(bundle.namelist())
        assert metadata["binaries"][entry]["sha256"] == digest
        assert bundle.read(entry) == exe.read_bytes()


@pytest.mark.parametrize("runtime", [b"VCRUNTIME140.dll", b"msvcp140.dll"])
def test_windows_bundle_rejects_native_binaries_that_need_a_redistributable(tmp_path, runtime):
    builder = _load_bundle_builder()
    manifest = tmp_path / "runtime.json"
    manifest.write_text("{}")
    helper = tmp_path / "helper.exe"
    helper.write_bytes(b"MZ-helper")
    stream = tmp_path / "stream.exe"
    stream.write_bytes(b"MZ-" + runtime)
    output = tmp_path / "bundle.zip"
    with pytest.raises(ValueError, match="crt-static"):
        builder.build(
            agent_dir=AGENT_WORKER_DIR,
            helper_exe=helper,
            stream_exe=stream,
            runtime_manifest_path=manifest,
            output=output,
        )
    assert not output.exists()


def test_native_cli_and_skill_ship_as_one_windows_guest_payload(tmp_path):
    builder = _load_bundle_builder()
    exe = tmp_path / "puppyone.exe"
    exe.write_bytes(b"MZ-test-cli")
    manifest = tmp_path / "runtime-manifest.json"
    manifest.write_text("{}", encoding="utf-8")
    skill = tmp_path / "puppyone"
    (skill / "references").mkdir(parents=True)
    (skill / "SKILL.md").write_text("name: puppyone", encoding="utf-8")
    (skill / "references/setup.md").write_text("Setup", encoding="utf-8")
    out = tmp_path / "worker.zip"
    args = dict(
        agent_dir=AGENT_WORKER_DIR, helper_exe=exe, stream_exe=exe,
        cli_exe=exe, runtime_manifest_path=manifest, output=out,
    )
    with pytest.raises(ValueError, match="Supply both"):
        builder.build(**args)
    result = builder.build(**args, cli_skill=skill)
    with zipfile.ZipFile(out) as archive:
        assert archive.read("bin/puppyone.exe") == exe.read_bytes()
        assert archive.read("skills/puppyone/SKILL.md") == b"name: puppyone"
        assert archive.read("skills/puppyone/references/setup.md") == b"Setup"
        assert "skills/computer-use/SKILL.windows.md" in archive.namelist()
        runtime = json.loads(archive.read("agent/runtime-manifest.json"))
        assert runtime == result["manifest"]["runtime_manifest"]
        assert "puppyone_cli" in runtime["capabilities"]
        assert runtime["system_packages"]["puppyone-cli"] == hashlib.sha256(exe.read_bytes()).hexdigest()
        assert runtime["system_packages"]["puppyone-skill"] == hashlib.sha256(b"name: puppyone").hexdigest()
        assert "cua-driver" not in runtime["system_packages"]
        assert len(runtime["build_id"]) == 64
    assert result["manifest"]["binaries"]["bin/puppyone.exe"]["sha256"] == hashlib.sha256(exe.read_bytes()).hexdigest()
