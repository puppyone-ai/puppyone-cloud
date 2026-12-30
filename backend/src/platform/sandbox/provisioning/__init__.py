"""Cloud Computer provisioning orchestration (layers, plans, receipts, reconciliation).

Pure data plus orchestration logic inside the sandbox boundary. Never imports
Workspace, Access, Agent, or entitlement modules; callers pass entitlement
decisions in.
"""

from .layers import (
    DEFAULT_LAYERS_DIR,
    VALID_WHEN,
    ProvisioningLayer,
    background_layer_ids,
    create_layer_ids,
    desktop_layer_id,
    feature_layer_ids,
    initial_plan_for_features,
    layers_for_feature,
    layers_for_platform,
    load_layers,
    order,
    plan,
    required_network_domains,
    verify_versions_lock,
)
from .reconcile import (
    BACKGROUND_TASKS,
    clear_background_tasks,
    deliver_host_enrollment,
    ensure,
    get_background_task,
    image_host_ready,
    verify_host_bootstrap,
    is_layered_resource,
    read,
    schedule_background,
    schedule_host_enrollment,
    schedule_plan_sync,
    sync,
    write_plan,
)
from .status import (
    DEFAULT_DESKTOP_ETA_SECONDS,
    FAILED_RETRY_SECONDS,
    computer_use_state,
    desktop_enabled_compat,
    summarize_receipts,
)

__all__ = [
    "BACKGROUND_TASKS",
    "DEFAULT_DESKTOP_ETA_SECONDS",
    "DEFAULT_LAYERS_DIR",
    "FAILED_RETRY_SECONDS",
    "VALID_WHEN",
    "ProvisioningLayer",
    "background_layer_ids",
    "clear_background_tasks",
    "computer_use_state",
    "create_layer_ids",
    "deliver_host_enrollment",
    "desktop_enabled_compat",
    "desktop_layer_id",
    "ensure",
    "feature_layer_ids",
    "get_background_task",
    "image_host_ready",
    "verify_host_bootstrap",
    "initial_plan_for_features",
    "is_layered_resource",
    "layers_for_feature",
    "layers_for_platform",
    "load_layers",
    "order",
    "plan",
    "read",
    "required_network_domains",
    "schedule_background",
    "schedule_host_enrollment",
    "schedule_plan_sync",
    "summarize_receipts",
    "sync",
    "verify_versions_lock",
    "write_plan",
]
