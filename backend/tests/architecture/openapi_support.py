"""Shared OpenAPI path, enum-parameter, and required-parameter matching helpers."""

from __future__ import annotations

import re
from typing import Any

HTTP_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})


def canonical_path(path: str) -> str:
    """Normalize parameter names in an OpenAPI or client path template to `{}`."""
    return re.sub(r"\{[^}]+\}", "{}", path)


def _resolve_schema(schema: dict[str, Any], components: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(schema, dict):
        return {}
    if "$ref" in schema and isinstance(schema["$ref"], str):
        ref_name = schema["$ref"].rsplit("/", 1)[-1]
        resolved = (components.get("schemas") or {}).get(ref_name)
        if isinstance(resolved, dict):
            return resolved
    return schema


def _param_enum_values(param: dict[str, Any], components: dict[str, Any]) -> list[str] | None:
    schema = _resolve_schema(param.get("schema") or {}, components)
    enum_vals = schema.get("enum")
    if isinstance(enum_vals, list) and enum_vals and all(isinstance(v, str) for v in enum_vals):
        return enum_vals
    return None


def _expand_enum_variants(
    path: str,
    path_item: dict[str, Any],
    operation: dict[str, Any],
    components: dict[str, Any],
) -> list[str]:
    enum_params: dict[str, list[str]] = {}
    for source in (path_item.get("parameters") or [], operation.get("parameters") or []):
        if not isinstance(source, list):
            continue
        for param in source:
            if not isinstance(param, dict) or param.get("in") != "path":
                continue
            name = param.get("name")
            if isinstance(name, str):
                vals = _param_enum_values(param, components)
                if vals:
                    enum_params[name] = vals

    variants = [canonical_path(path)]
    if not enum_params:
        return variants

    expanded: list[list[str]] = [[]]
    for segment in path.split("/"):
        match = re.fullmatch(r"\{([^}]+)\}", segment)
        if match and match.group(1) in enum_params:
            choices = ["{}"] + enum_params[match.group(1)]
            expanded = [prefix + [choice] for prefix in expanded for choice in choices]
        elif match:
            expanded = [prefix + ["{}"] for prefix in expanded]
        else:
            expanded = [prefix + [segment] for prefix in expanded]
    for segs in expanded:
        candidate = "/".join(segs)
        if candidate not in variants:
            variants.append(candidate)
    return variants


def index_openapi_operations(openapi: dict[str, Any]) -> dict[tuple[str, str], tuple[str, dict[str, Any]]]:
    """Map `(METHOD, canonical_path)` -> `(original_openapi_path, operation_dict)`.

    Also indexes concrete enum variants for path parameters with string `enum` schemas
    (e.g. `/api/v1/projects/{project_id}/access/{collection}` matches `.../access/sessions`).
    """
    ops: dict[tuple[str, str], tuple[str, dict[str, Any]]] = {}
    components = openapi.get("components") or {}
    for path, path_item in (openapi.get("paths") or {}).items():
        if not isinstance(path_item, dict):
            continue
        for method_name, operation in path_item.items():
            upper = method_name.upper()
            if upper not in HTTP_METHODS or not isinstance(operation, dict):
                continue
            for variant in _expand_enum_variants(path, path_item, operation, components):
                ops.setdefault((upper, variant), (path, operation))
    return ops


def match_operation(
    ops: dict[tuple[str, str], tuple[str, dict[str, Any]]],
    method: str,
    path: str,
    *,
    allow_trailing_slash_fallback: bool = False,
) -> tuple[str, dict[str, Any]] | None:
    """Look up `(method, path)` in indexed OpenAPI operations."""
    upper = method.upper()
    canon = canonical_path(path)
    hit = ops.get((upper, canon))
    if hit is not None:
        return hit
    if allow_trailing_slash_fallback:
        alt = canon[:-1] if canon.endswith("/") and len(canon) > 1 else canon + "/"
        return ops.get((upper, alt))
    return None


def extract_required_contract(
    openapi: dict[str, Any],
    openapi_path: str,
    method: str,
) -> dict[str, Any]:
    """Extract required non-path parameters and required JSON requestBody fields."""
    path_item = (openapi.get("paths") or {}).get(openapi_path) or {}
    operation = path_item.get(method.lower()) or {}
    components = openapi.get("components") or {}

    required_params: dict[str, list[str]] = {}
    for source in (path_item.get("parameters") or [], operation.get("parameters") or []):
        if not isinstance(source, list):
            continue
        for param in source:
            if not isinstance(param, dict):
                continue
            location = param.get("in")
            name = param.get("name")
            if location in ("query", "header", "cookie") and param.get("required") and isinstance(name, str):
                required_params.setdefault(location, []).append(name)
    for loc in required_params:
        required_params[loc] = sorted(set(required_params[loc]))

    request_body = operation.get("requestBody") or {}
    body_required = bool(request_body.get("required", False))
    required_body_fields: list[str] = []
    json_media = ((request_body.get("content") or {}).get("application/json")) or {}
    schema = _resolve_schema(json_media.get("schema") or {}, components)
    if isinstance(schema.get("required"), list):
        required_body_fields = sorted(str(f) for f in schema["required"])
    elif isinstance(schema.get("anyOf"), list):
        # Intersection of non-null variants: only fields required by EVERY branch are strictly required.
        branch_reqs: list[set[str]] = []
        for branch in schema["anyOf"]:
            resolved = _resolve_schema(branch, components)
            if resolved.get("type") == "null":
                continue
            req = resolved.get("required")
            branch_reqs.append(set(str(f) for f in req) if isinstance(req, list) else set())
        if branch_reqs:
            required_body_fields = sorted(set.intersection(*branch_reqs))

    return {
        "required_params": required_params,
        "body_required": body_required,
        "required_body_fields": required_body_fields,
    }
