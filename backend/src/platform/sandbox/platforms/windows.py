"""Windows guest platform slot (available).

Defines the Windows guest runtime layout (Node on Windows, named pipes,
PowerShell provisioning layers, per-task low-privilege local Windows accounts
via PuppyOneTaskHelper, cua-driver-rs 0.73.1, and DXGI/GDI + OpenH264
puppyone-stream). Verified on Windows Server 2022 and Windows Server 2025.
"""

from .port import GuestPlatform, LayerScripts

WINDOWS = GuestPlatform(
    family="windows",
    status="available",
    node="node.exe",
    agent_root="C:\\ProgramData\\PuppyOne\\agent",
    path_separator="\\",
    repo_root="C:\\workspace\\repo",
    tunnel_credential_file="C:\\ProgramData\\PuppyOne\\run\\tunnel\\reconnect.cred",
    layer_scripts=LayerScripts(install="install.ps1", check="check.ps1"),
    reserved_reason=None,
)
