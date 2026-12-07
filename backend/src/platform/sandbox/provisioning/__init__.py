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
    initial_plan_for_features,
    load_layers,
    order,
    plan,
    required_network_domains,
    verify_versions_lock,
)
from .reconcile import (
    BACKGROUND_TASKS,
    clear_background_tasks,
    ensure,
    get_background_task,
    is_layered_resource,
    read,
    schedule_background,
    schedule_plan_sync,
    write_plan,
)
from .status import (
    COMPUTER_USE_FAILED_PROMPT,
    COMPUTER_USE_NOT_ENABLED_PROMPT,
    COMPUTER_USE_PROMPT,
    DEFAULT_DESKTOP_ETA_SECONDS,
    FAILED_RETRY_SECONDS,
    agent_note,
    computer_use_state,
    desktop_enabled_compat,
    summarize_receipts,
)

__all__ = [
    "BACKGROUND_TASKS",
    "COMPUTER_USE_FAILED_PROMPT",
    "COMPUTER_USE_NOT_ENABLED_PROMPT",
    "COMPUTER_USE_PROMPT",
    "DEFAULT_DESKTOP_ETA_SECONDS",
    "DEFAULT_LAYERS_DIR",
    "FAILED_RETRY_SECONDS",
    "VALID_WHEN",
    "ProvisioningLayer",
    "agent_note",
    "background_layer_ids",
    "clear_background_tasks",
    "computer_use_state",
    "create_layer_ids",
    "desktop_enabled_compat",
    "ensure",
    "get_background_task",
    "initial_plan_for_features",
    "is_layered_resource",
    "load_layers",
    "order",
    "plan",
    "read",
    "required_network_domains",
    "schedule_background",
    "schedule_plan_sync",
    "summarize_receipts",
    "verify_versions_lock",
    "write_plan",
]
