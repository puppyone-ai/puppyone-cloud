"""One durable deployment per logical computer. No credentials or SDK access."""

from dataclasses import dataclass, replace
from typing import Literal

from ..port import RuntimeCapabilities


@dataclass(frozen=True, slots=True)
class Deployment:
    name: str
    provider: str
    topology: Literal["single_host", "host_and_agents"]
    version: int = 1

    def capabilities(self, base: RuntimeCapabilities) -> RuntimeCapabilities:
        return replace(
            base,
            topology=self.topology,
            owner_only_execution=self.topology == "single_host",
            host_export_transport=base.host_export_transport
            if self.topology == "host_and_agents"
            else "none",
        )

    def metadata(self) -> dict:
        return {"deployment": self.name, "deployment_version": self.version}
