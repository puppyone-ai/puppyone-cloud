"""Placement layer: select an offering and build binding metadata from a ComputerRequest."""

from .policy import (
    BindingMetadata,
    ComputerRequest,
    PlacementDecision,
    read_binding_metadata,
    resolve_default_provider,
    resolve_project_provider,
    resolve_workspace_providers,
    select_computer,
    sort_offerings,
)

__all__ = [
    "BindingMetadata",
    "ComputerRequest",
    "PlacementDecision",
    "read_binding_metadata",
    "resolve_default_provider",
    "resolve_project_provider",
    "resolve_workspace_providers",
    "select_computer",
    "sort_offerings",
]
