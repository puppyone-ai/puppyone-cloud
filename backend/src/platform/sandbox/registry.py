"""Deployment defaults select new resources; persisted bindings select existing ones."""

from collections.abc import Mapping
from importlib import import_module
from typing import Any

from src.config import settings
from src.shared_types.compute_target import TARGETS

from .catalog import get_catalog, resolve_offering_image
from .control.registry import ISOLATED, SINGLE, bound_deployment, selected_deployment
from .deployments.sprites_v2_isolated.bootstrap import mount_env
from .deployments.sprites_v2_single.bootstrap import bootstrap_env
from .errors import WorkspaceUnavailable
from .identity import bound_provider, configured_provider
from .placement import (
    resolve_default_provider,
    resolve_project_provider,
    resolve_workspace_providers,
)
from .port import (
    HOST_EXPORT_COLLABORATION_MODE,
    REGISTERED_PROVIDERS,
    RuntimeCapabilities,
    RuntimeProvider,
    host_export_transport_kind,
)

PROVIDERS = REGISTERED_PROVIDERS


def default_provider() -> str:
    return resolve_default_provider()


def workspace_providers(default: str | None = None) -> tuple[str, ...]:
    """Default for new workspaces plus explicitly retained providers for old bindings."""
    return resolve_workspace_providers(default)


def project_provider(host_row: dict | None = None, default: str | None = None) -> str:
    """Resolve the compute provider for a workbench under project-host affinity.

    New Project Hosts select the deployment default. Non-Host
    workbenches (Personal Agent, External Agent) inherit their Project Host's
    persisted provider to prevent cross-provider mounts.
    """
    return resolve_project_provider(host_row, default)


def provider_class(name: str | None = None) -> type[Any]:
    selected = configured_provider(name) if name is not None else default_provider()
    if selected not in PROVIDERS:
        raise ValueError(f"Unsupported Agent sandbox provider: {selected}")
    module, factory = PROVIDERS[selected]
    return getattr(import_module(module, package=__package__), factory)


def runtime_provider(name: str | None = None) -> RuntimeProvider:
    if not settings.CLOUD_COMPUTE_ENABLED:
        raise WorkspaceUnavailable("cloud_compute_disabled")
    cls = provider_class(name)
    # A single daemon cannot be both a trusted container fleet and a VM fleet.
    target = TARGETS.get(cls.name)
    if target and target.engine:
        engines = {TARGETS[name].engine for name in workspace_providers()}
        if (target.engine == "vm") != ("vm" in engines):
            raise WorkspaceUnavailable("workbench_provider_not_configured")
    return cls()


def default_capabilities() -> RuntimeCapabilities:
    """Capabilities of the active deployment's default compute provider."""
    cls = provider_class(default_provider())
    resolver = getattr(cls, "capabilities_for", None)
    if callable(resolver):
        return resolver()
    return cls.capabilities


def binding_capabilities(
    binding: Mapping[str, Any] | None,
    resource: Mapping[str, Any] | None = None,
) -> RuntimeCapabilities:
    """Resolve ``RuntimeCapabilities`` from a persisted binding/resource without instantiating SDK clients."""
    binding_map = binding if isinstance(binding, Mapping) else {}
    resource_map = resource if isinstance(resource, Mapping) else {}
    name = binding_map.get("provider") or resource_map.get("provider")
    if not name:
        return default_capabilities()
    name = bound_provider(binding_map, resource_map)
    if name not in PROVIDERS:
        return RuntimeCapabilities(recovery_backend=None)
    cls = provider_class(name)
    resolver = getattr(cls, "capabilities_for", None)
    base = resolver(binding=binding_map, resource=resource_map) if callable(resolver) else cls.capabilities
    plan = bound_deployment(name, binding_map, resource_map)
    return plan.capabilities(base) if plan else base


def row_capabilities(row: Mapping[str, Any] | None) -> RuntimeCapabilities:
    """Resolve ``RuntimeCapabilities`` for a workspace row (or active default when retired/unbound)."""
    if isinstance(row, Mapping):
        plan = selected_deployment(row)
        state = row.get("state")
        binding = row.get("binding") if state != "retired" else None
        resource = row.get("resource") if state != "retired" else None
        if (isinstance(binding, Mapping) and binding.get("provider")) or (
            isinstance(resource, Mapping) and resource.get("provider")
        ):
            if plan and (binding or {}).get("deployment") != plan.name:
                raise ValueError("Deployment does not match stored binding")
            return binding_capabilities(binding, resource)
        if plan:
            return plan.capabilities(provider_class(plan.provider).capabilities)
        # Not started yet: the operating system chosen at creation decides.
        platform = (row.get("sandbox_settings") or {}).get("platform")
        if platform not in (None, "linux"):
            return provider_class(get_catalog().placement[platform].providers[0]).capabilities
    return default_capabilities()


