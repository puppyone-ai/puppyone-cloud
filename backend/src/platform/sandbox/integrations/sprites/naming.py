"""Deterministic naming, cluster IDs, labels, internal DNS and ownership verification."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any
from uuid import UUID

from src.config import settings
from src.platform.sandbox.errors import WorkerDisconnected

SPRITE_NAME_RE = re.compile(r"pw-[0-9a-f]{32}\Z")
CLUSTER_ID_RE = re.compile(r"p-[0-9a-f]{1,32}\Z")
WORKSPACE_SERVICE_NAME = "workspace"
WORKSPACE_TCP_PORT = 2222
OWNER_LABEL = "puppyone-workbench"
PRODUCT_LABEL = "puppyone"


def sprite_name(execution_id: str) -> str:
    return "pw-" + UUID(execution_id).hex


def cluster_id_for_project(project_id: str) -> str:
    """Deterministic Sprites 2 cluster name for one Project."""
    raw = str(project_id or "").strip()
    if not raw:
        raise ValueError("Sprites requires a project_id for cluster isolation")
    try:
        hex_id = UUID(raw).hex[:24]
    except ValueError:
        hex_id = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return f"p-{hex_id}"


def validate_sprite_name(resource: dict[str, Any]) -> str:
    name = str(resource.get("resource_id") or "")
    if resource.get("provider") not in {
        "sprites",
        "sprites_v1",
        "sprites_v2",
    } or not SPRITE_NAME_RE.fullmatch(name):
        raise PermissionError("Invalid Sprites resource binding")
    return name


def environment_label(app_env: str | None = None) -> str:
    raw = (app_env if app_env is not None else settings.APP_ENV).strip().lower() or "development"
    cleaned = re.sub(r"[^a-z0-9-]+", "-", raw).strip("-") or "development"
    return f"env-{cleaned[:24]}"


def project_label(project_id: str) -> str:
    raw = str(project_id or "").strip()
    try:
        suffix = UUID(raw).hex[:24]
    except ValueError:
        suffix = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return f"project-{suffix}"


def kind_label(workbench_kind: str | None) -> str:
    kind = (workbench_kind or "project_host").strip().lower()
    if kind not in {"project_host", "personal_agent", "external_agent"}:
        kind = "project_host"
    return f"kind-{kind}"


def ownership_labels(resource: dict[str, Any]) -> list[str]:
    """Minimal immutable labels proving one Sprite belongs to a specific binding."""
    identity = {
        key: resource.get(key)
        for key in (
            "project_id",
            "workbench_id",
            "workbench_generation",
            "image_id",
            "resource_id",
        )
    }
    if any(value is None for value in identity.values()):
        raise ValueError("Sprites requires an owned workbench binding")
    digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode("utf-8")).hexdigest()[:32]
    return [OWNER_LABEL, "binding-" + digest]


def sprite_labels(
    resource: dict[str, Any],
    *,
    workbench_kind: str | None = None,
    app_env: str | None = None,
) -> list[str]:
    """Full Sprites 2 label set for ownership, reaper isolation, and observability."""
    base = ownership_labels(resource)
    extra = [
        PRODUCT_LABEL,
        environment_label(app_env),
        project_label(str(resource["project_id"])),
        kind_label(workbench_kind or resource.get("workbench_kind")),
    ]
    return list(dict.fromkeys([*base, *extra]))


def verify_sprite_ownership(row: dict[str, Any], resource: dict[str, Any]) -> None:
    """Fail closed if a remote Sprite's identity or ownership fence differs from the binding."""
    expected_name = validate_sprite_name(resource)
    required_labels = set(ownership_labels(resource))
    actual_labels = set(row.get("labels") or ())
    if (
        row.get("name") != expected_name
        or not row.get("id")
        or not required_labels.issubset(actual_labels)
        or (resource.get("sprites_id") and row["id"] != resource["sprites_id"])
    ):
        raise WorkerDisconnected("Sprite ownership differs from its binding")


def workspace_internal_host(host_sprite_name: str, *, cluster: str | None = None) -> str:
    """Sprites 2 internal DNS hostname for the Project Host's ``workspace`` TCP service."""
    if not SPRITE_NAME_RE.fullmatch(host_sprite_name or ""):
        raise ValueError("Invalid Project Host Sprite name")
    if cluster:
        return f"{WORKSPACE_SERVICE_NAME}--{host_sprite_name}--{cluster}.sprite.internal"
    return f"{WORKSPACE_SERVICE_NAME}--{host_sprite_name}.sprite.internal"
