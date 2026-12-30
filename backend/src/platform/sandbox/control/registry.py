"""Admission is explicit. A change in placement defaults cannot reinterpret a machine."""

from collections.abc import Mapping
from types import MappingProxyType

from ..contracts.topology import Deployment

SINGLE = Deployment("sprites_v2_single", "sprites_v2", "single_host")
ISOLATED = Deployment("sprites_v2_isolated", "sprites_v2", "host_and_agents")
DEPLOYMENTS = MappingProxyType({item.name: item for item in (SINGLE, ISOLATED)})


def deployment(name: str) -> Deployment:
    if not isinstance(name, str) or name not in DEPLOYMENTS:
        raise ValueError("Unsupported sandbox deployment")
    return DEPLOYMENTS[name]


def bound_deployment(provider: str, binding: Mapping, resource: Mapping) -> Deployment | None:
    """Unversioned V2 rows always retain their historical split behavior."""
    result = None
    for source in (binding, resource):
        if "deployment" not in source and "deployment_version" not in source:
            continue
        item = deployment(source.get("deployment"))
        version = source.get("deployment_version")
        if type(version) is not int or version != item.version or item.provider != provider:
            raise ValueError("Deployment provider or version mismatch")
        if result and item != result:
            raise ValueError("Conflicting sandbox deployments")
        result = item
    if provider == SINGLE.provider:
        if result == SINGLE and binding.get("artifact") and "deployment" not in binding:
            raise ValueError("Single requires an explicit binding")
        result = result or ISOLATED
    if result:
        for source in (binding, resource):
            if source.get("topology", result.topology) != result.topology:
                raise ValueError("Conflicting deployment topology")
            if result == SINGLE and (
                source.get("workspace_link", "none") != "none" or source.get("host_export")
            ):
                raise ValueError("Single cannot export a workspace")
    return result


def selected_deployment(row: Mapping | None, parent: Mapping | None = None) -> Deployment | None:
    """Before provisioning, only a server-side workbench pin may opt in."""
    row = row or {}
    pins = []
    for owner in (row, parent or {}):
        if owner.get("sandbox_deployment") is not None:
            pins.append(deployment(owner["sandbox_deployment"]))
        binding = owner.get("binding") or {}
        if "deployment" in binding:
            pins.append(deployment(binding["deployment"]))
    if not pins:
        return None
    if any(pin != pins[0] for pin in pins):
        raise ValueError("Conflicting computer and instance deployment")
    if pins[0].topology == "single_host" and (
        row.get("host_workbench_id")
        or row.get("agent_registration_id")
        or row.get("workbench_kind", "project_host") != "project_host"
        or not row.get("is_default")
    ):
        raise ValueError("Single cannot allocate a child machine")
    return pins[0]
