"""Single-source-of-truth CLI catalog reader backed by `agent-worker/agent-compute/catalog.json`."""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

CATALOG_FILE = Path(__file__).resolve().parents[3] / "agent-worker" / "agent-compute" / "catalog.json"


@lru_cache(maxsize=1)
def load_cli_catalog(catalog_path: Path | None = None) -> dict[str, Any]:
    """Load and validate the pinned BYO CLI catalog JSON."""
    path = catalog_path or CATALOG_FILE
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("agents"), dict):
        raise ValueError("Invalid agent-compute catalog.json structure")
    return data


# An agent id is a URL path segment and a Host provider key.
AGENT_ID = re.compile(r"^[a-z][a-z0-9-]{0,31}$")


def catalog_agent_ids(catalog_path: Path | None = None) -> tuple[str, ...]:
    """The catalog's agent ids, in catalog order: the only list of BYO CLIs the Cloud keeps."""
    agents = load_cli_catalog(catalog_path)["agents"]
    ids = []
    for key, spec in agents.items():
        if not isinstance(spec, dict) or not AGENT_ID.match(key) or spec.get("id", key) != key:
            raise ValueError(f"agent-compute catalog.json entry {key!r} cannot name an agent")
        ids.append(key)
    if not ids:
        raise ValueError("agent-compute catalog.json names no agent")
    return tuple(ids)


def public_cli_catalog(catalog_path: Path | None = None) -> dict[str, Any]:
    """Return non-secret catalog metadata suitable for client consumption."""
    raw = load_cli_catalog(catalog_path)
    agents: list[dict[str, Any]] = []
    for agent_id, spec in raw["agents"].items():
        if not isinstance(spec, dict):
            continue
        agents.append(
            {
                "id": spec.get("id", agent_id),
                "name": spec.get("name", agent_id),
                "tier": int(spec.get("tier", 1)),
                "package": spec.get("package"),
                "version": spec.get("version"),
                "binary": spec.get("binary"),
                "auth_methods": list(spec.get("authMethods") or []),
                "modes": list(spec.get("modes") or []),
            }
        )
    return {
        "schema_version": raw.get("schemaVersion", 1),
        "updated_at": raw.get("updatedAt"),
        "agents": agents,
    }
