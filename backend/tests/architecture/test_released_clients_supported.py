"""Check the current Desktop candidate and supported stable versions.

Each file under ``released_clients/desktop-<version>.json`` records the endpoints
(and baseline required parameters) used by a shipped Desktop stable release.
Every backend PR must prove:
  1. None of those endpoints were deleted or changed HTTP method.
  2. None of those endpoints gained new required query/header/cookie parameters
     or new required JSON request-body fields that older clients do not send.
  3. None of the WebSocket endpoints used by older clients were removed.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from src.infra.data_migrations.release.acceptance import default_openapi_contract_paths
from tests.architecture.openapi_support import (
    canonical_path,
    extract_required_contract,
    index_openapi_operations,
    match_operation,
)

pytestmark = pytest.mark.contract

RELEASED_CLIENTS_DIR = Path(__file__).with_name("released_clients")


def find_released_client_incompatibilities(
    manifest: dict[str, Any],
    openapi: dict[str, Any],
    websocket_paths: set[str] | None = None,
) -> list[str]:
    """Compare a released client usage manifest against the backend OpenAPI spec."""
    ops = index_openapi_operations(openapi)
    issues: list[str] = []
    client_label = manifest.get("version") or manifest.get("client") or "unknown"

    for entry in manifest.get("endpoints") or []:
        method = str(entry["method"]).upper()
        path = str(entry["path"])
        hit = match_operation(ops, method, path)
        if hit is None:
            issues.append(f"[{client_label}] REMOVED endpoint: {method} {path}")
            continue

        openapi_path, _ = hit
        current_req = extract_required_contract(openapi, openapi_path, method)

        # 1. Required query / header / cookie parameters must not grow.
        if "required_params" in entry:
            baseline_params = entry.get("required_params") or {}
            for location, current_names in current_req["required_params"].items():
                allowed = set(baseline_params.get(location) or [])
                added = sorted(set(current_names) - allowed)
                if added:
                    issues.append(
                        f"[{client_label}] NEW required {location} param(s) on "
                        f"{method} {path}: {added}"
                    )

        # 2. Optional request body must not become required.
        if "body_required" in entry and not entry["body_required"] and current_req["body_required"]:
            issues.append(
                f"[{client_label}] Request body became required on {method} {path}"
            )

        # 3. Required top-level JSON request body fields must not grow.
        if "required_body_fields" in entry:
            allowed_fields = set(entry.get("required_body_fields") or [])
            added_fields = sorted(set(current_req["required_body_fields"]) - allowed_fields)
            if added_fields:
                issues.append(
                    f"[{client_label}] NEW required body field(s) on "
                    f"{method} {path}: {added_fields}"
                )

    if websocket_paths is not None:
        canonical_ws = {canonical_path(p) for p in websocket_paths}
        for ws in manifest.get("websockets") or []:
            ws_path = str(ws["path"])
            if canonical_path(ws_path) not in canonical_ws:
                issues.append(f"[{client_label}] REMOVED WebSocket endpoint: WS {ws_path}")

    return issues


def _released_manifest_paths() -> list[Path]:
    return default_openapi_contract_paths()


def _app_websocket_paths(app) -> set[str]:
    from starlette.routing import WebSocketRoute

    return {
        route.path
        for route in app.routes
        if isinstance(route, WebSocketRoute) and isinstance(getattr(route, "path", None), str)
    }


def test_released_client_manifests_exist():
    manifests = _released_manifest_paths()
    assert RELEASED_CLIENTS_DIR.parent / "desktop-qubits.json" in manifests
    assert {"desktop-0.5.0.json", "desktop-0.5.1.json"}.isdisjoint(p.name for p in manifests)
    for path in manifests:
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data.get("version"), f"{path.name} must record a version"
        assert data.get("endpoints"), f"{path.name} must contain endpoints"


@pytest.mark.parametrize("manifest_path", _released_manifest_paths(), ids=lambda p: p.name)
def test_released_desktop_client_is_fully_supported_by_current_backend(manifest_path: Path):
    from src.main import app

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    issues = find_released_client_incompatibilities(
        manifest,
        app.openapi(),
        websocket_paths=_app_websocket_paths(app),
    )
    assert issues == [], (
        f"Breaking API change detected for released client {manifest_path.name}:\n"
        + "\n".join(f"  - {item}" for item in issues)
    )


def test_compatibility_checker_catches_deleted_routes_and_new_required_params():
    baseline_manifest = {
        "version": "0.5.1",
        "endpoints": [
            {
                "method": "GET",
                "path": "/api/v1/agents/sessions",
                "required_params": {"query": ["agent_id", "project_id"]},
                "body_required": False,
                "required_body_fields": [],
            },
            {
                "method": "POST",
                "path": "/api/v1/projects/",
                "required_params": {},
                "body_required": True,
                "required_body_fields": ["name"],
            },
        ],
        "websockets": [{"path": "/api/v1/hosts/devices/{param}/connect"}],
    }

    # Relaxing a required query param (`agent_id` becomes optional) is backward-compatible.
    compatible_openapi = {
        "paths": {
            "/api/v1/agents/sessions": {
                "get": {
                    "parameters": [
                        {"name": "project_id", "in": "query", "required": True, "schema": {"type": "string"}},
                        {"name": "agent_id", "in": "query", "required": False, "schema": {"type": "string"}},
                    ]
                }
            },
            "/api/v1/projects/": {
                "post": {
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {"type": "object", "required": ["name"]}
                            }
                        },
                    }
                }
            },
        }
    }
    assert (
        find_released_client_incompatibilities(
            baseline_manifest,
            compatible_openapi,
            websocket_paths={"/api/v1/hosts/devices/{device_id}/connect"},
        )
        == []
    )

    # Adding a new required query param + new required body field + dropping WS breaks old clients.
    breaking_openapi = {
        "paths": {
            "/api/v1/agents/sessions": {
                "get": {
                    "parameters": [
                        {"name": "project_id", "in": "query", "required": True, "schema": {"type": "string"}},
                        {"name": "workspace_id", "in": "query", "required": True, "schema": {"type": "string"}},
                    ]
                }
            },
            "/api/v1/projects/": {
                "post": {
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {"type": "object", "required": ["name", "region"]}
                            }
                        },
                    }
                }
            },
        }
    }
    issues = find_released_client_incompatibilities(
        baseline_manifest,
        breaking_openapi,
        websocket_paths=set(),
    )
    assert any("NEW required query param" in msg and "workspace_id" in msg for msg in issues)
    assert any("NEW required body field" in msg and "region" in msg for msg in issues)
    assert any("REMOVED WebSocket endpoint" in msg for msg in issues)
