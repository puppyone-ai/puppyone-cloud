"""Linux guest platform: the layout every current Cloud Computer image ships."""

from .port import GuestPlatform, LayerScripts

LINUX = GuestPlatform(
    family="linux",
    status="available",
    node="node",
    agent_root="/opt/puppyone-agent",
    path_separator="/",
    repo_root="/workspace/repo",
    tunnel_credential_file="/run/puppyone-workbench/tunnel/reconnect.cred",
    layer_scripts=LayerScripts(install="install.sh", check="check.sh"),
)
