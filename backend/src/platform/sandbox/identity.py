"""Resolve deployment aliases separately from durable resource identities."""

from __future__ import annotations

import re
from collections.abc import Mapping

from src.config import settings
from src.shared_types.compute_target import SPRITES_TARGETS as SPRITES
from src.shared_types.compute_target import TARGETS, canonical_target

from .control.registry import bound_deployment

BUNDLE = re.compile(r"sha256:[0-9a-f]{64}")
OCI = re.compile(r"[^\s@]+@sha256:[0-9a-f]{64}")


def configured_provider(name: str) -> str:
    """Only deployment configuration may consult the legacy mode switch."""
    return canonical_target(name, settings.CLOUD_AGENT_SPRITES_API_MODE)


def target_id(name: str) -> str:
    """One stable organization per adapter in this deployment."""
    value = getattr(settings, f"CLOUD_AGENT_{name.upper()}_TARGET_ID").strip()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}", value):
        raise ValueError(f"Invalid target for {name}")
    return value


def bound_provider(binding: Mapping | None, resource: Mapping | None = None) -> str:
    """Decode an existing identity without selecting an offering or modifying the row."""
    binding, resource = binding or {}, resource or {}
    names = {row["provider"] for row in (binding, resource) if row.get("provider")}
    legacy = "sprites" in names
    names.discard("sprites")
    if not legacy and not names.intersection(SPRITES):
        if len(names) != 1:
            raise ValueError("Missing or conflicting sandbox provider")
        name = next(iter(names))
        if name in TARGETS and TARGETS[name].bound_image:
            if binding and binding.get("binding_version") != 2:
                raise ValueError("Incomplete sandbox binding")
            expected = target_id(name)
            for row in (binding, resource):
                if row and row.get("target_id") != expected:
                    raise ValueError("Sandbox target mismatch")
        bound_deployment(name, binding, resource)
        return name
    for row in (binding, resource):
        version = row.get("api_version")
        if version:
            names.add(f"sprites_{version}")
    for artifact in (binding.get("artifact"), resource.get("image_id")):
        if BUNDLE.fullmatch(str(artifact)):
            names.add("sprites_v1")
        elif OCI.fullmatch(str(artifact)):
            names.add("sprites_v2")
    if len(names) != 1 or not names.issubset(SPRITES):
        raise ValueError("Missing or conflicting Sprites identity")
    name = next(iter(names))
    expected = target_id(name)
    for row in (binding, resource):
        if row.get("target_id", expected) != expected:
            raise ValueError("Sandbox target mismatch")
    if binding.get("binding_version") not in (None, 1, 2):
        raise ValueError("Unsupported sandbox binding version")
    if (
        binding.get("artifact")
        and resource.get("image_id")
        and binding["artifact"] != resource["image_id"]
    ):
        raise ValueError("Conflicting Sprites artifact")
    if binding.get("binding_version") == 2:
        if binding.get("target_id") != expected or binding.get("provider") != name:
            raise ValueError("Incomplete sandbox binding")
        if resource.get("resource_id") and resource.get("target_id") != expected:
            raise ValueError("Incomplete sandbox resource")
    bound_deployment(name, binding, resource)
    return name


def provider_queues(names: tuple[str, ...]) -> tuple[str, ...]:
    """The database still indexes legacy rows by their original provider key."""
    if set(names).intersection(SPRITES):
        return (*names, "sprites")
    return names


def binding_for_write(binding: dict) -> dict:
    """While deploying readers, legacy-configured environments keep the old SQL key."""
    if "deployment" in binding:
        return binding
    if settings.CLOUD_AGENT_SANDBOX_PROVIDER != "sprites" or binding[
        "provider"
    ] != configured_provider("sprites"):
        return binding
    return {
        **binding,
        "provider": "sprites",
        "binding_version": 1,
        "offering": "sprites/" + binding["offering"].split("/", 1)[1],
    }
