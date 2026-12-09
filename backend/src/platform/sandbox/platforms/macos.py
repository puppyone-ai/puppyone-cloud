"""macOS guest platform slot (reserved).

Same in-machine layout as Linux, so POSIX layer scripts are reused. It stays
``reserved`` until the runtime, provisioning layers and screen path have been
built and accepted on a real macOS host.
"""

from .port import GuestPlatform, LayerScripts

MACOS = GuestPlatform(
    family="macos",
    status="reserved",
    node="node",
    agent_root="/opt/puppyone-agent",
    path_separator="/",
    repo_root="/Users/Shared/puppyone/repo",
    tunnel_credential_file="/Library/Application Support/PuppyOne/run/tunnel/reconnect.cred",
    layer_scripts=LayerScripts(install="install.sh", check="check.sh"),
    reserved_reason="macOS guest runtime not built yet",
)
