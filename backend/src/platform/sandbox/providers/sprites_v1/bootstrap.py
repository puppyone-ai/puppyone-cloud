"""Executed as root inside a newly owned Sprite; stdin is a verified worker tar.

This module has no import-time effects. It is not an application entrypoint.
"""

import datetime
import grp
import hashlib
import io
import json
import os
import pwd
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

DESKTOP_MARKER = "/opt/puppyone-agent/.desktop-installed"
DESKTOP_INSTALL_SCRIPT = "/opt/puppyone-agent/screen/install-runtime-v1.sh"
LAYERS_STATE_DIR = "/opt/puppyone/layers"
AGENT_RUNTIME_RECEIPT = "/opt/puppyone/layers/agent-runtime.json"


def _ensure_uid_1000():
    """Ensure UID/GID 1000 exists in /etc/passwd & /etc/group on Ubuntu Sprites 1."""
    try:
        grp.getgrgid(1000)
    except KeyError:
        subprocess.run(["groupadd", "-g", "1000", "node"], check=False)
    try:
        pwd.getpwuid(1000)
    except KeyError:
        subprocess.run(
            [
                "useradd",
                "-u",
                "1000",
                "-g",
                "1000",
                "-d",
                "/home/node",
                "-s",
                "/bin/bash",
                "-M",
                "node",
            ],
            check=False,
        )
    Path("/home/node").mkdir(parents=True, exist_ok=True)
    os.chown("/home/node", 1000, 1000)


def _find_sprites_nvm_node_bin():
    """Locate Sprites 1.0's preinstalled NVM Node bin directory containing npm-cli.js."""
    root = Path("/.sprite/languages/node/nvm/versions/node")
    if not root.is_dir():
        return None
    candidates = []
    for entry in root.iterdir():
        bin_dir = entry / "bin"
        node_bin = bin_dir / "node"
        npm_cli = entry / "lib" / "node_modules" / "npm" / "bin" / "npm-cli.js"
        if node_bin.is_file() and npm_cli.is_file():
            parts = tuple(int(p) for p in entry.name.lstrip("v").split(".") if p.isdigit())
            candidates.append((parts, entry.name, bin_dir))
    if not candidates:
        return None
    candidates.sort()
    return candidates[-1][2]


def _ensure_npm_shims():
    """Expose ``npm`` and ``npx`` in ``/usr/local/bin`` so sudo-reset BYO installers work."""
    npm_dst = Path("/usr/local/bin/npm")
    npx_dst = Path("/usr/local/bin/npx")
    if npm_dst.exists() or shutil.which("npm"):
        return
    nvm_bin = _find_sprites_nvm_node_bin()
    if nvm_bin is not None:
        node_bin = nvm_bin / "node"
        npm_cli = nvm_bin.parent / "lib" / "node_modules" / "npm" / "bin" / "npm-cli.js"
        npx_cli = nvm_bin.parent / "lib" / "node_modules" / "npm" / "bin" / "npx-cli.js"
        npm_dst.write_text(f'#!/bin/sh\nexec "{node_bin}" "{npm_cli}" "$@"\n', encoding="utf-8")
        os.chmod(npm_dst, 0o755)
        if npx_cli.is_file() and not npx_dst.exists():
            npx_dst.write_text(f'#!/bin/sh\nexec "{node_bin}" "{npx_cli}" "$@"\n', encoding="utf-8")
            os.chmod(npx_dst, 0o755)
        return
    subprocess.run(["apt-get", "update", "-qq"], check=True)
    subprocess.run(
        ["apt-get", "install", "-y", "--no-install-recommends", "npm"],
        check=True,
        env={**os.environ, "DEBIAN_FRONTEND": "noninteractive"},
    )


def invocation(source, artifact):
    """Keep exec's URL short: deliver the installer and bundle through stdin."""
    preamble = source.encode()
    command = [
        "python3",
        "-c",
        f"import sys; exec(compile(sys.stdin.buffer.read({len(preamble)}), '<sprites-bootstrap>', 'exec'))",
        artifact,
    ]
    return command, preamble


