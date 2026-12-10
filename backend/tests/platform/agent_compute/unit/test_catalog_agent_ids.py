"""The Cloud's BYO agent ids come from the CLI catalog, not from a second list.

The catalog (`agent-worker/agent-compute/catalog.json`) is what a cloud
computer's Host installs from; the API accepts exactly its ids, in its order,
so adding a CLI is one catalog entry, not a catalog entry plus code.
"""

from __future__ import annotations

import json
import typing

import pytest

from src.platform.agent_compute.catalog import catalog_agent_ids, load_cli_catalog
from src.platform.agent_compute.schemas import AgentId


def _write(tmp_path, agents):
    path = tmp_path / "catalog.json"
    path.write_text(json.dumps({"schemaVersion": 1, "agents": agents}), encoding="utf-8")
    return path


def test_the_api_accepts_exactly_the_catalog_ids_in_catalog_order():
    assert typing.get_args(AgentId) == tuple(load_cli_catalog()["agents"])
    assert catalog_agent_ids() == tuple(load_cli_catalog()["agents"])


def test_a_new_catalog_entry_is_a_new_agent_id(tmp_path):
    path = _write(tmp_path, {
        "codex": {"id": "codex"},
        "gemini": {"id": "gemini"},
    })
    assert catalog_agent_ids(path) == ("codex", "gemini")


@pytest.mark.parametrize("agents", [
    {},
    {"Claude Code": {"id": "Claude Code"}},
    {"claude": {"id": "codex"}},
    {"claude": "not an entry"},
])
def test_a_catalog_whose_ids_cannot_name_an_agent_is_refused(tmp_path, agents):
    with pytest.raises(ValueError):
        catalog_agent_ids(_write(tmp_path, agents))
