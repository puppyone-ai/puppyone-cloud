"""Sandbox: pluggable compute providers behind one RuntimeProvider interface.

Layout rules (enforced by tests/architecture/test_entrypoint_architecture.py):

- Callers outside this package import only from ``src.platform.sandbox``,
  never from ``src.platform.sandbox.providers.*``.
- Each provider lives in ``providers/<name>/``, implements ``RuntimeProvider``
  (``port.py``) and depends only on ``port``, ``errors``, ``timing`` and its own
  SDK. Providers never import each other.
- This package never imports Workspace, Access or Agent code.
- Adding a provider means a new ``providers/<name>/`` folder plus one
  ``registry.PROVIDERS`` entry.

A provider owns compute lifecycle and channel transport; it never owns a Run,
authorizes a Project, selects Git refs, or interprets Loop messages.

``store`` records unretained ephemeral provider resources and ``reaper`` stops
idle ones through each provider's ``cleanup``. ``resources`` destroys and
verifies a resource known only by id (Project deletion); ``legacy_scope``
retires machines left by the removed Scope Sandbox product. ``bindings``
proves this process's configuration can operate a persisted binding.
``catalog`` registers sandbox Profiles (machine shape) and Features (optional
capabilities); Providers receive resolved values and never import it.
"""

from . import provisioning
from .bindings import require_binding
from .catalog import (
    BASE_PROFILE,
    FEATURES,
    PERSONAL_AGENT_PROFILE,
    PROFILES,
    SETTING_KEYS,
    SandboxFeature,
    SandboxProfile,
    binding_profile,
    default_profile,
    enabled_features,
    profile_artifact,
    profile_provider,
    resolve_features,
    settings_profile,
    validate_settings,
)
from .errors import WorkerDisconnected, WorkerLost, WorkspaceDiskLost, WorkspaceUnavailable
from .port import (
    HOST_EXPORT_COLLABORATION_MODE,
    HOST_EXPORT_TRANSPORT_NONE,
    HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK,
    HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE,
    RESOURCE_POOLS,
    SEND_TIMEOUT,
    SINGLE_HOST_COLLAB_ERROR_CODE,
    STREAM_COMMANDS,
    HostExportHooks,
    InPlaceUpgradeHooks,
    ProvisioningHooks,
    RuntimeCapabilities,
    RuntimeConnection,
    RuntimeProvider,
    RuntimeStream,
    RuntimeTransition,
    ensure_desktop_installed_for,
    ensure_host_export_grant_for,
    ensure_npm_installed_for,
    host_export_endpoint_for,
    host_export_transport_kind,
    host_export_transport_wire,
    is_desktop_installed_for,
    is_host_export_mode,
    is_host_export_row,
    provider_capabilities,
    resource_identity,
    revoke_host_export_grant_for,
    supports_in_place_upgrade,
    supports_npm_bootstrap,
    supports_on_demand_desktop,
    supports_provisioning_layers,
)
from .reaper import reclamation_passes, run_execution_reaper_once
from .registry import (
    PROVIDERS,
    binding_capabilities,
    close_provider_transports,
    default_capabilities,
    default_provider,
    is_sprites_v1_binding,
    is_sprites_v1_deployment,
    project_provider,
    provider_binding_extras,
    provider_capabilities_for_name,
    provider_class,
    resolve_host_export_endpoint,
    row_capabilities,
    runtime_provider,
    sprites_api_mode,
    uses_sprites_v1_single_host,
    workbench_mount_env,
    workspace_providers,
)
from .resources import destroy_resource, resource_absent
from .store import ExecutionSession, ExecutionSessionStore, durable_execution_store
from .timing import workspace_event, workspace_stage

__all__ = [
    "BASE_PROFILE",
    "FEATURES",
    "HOST_EXPORT_COLLABORATION_MODE",
    "HOST_EXPORT_TRANSPORT_NONE",
    "HOST_EXPORT_TRANSPORT_PRIVATE_NETWORK",
    "HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE",
    "PERSONAL_AGENT_PROFILE",
    "PROFILES",
    "PROVIDERS",
    "RESOURCE_POOLS",
    "SEND_TIMEOUT",
    "SETTING_KEYS",
    "SINGLE_HOST_COLLAB_ERROR_CODE",
    "STREAM_COMMANDS",
    "ExecutionSession",
    "ExecutionSessionStore",
    "HostExportHooks",
    "InPlaceUpgradeHooks",
    "ProvisioningHooks",
    "RuntimeCapabilities",
    "RuntimeConnection",
    "RuntimeProvider",
    "RuntimeStream",
    "RuntimeTransition",
    "SandboxFeature",
    "SandboxProfile",
    "WorkerDisconnected",
    "WorkerLost",
    "WorkspaceDiskLost",
    "WorkspaceUnavailable",
    "binding_capabilities",
    "binding_profile",
    "close_provider_transports",
    "default_capabilities",
    "default_profile",
    "default_provider",
    "destroy_resource",
    "durable_execution_store",
    "enabled_features",
    "ensure_desktop_installed_for",
    "ensure_host_export_grant_for",
    "ensure_npm_installed_for",
    "host_export_endpoint_for",
    "host_export_transport_kind",
    "host_export_transport_wire",
    "is_desktop_installed_for",
    "is_host_export_mode",
    "is_host_export_row",
    "is_sprites_v1_binding",
    "is_sprites_v1_deployment",
    "profile_artifact",
    "profile_provider",
    "project_provider",
    "provider_binding_extras",
    "provider_capabilities",
    "provider_capabilities_for_name",
    "provider_class",
    "provisioning",
    "reclamation_passes",
    "require_binding",
    "resolve_features",
    "resolve_host_export_endpoint",
    "resource_absent",
    "resource_identity",
    "revoke_host_export_grant_for",
    "row_capabilities",
    "run_execution_reaper_once",
    "runtime_provider",
    "settings_profile",
    "sprites_api_mode",
    "supports_in_place_upgrade",
    "supports_npm_bootstrap",
    "supports_on_demand_desktop",
    "supports_provisioning_layers",
    "uses_sprites_v1_single_host",
    "validate_settings",
    "workbench_mount_env",
    "workspace_event",
    "workspace_providers",
    "workspace_stage",
]
