"""Deployment defaults select new resources; persisted bindings select existing ones."""

from collections.abc import Mapping
from importlib import import_module
from pathlib import Path
from typing import Any

from src.config import settings

from .port import (
    HOST_EXPORT_COLLABORATION_MODE,
    RuntimeCapabilities,
    RuntimeProvider,
    host_export_transport_kind,
)

DEFAULT_SPRITES_V1_BUNDLE = Path("/opt/runtime/worker.tar.gz")
DEFAULT_SPRITES_V1_SHA256 = Path("/opt/runtime/worker.sha256")

PROVIDERS = {
    "docker": (".providers.docker", "DockerRuntimeProvider"),
    "e2b": (".providers.e2b", "E2BRuntimeProvider"),
    "fly": (".providers.fly", "FlyRuntimeProvider"),
    "sprites": (".providers.sprites", "SpritesRuntimeProvider"),
}


def sprites_api_mode() -> str:
    """Active Fly Sprites generation for NEW workspaces (``v1`` or ``v2``)."""
    raw = (getattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2") or "v2").strip().lower()
    return "v1" if raw == "v1" else "v2"


def sprites_v1_bundle_configured() -> bool:
    """True when Sprites 1.0 has either explicit or image-baked worker bundle + digest."""
    if (settings.CLOUD_AGENT_SPRITES_BUNDLE or "").strip() and (
        settings.CLOUD_AGENT_SPRITES_SHA256 or ""
    ).strip():
        return True
    return DEFAULT_SPRITES_V1_BUNDLE.is_file() and DEFAULT_SPRITES_V1_SHA256.is_file()


def is_sprites_v1_binding(
    binding: dict[str, Any] | None,
    resource: dict[str, Any] | None = None,
) -> bool:
    """True when an already-bound workspace is pinned to Fly Sprites 1.0 (single-host mode)."""
    binding = binding if isinstance(binding, dict) else {}
    resource = resource if isinstance(resource, dict) else {}
    provider = binding.get("provider") or resource.get("provider")
    if provider != "sprites":
        return False
    explicit = str(resource.get("api_version") or binding.get("api_version") or "").strip().lower()
    if explicit in {"v1", "v2"}:
        return explicit == "v1"
    artifact = str(resource.get("image_id") or binding.get("artifact") or "")
    return artifact.startswith("sha256:")


def is_sprites_v1_deployment() -> bool:
    """True when newly allocated workspaces use Fly Sprites 1.0."""
    return default_provider() == "sprites" and sprites_api_mode() == "v1"


def uses_sprites_v1_single_host(host_row: dict[str, Any] | None) -> bool:
    """True when a Project routes Files, Agent Chat, BYO CLIs, and Screen onto one v1 Host Sprite.

    Already-bound Projects follow their Host's persisted provider & api_version
    (so legacy Fly Projects stay on Fly and future Sprites 2 Projects use dual-VM
    isolation, while existing Sprites 1 Projects stay cleanly on single-host).
    Unbound/retired Projects follow the active deployment router.
    """
    if isinstance(host_row, dict):
        state = host_row.get("state")
        binding = host_row.get("binding") if state != "retired" else None
        resource = host_row.get("resource") if state != "retired" else None
        if isinstance(binding, dict) and binding.get("provider"):
            return is_sprites_v1_binding(binding, resource)
        if isinstance(resource, dict) and resource.get("provider"):
            return is_sprites_v1_binding(binding, resource)
    return is_sprites_v1_deployment()


def default_provider() -> str:
    selected = settings.CLOUD_AGENT_SANDBOX_PROVIDER
    if selected == "auto":
        selected = settings.SANDBOX_TYPE
    if selected == "auto":
        selected = "e2b" if settings.E2B_API_KEY else "docker"
    if selected not in PROVIDERS:
        raise ValueError(f"Unsupported Agent sandbox provider: {selected}")
    return selected


def workspace_providers(default: str | None = None) -> tuple[str, ...]:
    """Default for new workspaces plus explicitly retained providers for old bindings."""
    selected = default if default is not None else default_provider()
    existing = [
        name.strip()
        for name in settings.CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS.split(",")
        if name.strip()
    ]
    if any(name not in PROVIDERS for name in existing):
        raise ValueError("Unsupported existing workspace provider")
    if settings.APP_ENV in {"staging", "production"} and "docker" in {selected, *existing}:
        raise ValueError("Hosted workspaces cannot use Docker")
    return tuple(dict.fromkeys([selected, *existing]))


def project_provider(host_row: dict | None = None, default: str | None = None) -> str:
    """Resolve the compute provider for a workbench under project-host affinity.

    All new Project Hosts select the deployment default (``sprites``). Non-Host
    workbenches (Personal Agent, External Agent) inherit their Project Host's
    persisted provider so legacy Fly Projects remain cleanly on ``fly`` with
    zero cross-provider mounts or unintended Fly mutations.
    """
    if isinstance(host_row, dict):
        host_binding = host_row.get("binding") or {}
        host_resource = host_row.get("resource") or {}
        bound = host_binding.get("provider") or host_resource.get("provider")
        if bound:
            if bound not in PROVIDERS:
                raise ValueError(f"Unsupported Agent sandbox provider: {bound}")
            return str(bound)
    return default if default is not None else default_provider()


def provider_class(name: str | None = None) -> type[Any]:
    selected = name if name is not None else default_provider()
    if selected not in PROVIDERS:
        raise ValueError(f"Unsupported Agent sandbox provider: {selected}")
    module, factory = PROVIDERS[selected]
    return getattr(import_module(module, package=__package__), factory)


def runtime_provider(name: str | None = None) -> RuntimeProvider:
    return provider_class(name)()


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
    if name not in PROVIDERS:
        return RuntimeCapabilities(recovery_backend=None)
    cls = provider_class(str(name))
    resolver = getattr(cls, "capabilities_for", None)
    if callable(resolver):
        return resolver(binding=binding_map, resource=resource_map)
    return cls.capabilities


def row_capabilities(row: Mapping[str, Any] | None) -> RuntimeCapabilities:
    """Resolve ``RuntimeCapabilities`` for a workspace row (or active default when retired/unbound)."""
    if isinstance(row, Mapping):
        state = row.get("state")
        binding = row.get("binding") if state != "retired" else None
        resource = row.get("resource") if state != "retired" else None
        if (isinstance(binding, Mapping) and binding.get("provider")) or (
            isinstance(resource, Mapping) and resource.get("provider")
        ):
            return binding_capabilities(binding, resource)
    return default_capabilities()


def provider_capabilities_for_name(
    name: str,
    *,
    host_row: Mapping[str, Any] | None = None,
) -> RuntimeCapabilities:
    """Resolve capabilities for ``name`` when selecting a new binding (honoring ``host_row`` affinity)."""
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
    effective_protocol = protocol or settings.CLOUD_AGENT_FLY_HOST_EXPORT_PROTOCOL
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
    if host_workbench_id:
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
    # Pre-provider-binding legacy rows default to the private-network host-export provider.
    name = str(binding.get("provider") or resource.get("provider") or "fly")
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
