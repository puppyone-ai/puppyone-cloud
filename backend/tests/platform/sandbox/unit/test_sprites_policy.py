"""Unit tests for Level 4 Sprites 2 egress NetworkPolicy profiles."""

import json
from types import SimpleNamespace

import httpx
import pytest

from src.config import settings
from src.platform.sandbox.integrations.sprites.client import SpritesApiClient
from src.platform.sandbox.integrations.sprites.policy import (
    POLICY_HOST,
    POLICY_OPEN,
    POLICY_STANDARD,
    apply_initial_policy,
    rules_for_profile,
    select_policy_profile,
    task_internet_mode,
    update_policy,
)
from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api


def test_policy_profile_selection_separates_host_and_agents(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_EGRESS_DEFAULT", "standard")

    host_vm = SimpleNamespace(
        workbench_kind="project_host",
        internet_access=True,
        allow_shared_network_internet=False,
    )
    assert select_policy_profile(host_vm) == POLICY_HOST
    assert task_internet_mode(POLICY_HOST) == "restricted"
    assert rules_for_profile(POLICY_HOST) == [{"domain": "*", "action": "deny"}]

    personal_open = SimpleNamespace(
        workbench_kind="personal_agent",
        internet_access=True,
        allow_shared_network_internet=True,
    )
    assert select_policy_profile(personal_open) == POLICY_OPEN
    assert task_internet_mode(POLICY_OPEN) == "open"
    assert rules_for_profile(POLICY_OPEN) is None

    personal_standard = SimpleNamespace(
        workbench_kind="personal_agent",
        internet_access=False,
        allow_shared_network_internet=True,
    )
    assert select_policy_profile(personal_standard) == POLICY_STANDARD
    assert task_internet_mode(POLICY_STANDARD) == "open"
    monkeypatch.setattr(settings, "CLOUD_SCREEN_TURN_URLS", "turns:turn.puppyone.ai:5349")
    rules = rules_for_profile(POLICY_STANDARD)
    assert {"include": "defaults"} in rules
    assert {"domain": "turn.puppyone.ai", "action": "allow"} in rules


@pytest.mark.asyncio
async def test_apply_initial_policy_and_update_policy_rest_calls():
    seen = []

    def handler(request: httpx.Request):
        body = json.loads(request.content) if request.content else None
        seen.append((request.method, request.url.path, body))
        return httpx.Response(200, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        v2 = SpritesV2Api(SpritesApiClient("tok", client=http))
        await apply_initial_policy(v2, "pw-host", POLICY_HOST)
        await apply_initial_policy(v2, "pw-agent", POLICY_OPEN)
        await update_policy(v2, "pw-agent", POLICY_OPEN)

    assert seen == [
        ("POST", "/v1/sprites/pw-host/policy/network", {"rules": [{"domain": "*", "action": "deny"}]}),
        ("DELETE", "/v1/sprites/pw-agent/policy/network", None),
    ]
