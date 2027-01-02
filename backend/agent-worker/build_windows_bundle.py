"""Build an immutable, deterministic Windows x86_64 guest worker bundle (.zip + .sha256).

Analogous to ``backend/agent-worker/build_sprites_bundle.py`` for Linux, but
produces a Windows-native ZIP containing:
- ``agent/**``: complete ``agent-worker`` runtime (including ``runtime-manifest.json``,
  ``platform/win32/bootstrap.ps1``, and ``layers/windows-*``)
- ``bin/PuppyOneTaskHelper.exe``: precompiled LocalSystem task-isolation Windows Service
- ``bin/puppyone-stream.exe``: prebuilt DXGI/GDI + OpenH264 + SendInput streamer
- ``bin/puppyone.exe`` and ``skills/puppyone/``: matching native client and Agent entry
- ``bin/{cua-driver.ps1,cua-driver.cmd,cua-driver-win.mjs,puppyone-desktop.cmd,puppyone-chromium.cmd}``:
  Windows computer-use and desktop wrappers
- ``skills/computer-use/SKILL.windows.md``: Windows computer-use skill asset
- ``bundle-manifest.json``: pinned Node 22 + Git for Windows + cua-driver URLs/SHA-256s
  and exact SHA-256 digests of the packaged native binaries

Usage:
    python backend/agent-worker/build_windows_bundle.py \
        --agent-dir backend/agent-worker \
        --helper-exe path/to/PuppyOneTaskHelper.exe \
        --stream-exe path/to/puppyone-stream.exe \
        --cli-exe path/to/puppyone-headless-cli.exe \
        --cli-skill path/to/puppyone/cli/skills/puppyone \
        --output dist/puppyone-windows-worker-x86_64.zip \
        --sha256-output dist/puppyone-windows-worker-x86_64.zip.sha256

No cloud resources or credentials are used by this build.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import zipfile
from pathlib import Path

MAX_BUNDLE_BYTES = 256 * 1024 * 1024
FIXED_ZIP_DATE = (2025, 1, 1, 0, 0, 0)

# Must stay byte-for-byte in sync with `backend/src/platform/sandbox/platforms/windows_bootstrap.py`
# and `backend/agent-worker/platform/win32/bootstrap.ps1` (enforced by unit tests).
PINNED_TOOLCHAIN = {
    "node": {
        "version": "22.22.3",
        "asset": "node-v22.22.3-win-x64.zip",
        "url": "https://nodejs.org/dist/v22.22.3/node-v22.22.3-win-x64.zip",
        "sha256": "6c8d54f635feff4df76c2ca80f45332eb2ff57d25226edce36592e51a177ee33",
    },
    "git": {
        "version": "2.56.1.windows.2",
        "asset": "PortableGit-2.56.1.2-64-bit.7z.exe",
        "url": (
            "https://github.com/git-for-windows/git/releases/download/"
            "v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe"
        ),
        "sha256": "61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391",
    },
    "cua_driver": {
        "version": "0.73.1",
        "asset": "cua-driver-rs-0.73.1-windows-x86_64-binary.zip",
        "url": (
            "https://github.com/trycua/cua/releases/download/"
            "cua-driver-rs-v0.73.1/cua-driver-rs-0.73.1-windows-x86_64-binary.zip"
        ),
        "sha256": "7a8ce0f05b86f4af8d5e13daa266acd7da3f7a926c88541187fe8937e1428ad9",
    },
}

REQUIRED_CUA_WRAPPERS = (
    "cua-driver.ps1",
    "cua-driver.cmd",
    "cua-driver-win.mjs",
    "puppyone-desktop.cmd",
    "puppyone-chromium.cmd",
)

REQUIRED_AGENT_FILES = (
    "runtime-manifest.json",
    "platform/windows.mjs",
    "platform/win32/bootstrap.ps1",
    "platform/win32/PuppyOneTaskHelper.cs",
    "workbench-lifecycle.mjs",
    "workbench-file-client.mjs",
    "workbench-controller.mjs",
    "workbench-shell.mjs",
    "layers/run.mjs",
    "layers/windows-system-base/install.ps1",
    "layers/windows-computer-use/install.ps1",
    "layers/windows-desktop/install.ps1",
    "platform/win32/machine.ps1",
    "platform/win32/unattended-desktop.ps1",
    "platform/win32/run-in-desktop.ps1",
    "tests/windows-unattended.acceptance.ps1",
)

EXCLUDED_DIR_NAMES = frozenset(
    {
        "node_modules",
        "__pycache__",
        ".git",
        ".venv",
        "target",
        "dist",
    }
)
EXCLUDED_SUFFIXES = frozenset({".pyc", ".pyo", ".DS_Store"})


DYNAMIC_VC_RUNTIME = (b"VCRUNTIME140", b"MSVCP140", b"CONCRT140", b"VCOMP140")


def _assert_static_runtime(name: str, data: bytes) -> None:
    """A clean Windows image has no Visual C++ redistributable: refuse binaries that import it."""
    upper = data.upper()
    for needle in DYNAMIC_VC_RUNTIME:
        if needle in upper:
            raise ValueError(
                f"{name} imports the dynamic Visual C++ runtime; build with +crt-static"
            )


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _should_exclude(rel: Path) -> bool:
    for part in rel.parts:
        if part in EXCLUDED_DIR_NAMES:
            return True
    return rel.name == ".DS_Store" or rel.suffix in EXCLUDED_SUFFIXES


def _add_bytes(archive: zipfile.ZipFile, arcname: str, data: bytes) -> None:
    info = zipfile.ZipInfo(filename=arcname, date_time=FIXED_ZIP_DATE)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3  # Unix permissions metadata for deterministic zip across OSes
    info.external_attr = 0o644 << 16
    archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)


def build(
    *,
    agent_dir: Path,
    helper_exe: Path,
    stream_exe: Path,
    output: Path,
    host_exe: Path | None = None,
    host_sha256: str | None = None,
    runtime_manifest_path: Path | None = None,
    cli_exe: Path | None = None,
    cli_skill: Path | None = None,
) -> dict[str, object]:
    """Assemble the deterministic Windows guest bundle ZIP and return metadata + SHA-256."""
    agent_dir = agent_dir.resolve()
    helper_exe = helper_exe.resolve()
    stream_exe = stream_exe.resolve()
    output = output.resolve()

    if not agent_dir.is_dir():
        raise ValueError(f"agent_dir does not exist: {agent_dir}")
    if not helper_exe.is_file() or helper_exe.stat().st_size == 0:
        raise ValueError(f"Compiled PuppyOneTaskHelper.exe is required: {helper_exe}")
    if not stream_exe.is_file() or stream_exe.stat().st_size == 0:
        raise ValueError(f"Compiled puppyone-stream.exe is required: {stream_exe}")

    manifest_src = (
        runtime_manifest_path.resolve()
        if runtime_manifest_path is not None
        else agent_dir / "runtime-manifest.json"
    )
    if not manifest_src.is_file():
        raise ValueError(
            f"Missing runtime-manifest.json at {manifest_src}; "
            "run `node agent-worker/write-runtime-manifest.mjs` first"
        )
    runtime_manifest = json.loads(manifest_src.read_text(encoding="utf-8"))

    for rel in REQUIRED_AGENT_FILES:
        if rel == "runtime-manifest.json":
            continue
        if not (agent_dir / rel).is_file():
            raise ValueError(f"Incomplete agent-worker tree: missing {rel}")

    assets_dir = agent_dir / "screen" / "assets"
    cua_entries: dict[str, Path] = {}
    for wrapper in REQUIRED_CUA_WRAPPERS:
        src = assets_dir / "bin" / wrapper
        if not src.is_file():
            raise ValueError(f"Missing Windows cua/desktop wrapper: {src}")
        cua_entries[f"bin/{wrapper}"] = src
    skill_src = assets_dir / "skills" / "computer-use" / "SKILL.windows.md"
    if not skill_src.is_file():
        raise ValueError(f"Missing Windows computer-use skill: {skill_src}")
    cua_entries["skills/computer-use/SKILL.windows.md"] = skill_src

    # Legacy desktop-only bundles are still used by the F1/F2 bootstrap probes.
    if (host_exe is None) != (host_sha256 is None):
        raise ValueError("Windows Host requires both --host-exe and --host-sha256")
    host_bytes = None
    if host_exe is not None:
        host_bytes = host_exe.read_bytes()
        if not host_bytes or _sha256_bytes(host_bytes) != host_sha256:
            raise ValueError("Windows Host checksum mismatch")
        for asset in (
            "agent-compute/catalog.json",
            "layers/windows-host/install.ps1",
            "layers/windows-host/check.ps1",
            "platform/win32/host.ps1",
            "platform/win32/enroll-host.ps1",
        ):
            if not (agent_dir / asset).is_file():
                raise ValueError(f"Missing Windows Host asset: {asset}")

    # Collect all entries deterministically as arcname -> bytes.
    entries: dict[str, bytes] = {}
    for file_path in sorted(agent_dir.rglob("*")):
        if not file_path.is_file():
            continue
        rel = file_path.relative_to(agent_dir)
        if _should_exclude(rel):
            continue
        entries[f"agent/{rel.as_posix()}"] = file_path.read_bytes()

    # Ensure runtime-manifest.json is always included from manifest_src.
    # Rebuild from the staged Windows payload. Never inherit native evidence
    # from the computer that assembled the worker (including a Linux builder).
    packages = runtime_manifest["system_packages"] = {}
    capabilities = runtime_manifest.setdefault("capabilities", [])
    capabilities[:] = [item for item in capabilities if item != "puppyone_cli"]

    helper_bytes = helper_exe.read_bytes()
    stream_bytes = stream_exe.read_bytes()
    _assert_static_runtime("puppyone-stream.exe", stream_bytes)
    if host_bytes is not None:
        _assert_static_runtime("puppyone-host.exe", host_bytes)
    entries["bin/PuppyOneTaskHelper.exe"] = helper_bytes
    entries["bin/puppyone-stream.exe"] = stream_bytes
    packages["puppyone-stream"] = _sha256_bytes(stream_bytes)
    packages["puppyone-task-helper"] = _sha256_bytes(helper_bytes)

    if (cli_exe is None) != (cli_skill is None):
        raise ValueError("Supply both the native PuppyOne CLI and its matching Skill")
    if cli_exe is not None and cli_skill is not None:
        for key, source in {
            "bin/puppyone.exe": cli_exe,
            "skills/puppyone/SKILL.md": cli_skill / "SKILL.md",
            "skills/puppyone/references/setup.md": cli_skill / "references/setup.md",
        }.items():
            if not source.is_file() or not source.stat().st_size:
                raise ValueError(f"Missing native CLI asset: {source}")
            entries[key] = source.read_bytes()
        _assert_static_runtime("puppyone.exe", entries["bin/puppyone.exe"])
        # The runtime manifest is generated before staging the Windows binaries.
        # Include this payload so a different CLI produces a distinct build ID.
        version = hashlib.sha256(runtime_manifest.get("build_id", "").encode())
        for name in ("bin/puppyone.exe", "skills/puppyone/SKILL.md", "skills/puppyone/references/setup.md"):
            version.update(bytes.fromhex(_sha256_bytes(entries[name])))
        runtime_manifest["build_id"] = version.hexdigest()
        packages["puppyone-cli"] = _sha256_bytes(entries["bin/puppyone.exe"])
        packages["puppyone-skill"] = _sha256_bytes(entries["skills/puppyone/SKILL.md"])
        if "puppyone_cli" not in capabilities:
            capabilities.append("puppyone_cli")
    entries["agent/runtime-manifest.json"] = (json.dumps(runtime_manifest, sort_keys=True) + "\n").encode()

    cua_manifest: dict[str, dict[str, object]] = {}
    for arcname, src in sorted(cua_entries.items()):
        raw = src.read_bytes()
        entries[arcname] = raw
        cua_manifest[arcname] = {"sha256": _sha256_bytes(raw), "size_bytes": len(raw)}

    bundle_manifest = {
        "schema_version": 1,
        "platform": "windows",
        "arch": "x86_64",
        "pinned_toolchain": PINNED_TOOLCHAIN,
        "binaries": {
            "bin/PuppyOneTaskHelper.exe": {
                "sha256": _sha256_bytes(helper_bytes),
                "size_bytes": len(helper_bytes),
            },
            "bin/puppyone-stream.exe": {
                "sha256": _sha256_bytes(stream_bytes),
                "size_bytes": len(stream_bytes),
            },
        },
        "cua_assets": cua_manifest,
        "runtime_manifest": runtime_manifest,
        "file_count": len(entries) + 1,
    }
    if host_bytes is not None:
        entries["bin/puppyone-host.exe"] = host_bytes
        bundle_manifest["binaries"]["bin/puppyone-host.exe"] = {
            "sha256": host_sha256,
            "size_bytes": len(host_bytes),
        }
        bundle_manifest["file_count"] = len(entries) + 1
    if cli_exe is not None:
        raw = entries["bin/puppyone.exe"]
        bundle_manifest["binaries"]["bin/puppyone.exe"] = {
            "sha256": _sha256_bytes(raw),
            "size_bytes": len(raw),
        }
    entries["bundle-manifest.json"] = (
        json.dumps(bundle_manifest, indent=2, sort_keys=True) + "\n"
    ).encode("utf-8")

    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for arcname in sorted(entries):
            _add_bytes(zf, arcname, entries[arcname])

    size_bytes = output.stat().st_size
    if size_bytes > MAX_BUNDLE_BYTES:
        raise ValueError(f"Windows worker bundle exceeds {MAX_BUNDLE_BYTES} bytes ({size_bytes})")

    digest = _sha256_file(output)
    return {
        "bundle": str(output),
        "sha256": digest,
        "artifact": f"sha256:{digest}",
        "size_bytes": size_bytes,
        "file_count": len(entries),
        "manifest": bundle_manifest,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--agent-dir",
        type=Path,
        default=Path(__file__).resolve().parent,
        help="Path to backend/agent-worker directory",
    )
    parser.add_argument("--helper-exe", type=Path, required=True)
    parser.add_argument("--stream-exe", type=Path, required=True)
    parser.add_argument("--host-exe", type=Path)
    parser.add_argument("--host-sha256")
    parser.add_argument("--cli-exe", type=Path)
    parser.add_argument("--cli-skill", type=Path)
    parser.add_argument("--runtime-manifest", type=Path, default=None)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--sha256-output", type=Path, default=None)
    parser.add_argument("--manifest-output", type=Path, default=None)
    args = parser.parse_args(argv)

    result = build(
        agent_dir=args.agent_dir,
        helper_exe=args.helper_exe,
        stream_exe=args.stream_exe,
        host_exe=args.host_exe,
        host_sha256=args.host_sha256,
        cli_exe=args.cli_exe,
        cli_skill=args.cli_skill,
        output=args.output,
        runtime_manifest_path=args.runtime_manifest,
    )
    if args.sha256_output is not None:
        args.sha256_output.parent.mkdir(parents=True, exist_ok=True)
        args.sha256_output.write_text(f"{result['sha256']}\n", encoding="utf-8")
    if args.manifest_output is not None:
        args.manifest_output.parent.mkdir(parents=True, exist_ok=True)
        args.manifest_output.write_text(
            json.dumps(result["manifest"], indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
    print(
        json.dumps(
            {
                "bundle": result["bundle"],
                "sha256": result["sha256"],
                "artifact": result["artifact"],
                "size_bytes": result["size_bytes"],
                "file_count": result["file_count"],
            }
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