def offered_platforms() -> list[str]:
    """Operating systems this deployment can start a new Cloud Computer with."""
    catalog, configured = get_catalog(), workspace_providers()
    offered = ["linux"]
    for platform, rule in catalog.placement.items():
        if platform != "linux" and any(
            name in configured and resolve_offering_image(offering)
            for name in rule.providers
            for offering in catalog.offerings_by_provider.get(name, ())
            if offering.status == "enabled"
        ):
            offered.append(platform)
    return offered


def provider_capabilities_for_name(
    name: str,
    *,
    host_row: Mapping[str, Any] | None = None,
) -> RuntimeCapabilities:
    """Resolve capabilities for ``name`` when selecting a new binding (honoring ``host_row`` affinity)."""
    if name == "sprites":
        name = project_provider(host_row, name)
    if name not in PROVIDERS:
        return RuntimeCapabilities(recovery_backend=None)
    cls = provider_class(name)
    resolver = getattr(cls, "capabilities_for", None)
    if callable(resolver):
        if isinstance(host_row, Mapping):
            return resolver(binding=host_row.get("binding"), resource=host_row.get("resource"))
        return resolver()
    return cls.capabilities


def provider_binding_extras(
    name: str,
    *,
    host_row: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Provider-owned extra binding fields (e.g. ``api_version`` for multi-generation providers)."""
    if name == "sprites":
        name = project_provider(host_row, name)
    spec = TARGETS.get(name)
    if spec and spec.generation:
        return {"api_version": spec.generation}
    if name not in PROVIDERS:
        return {}
    cls = provider_class(name)
    extras_fn = getattr(cls, "binding_extras", None)
    if callable(extras_fn):
        return dict(extras_fn(host_row=host_row))
    return {}


def workbench_mount_env(
    binding: Mapping[str, Any] | None,
    resource: Mapping[str, Any] | None = None,
    *,
    host_workbench_id: str | None = None,
    protocol: str | None = None,
) -> dict[str, str]:
    """Build worker boot mount environment variables without provider branches in business code."""
    binding_map = binding if isinstance(binding, Mapping) else {}
    resource_map = resource if isinstance(resource, Mapping) else {}
    name = binding_map.get("provider") or resource_map.get("provider")
    effective_protocol = protocol or settings.CLOUD_AGENT_HOST_EXPORT_PROTOCOL
    if name:
        name = bound_provider(binding_map, resource_map)
        plan = bound_deployment(name, binding_map, resource_map)
        if plan == SINGLE:
            return bootstrap_env(binding_map, host_workbench_id)
        if plan == ISOLATED:
            return mount_env(host_workbench_id, effective_protocol)
    if name in PROVIDERS:
        cls = provider_class(str(name))
        env_fn = getattr(cls, "workbench_mount_env", None)
        if callable(env_fn):
            return dict(
                env_fn(
                    binding=binding_map,
                    resource=resource_map,
                    host_workbench_id=host_workbench_id,
                    protocol=effective_protocol,
                )
            )
    if host_workbench_id and name in PROVIDERS and binding_capabilities(binding_map, resource_map).host_export_transport != "none":
        return {
            "PUPPYONE_WORKSPACE_MOUNT_MODE": HOST_EXPORT_COLLABORATION_MODE,
            "PUPPYONE_HOST_EXPORT_PROTOCOL": effective_protocol,
        }
    return {}


def resolve_host_export_endpoint(storage_row: Mapping[str, Any]) -> dict[str, Any]:
    """Resolve the host-export endpoint & transport metadata for a Project Host storage row."""
    binding = storage_row.get("binding") if isinstance(storage_row.get("binding"), Mapping) else {}
    resource = (
        storage_row.get("resource") if isinstance(storage_row.get("resource"), Mapping) else {}
    )
    name = bound_provider(binding, resource)
    if name not in PROVIDERS:
        raise ValueError(f"Unsupported Agent sandbox provider: {name}")
    cls = provider_class(name)
    resolver = getattr(cls, "host_export_endpoint_for_resource", None)
    if not callable(resolver):
        raise ValueError(f"Provider {name!r} does not support host-export endpoints")
    endpoint = dict(resolver(resource))
    endpoint["transport_kind"] = host_export_transport_kind(endpoint.get("transport"))
    return endpoint


async def close_provider_transports():
    """Application shutdown releases shared connections, never provider compute."""
    import sys

    for module, factory in PROVIDERS.values():
        loaded = sys.modules.get(__package__ + module if module.startswith(".") else module)
        if loaded is not None:
            close = getattr(getattr(loaded, factory), "shutdown_transports", None)
            if close is not None:
                await close()
