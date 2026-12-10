"""Pydantic request schemas for Agent Compute / Personal BYO Agent endpoints."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from .catalog import catalog_agent_ids

# Exactly the catalog's CLIs (agent-worker/agent-compute/catalog.json), in its order.
AgentId = Literal[catalog_agent_ids()]  # type: ignore[valid-type]


class PersonalAgentAuthStartRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    method: Literal["loopback", "device_code"] | None = None


class PersonalAgentAuthCallbackRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: str = Field(min_length=1, max_length=128)
    callback_url: str | None = Field(default=None, max_length=4096)
    code: str | None = Field(default=None, max_length=1024)


class PersonalAgentRunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: AgentId
    prompt: str = Field(min_length=1, max_length=200_000)
    model: str | None = Field(default=None, max_length=128)
    reasoning_effort: Literal["low", "medium", "high", "xhigh", "max"] | None = None
    cwd: str | None = Field(default=None, max_length=4096)
    session_id: str | None = Field(default=None, max_length=128)
    run_id: str | None = Field(default=None, max_length=128)


# Canonical aliases while preserving existing OpenAPI schema titles.
AgentComputeAuthStartRequest = PersonalAgentAuthStartRequest
AgentComputeAuthCallbackRequest = PersonalAgentAuthCallbackRequest
AgentComputeRunRequest = PersonalAgentRunRequest
