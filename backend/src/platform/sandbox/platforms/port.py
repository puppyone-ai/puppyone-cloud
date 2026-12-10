"""Guest platform contract: where PuppyOne's in-machine runtime lives on one OS family.

A guest platform answers the questions the backend asks about the *inside* of a
Cloud Computer, independently of which provider created it:

- which interpreter and directory hold the in-machine runtime entries
  (``controller``, ``workbench-file-client``, stream relays, ...);
- where the Project repository is mounted;
- which script files a provisioning layer ships for this OS family.

Providers own lifecycle (create, pause, resume, delete). Transports own how bytes
reach the machine. This module is a leaf: it imports nothing from ``sandbox``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

PlatformStatus = Literal["available", "reserved"]

# Bindings written before multi-platform metadata carry no ``platform``; they are Linux.
LEGACY_PLATFORM = "linux"

# Logical stream service -> in-machine relay entry (file stem under ``agent_root``).
STREAM_ENTRIES: dict[str, str] = {
    "screen": "desktop-relay",
    "screen_signal": "desktop-signal-relay",
    "agent_exec": "exec-relay",
}


@dataclass(frozen=True)
class LayerScripts:
    """File names a provisioning layer ships for one OS family."""

    install: str
    check: str

    @property
    def files(self) -> tuple[str, str]:
        return (self.install, self.check)


@dataclass(frozen=True)
class GuestPlatform:
    """In-machine layout and entry commands for one OS family.

    ``status="reserved"`` declares the slot without making it usable: the catalog
    refuses enabled offerings for a reserved family, so nothing can be sold on it
    until its guest runtime exists.
    """

    family: str
    status: PlatformStatus
    node: str
    agent_root: str
    path_separator: str
    repo_root: str
    tunnel_credential_file: str
    layer_scripts: LayerScripts
    reserved_reason: str | None = None

    @property
    def available(self) -> bool:
        return self.status == "available"

    def agent_path(self, *parts: str) -> str:
        """Absolute in-machine path below the runtime directory."""
        return self.path_separator.join((self.agent_root, *parts))

    def agent_command(self, entry: str, *args: object) -> list[str]:
        """argv that starts one runtime entry (``<entry>.mjs``) with positional ``args``."""
        if not entry or "/" in entry or "\\" in entry or entry.endswith(".mjs"):
            raise ValueError(f"Runtime entry must be a bare name, got {entry!r}")
        return [self.node, self.agent_path(f"{entry}.mjs"), *(str(arg) for arg in args)]

    def stream_command(self, service: str) -> list[str]:
        """argv of the in-machine relay behind a streamable service."""
        try:
            entry = STREAM_ENTRIES[service]
        except KeyError:
            raise ValueError(f"Unknown stream service: {service}") from None
        return self.agent_command(entry)

    @property
    def stream_commands(self) -> dict[str, list[str]]:
        return {service: self.stream_command(service) for service in STREAM_ENTRIES}


class PlatformUnavailable(RuntimeError):
    """Raised when code asks a reserved guest platform for a usable runtime."""
