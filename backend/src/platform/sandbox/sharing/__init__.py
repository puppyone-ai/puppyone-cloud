"""Machine-to-machine workspace access. Independent of the backend control channel."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from ..identity import bound_provider
from ..port import (
    HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK,
    HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE,
    ensure_host_export_grant_for,
    host_export_endpoint_for,
    host_export_transport_kind,
    host_export_transport_wire,
    revoke_host_export_grant_for,
)


def require_link_affinity(host: dict, member: dict) -> None:
    """Check both ends before allocating, granting access or issuing SSH keys."""
    if (
        member.get("host_workbench_id") != host["id"]
        or host.get("project_id") != member.get("project_id")
        or bound_provider(host.get("binding"), host.get("resource"))
        != bound_provider(member.get("binding"), member.get("resource"))
    ):
        raise PermissionError("Workspace link does not belong to this project or provider")


@dataclass(frozen=True)
class WorkspaceLink:
    """A single workspace export over a private network or a provider service."""

    runtime: Any
    host: dict
    transport: str
    endpoint: dict

    @classmethod
    def for_host(cls, runtime, host: dict) -> WorkspaceLink:
        endpoint = (
            host_export_endpoint_for(runtime, host["resource"], binding=host.get("binding")) or {}
        )
        wire = endpoint.get("transport") or host_export_transport_wire(
            HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK
        )
        if host_export_transport_kind(wire) not in {
            HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK,
            HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE,
        }:
            raise ValueError("Unsupported workspace link")
        return cls(runtime, host, wire, endpoint)

    @property
    def managed(self) -> bool:
        return host_export_transport_kind(self.transport) == HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE

    def start_params(self, protocol: str) -> dict:
        params = {"protocol": protocol}
        if self.managed:
            params.update(transport=self.transport, port=self.endpoint["port"])
        return params

    def address(self, export: dict) -> tuple[str, int]:
        if self.managed:
            return self.endpoint["host_target"], self.endpoint["port"]
        return export["host_ip"], export["port"]

    async def grant(self, member_id: str, resource: dict) -> str | None:
        if not self.managed:
            return None
        grant = await ensure_host_export_grant_for(
            self.runtime,
            member_id,
            resource,
            self.host["resource"],
            binding=self.host.get("binding"),
        )
        if not grant:
            raise PermissionError("Provider did not authorize workspace link")
        return grant

    async def revoke(self, grant: str) -> None:
        await revoke_host_export_grant_for(
            self.runtime,
            grant,
            binding=self.host.get("binding"),
            resource=self.host.get("resource"),
        )
