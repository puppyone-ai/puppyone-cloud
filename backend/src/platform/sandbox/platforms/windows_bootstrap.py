"""Shared Windows clean-machine bootstrap metadata and command builder (M3).

Analogous to ``providers/sprites_v1/bootstrap.py`` on Linux, but owned by the
``platforms/`` slot so every Windows compute provider (EC2, Azure, GCP, bare
metal, ...) reuses the exact same clean-image bootstrap script, pinned Node.js
22 + Git for Windows toolchains, and worker bundle format without duplicating
guest setup code.

All upstream download URLs and SHA-256 checksums are pinned and verified by
``tests/platform/sandbox/unit/test_windows_bootstrap.py`` against
``backend/agent-worker/platform/win32/bootstrap.ps1`` and
``backend/agent-worker/build_windows_bundle.py``.
"""

from __future__ import annotations

from pathlib import Path

WINDOWS_DATA_ROOT = "C:\\ProgramData\\PuppyOne"
WINDOWS_AGENT_ROOT = f"{WINDOWS_DATA_ROOT}\\agent"
WINDOWS_BIN_DIR = f"{WINDOWS_DATA_ROOT}\\bin"
WINDOWS_TOOLS_DIR = f"{WINDOWS_DATA_ROOT}\\tools"
WINDOWS_NODE_DIR = f"{WINDOWS_TOOLS_DIR}\\node"
WINDOWS_GIT_DIR = f"{WINDOWS_TOOLS_DIR}\\git"
WINDOWS_BOOTSTRAP_ARTIFACT_MARKER = f"{WINDOWS_AGENT_ROOT}\\.windows-artifact"
WINDOWS_AGENT_RUNTIME_RECEIPT = f"{WINDOWS_DATA_ROOT}\\layers\\agent-runtime.json"

# Pinned Node.js 22 LTS win-x64 zip (matches CI node-version 22.22.3; official SHASUMS256.txt).
WINDOWS_NODE_VERSION = "22.22.3"
WINDOWS_NODE_ASSET = f"node-v{WINDOWS_NODE_VERSION}-win-x64.zip"
WINDOWS_NODE_URL = f"https://nodejs.org/dist/v{WINDOWS_NODE_VERSION}/{WINDOWS_NODE_ASSET}"
WINDOWS_NODE_SHA256 = "6c8d54f635feff4df76c2ca80f45332eb2ff57d25226edce36592e51a177ee33"

# Pinned PortableGit x64 self-extracting 7z archive (official Git for Windows release checksum).
# Ships complete Git for Windows including cmd/git.exe, git-http-backend.exe, and CA bundle.
WINDOWS_GIT_VERSION = "2.56.1.windows.2"
WINDOWS_GIT_ASSET = "PortableGit-2.56.1.2-64-bit.7z.exe"
WINDOWS_GIT_URL = (
    f"https://github.com/git-for-windows/git/releases/download/"
    f"v{WINDOWS_GIT_VERSION}/{WINDOWS_GIT_ASSET}"
)
WINDOWS_GIT_SHA256 = "61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391"

# Pinned cua-driver-rs windows-x86_64 archive (installed by windows-computer-use layer;
# matches https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.1/checksums.txt).
WINDOWS_CUA_VERSION = "0.73.1"
WINDOWS_CUA_ASSET = f"cua-driver-rs-{WINDOWS_CUA_VERSION}-windows-x86_64-binary.zip"
WINDOWS_CUA_URL = (
    f"https://github.com/trycua/cua/releases/download/"
    f"cua-driver-rs-v{WINDOWS_CUA_VERSION}/{WINDOWS_CUA_ASSET}"
)
WINDOWS_CUA_SHA256 = "7a8ce0f05b86f4af8d5e13daa266acd7da3f7a926c88541187fe8937e1428ad9"


# The screen streamer answers viewers here (``SCREEN_UDP_PORTS`` in the streamer's
# ``peer.rs``). ICE and DTLS authenticate every peer before any media or input.
SCREEN_UDP_PORTS = (40000, 40100)


def pinned_toolchain() -> dict[str, dict[str, str]]:
    """Return checksum-pinned Windows guest toolchain specs."""
    return {
        "node": {
            "version": WINDOWS_NODE_VERSION,
            "asset": WINDOWS_NODE_ASSET,
            "url": WINDOWS_NODE_URL,
            "sha256": WINDOWS_NODE_SHA256,
        },
        "git": {
            "version": WINDOWS_GIT_VERSION,
            "asset": WINDOWS_GIT_ASSET,
            "url": WINDOWS_GIT_URL,
            "sha256": WINDOWS_GIT_SHA256,
        },
        "cua_driver": {
            "version": WINDOWS_CUA_VERSION,
            "asset": WINDOWS_CUA_ASSET,
            "url": WINDOWS_CUA_URL,
            "sha256": WINDOWS_CUA_SHA256,
        },
    }


def bootstrap_script_path() -> Path:
    """Absolute path to ``backend/agent-worker/platform/win32/bootstrap.ps1`` in the repo."""
    backend_root = Path(__file__).resolve().parents[4]
    return backend_root / "agent-worker" / "platform" / "win32" / "bootstrap.ps1"


def bootstrap_command(
    bundle_source: str,
    artifact: str,
    *,
    script_path: str = f"{WINDOWS_DATA_ROOT}\\bootstrap.ps1",
    data_root: str = WINDOWS_DATA_ROOT,
) -> list[str]:
    """Build the elevated PowerShell argv to bootstrap a clean Windows VM from a verified bundle.

    ``artifact`` must be ``sha256:<64-hex>`` matching the bundle ZIP digest.
    ``bundle_source`` may be an ``https://`` URL or a local file path inside the VM.
    """
    if not artifact.startswith("sha256:") or len(artifact) != len("sha256:") + 64:
        raise ValueError(f"Expected artifact in 'sha256:<64-hex>' format, got {artifact!r}")
    is_url = bundle_source.startswith(("https://", "http://"))
    source_flag = "-BundleUrl" if is_url else "-BundlePath"
    return [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script_path,
        source_flag,
        bundle_source,
        "-Artifact",
        artifact,
        "-DataRoot",
        data_root,
    ]
