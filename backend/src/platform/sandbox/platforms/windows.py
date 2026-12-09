"""Windows guest platform slot (reserved).

The layout below is the intended target for the Windows guest runtime. It stays
``reserved`` until that runtime exists: a Windows build of the in-machine entries
(Node on Windows, named pipes instead of Unix sockets), PowerShell provisioning
layers, the Windows computer-use driver and screen streamer, and repository path
mapping in Agent tool policy. Only then flip ``status`` to ``available``.
"""

from .port import GuestPlatform, LayerScripts

WINDOWS = GuestPlatform(
    family="windows",
    status="reserved",
    node="node.exe",
    agent_root="C:\\ProgramData\\PuppyOne\\agent",
    path_separator="\\",
    repo_root="C:\\workspace\\repo",
    tunnel_credential_file="C:\\ProgramData\\PuppyOne\\run\\tunnel\\reconnect.cred",
    layer_scripts=LayerScripts(install="install.ps1", check="check.ps1"),
    reserved_reason="Windows guest runtime not built yet",
)