def extract_bundle(archive, destination):
    """Extract files before links; compatible with the provider's Python version.

    Older base images lack tarfile's data filter. Never extract through archive
    links: create them only after regular files, then verify their resolved targets
    before the staged tree can become executable. Devices/hardlinks are refused.
    """
    root = Path(destination).resolve()
    links = []
    for member in archive:
        name = PurePosixPath(member.name)
        if name.is_absolute() or ".." in name.parts or not name.parts:
            raise RuntimeError("Unsafe worker bundle path")
        target = root.joinpath(*name.parts)
        if member.isdir():
            target.mkdir(parents=True, exist_ok=True)
        elif member.isfile():
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as source, target.open("xb") as output:
                shutil.copyfileobj(source, output)
            target.chmod(member.mode & 0o755)
        elif member.issym():
            links.append((target, member.linkname))
        else:
            raise RuntimeError("Unsupported worker bundle entry")
    for target, link in links:
        if Path(link).is_absolute() or not target.parent.resolve().is_relative_to(root):
            raise RuntimeError("Unsafe worker bundle link")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(link)
    if any(not target.resolve().is_relative_to(root) for target, _ in links):
        raise RuntimeError("Worker bundle link escapes installation directory")


def _write_agent_runtime_receipt(artifact):
    state_dir = Path(LAYERS_STATE_DIR)
    state_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(state_dir, 0o755)
    finished_at = (
        datetime.datetime.now(datetime.timezone.utc)  # noqa: UP017
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )
    payload = (
        json.dumps(
            {
                "id": "agent-runtime",
                "version": artifact,
                "state": "ready",
                "finished_at": finished_at,
            },
            indent=2,
        )
        + "\n"
    )
    receipt_path = Path(AGENT_RUNTIME_RECEIPT)
    tmp_path = receipt_path.with_name(f".agent-runtime.json.tmp.{os.getpid()}")
    tmp_path.write_text(payload, encoding="utf-8")
    os.chmod(tmp_path, 0o644)
    os.replace(tmp_path, receipt_path)


def install(artifact, data):
    if os.geteuid() != 0 or "sha256:" + hashlib.sha256(data).hexdigest() != artifact:
        raise RuntimeError("Unverified Sprites worker bundle")
    marker = Path("/opt/puppyone-agent/.sprites-artifact")
    if marker.exists():
        if marker.read_text().strip() != artifact:
            raise RuntimeError("Refusing to replace a bound worker artifact")
        return
    # System tooling (git, rg, fd, rsync, nftables) is installed by the
    # declarative `system-base` layer right after bootstrap; UID 1000 stays here
    # because bundle extraction and /home/node setup need it immediately.
    _ensure_uid_1000()
    with tempfile.TemporaryDirectory(prefix=".puppyone-install-", dir="/opt") as temporary:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            extract_bundle(archive, temporary)
        stage = Path(temporary)
        for required in (
            "node",
            "agent/runtime-manifest.json",
            "agent/sprites-init.mjs",
            "agent/sprites-control.py",
        ):
            if not (stage / required).is_file():
                raise RuntimeError("Incomplete Sprites worker bundle")
        os.chmod(stage / "node", 0o755)
        subprocess.run([str(stage / "node"), "--version"], check=True)
        # Only an interrupted unbound install can reach here. Working files and
        # root-owned control state live elsewhere and are never replaced.
        if marker.parent.exists():
            shutil.rmtree(marker.parent)
        os.replace(stage / "agent", marker.parent)
        os.replace(stage / "node", "/usr/local/bin/node")
        _ensure_npm_shims()
        # Install optional prebuilt native binaries, git-gate, and ABI-pinned shared libs.
        optional_bins = (
            ("bin/puppyone-stream", Path("/usr/local/bin/puppyone-stream"), 0o755),
            ("libexec/cua-driver", Path("/usr/local/libexec/cua-driver"), 0o755),
            ("bin/git", Path("/usr/local/bin/git"), 0o755),
            ("lib/libx264.so.164", Path("/usr/local/lib/libx264.so.164"), 0o644),
        )
        installed_lib = False
        for rel, dest, mode in optional_bins:
            src = stage / rel
            if src.is_file():
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.chmod(src, mode)
                os.replace(src, dest)
                if rel.startswith("lib/"):
                    installed_lib = True
        if installed_lib and shutil.which("ldconfig"):
            subprocess.run(["ldconfig"], check=False)
        for script_rel in ("screen/install.sh", "screen/install-runtime-v1.sh"):
            script_path = marker.parent / script_rel
            if script_path.is_file():
                os.chmod(script_path, 0o755)
        layers_root = marker.parent / "layers"
        if layers_root.is_dir():
            for script in list(layers_root.glob("*.mjs")) + list(layers_root.glob("*/*.sh")):
                if script.is_file():
                    os.chmod(script, 0o755)
        marker.write_text(artifact + "\n")
        os.chmod(marker, 0o644)
        _write_agent_runtime_receipt(artifact)
        subprocess.run(["sync"], check=True)


if __name__ == "__main__":
    install(sys.argv[1], sys.stdin.buffer.read(256 * 1024 * 1024 + 1))
