from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

TERMINAL = frozenset({"succeeded", "stopped", "failed", "conflict", "outcome_unknown"})


class SubmitRun(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str = Field(min_length=1, max_length=128)
    agent_id: str | None = Field(default=None, min_length=1, max_length=128)
    scope_id: str | None = Field(default=None, min_length=1, max_length=128)
    session_id: str | None = Field(default=None, min_length=1, max_length=128)
    session_visibility: Literal["private", "project"] | None = None
    workbench_id: UUID | None = None
    request_id: UUID
    prompt: str = Field(min_length=1, max_length=100000)


class Approval(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision_id: UUID
    allow: bool


class UpdateSessionVisibility(BaseModel):
    model_config = ConfigDict(extra="forbid")
    visibility: Literal["private", "project"]


def public_run(run: dict, tools=()):
    optional = {}
    if run.get("workbench_id"):
        optional["workbench_id"] = run["workbench_id"]
    for key in (
        "user_id",
        "sender_name",
        "sender_avatar_url",
        "session_visibility",
        "session_owner_user_id",
        "session_owner_name",
    ):
        if run.get(key) is not None:
            optional[key] = run[key]
    return (
        {
            key: run[key]
            for key in (
                "id",
                "project_id",
                "agent_id",
                "session_id",
                "request_id",
                "prompt",
                "state",
                "execution_id",
                "sequence",
                "stop_requested",
                "snapshot",
                "publication",
                "created_at",
                "updated_at",
                "deadline",
            )
        }
        | optional
        | {
            "tools": [
                {key: tool.get(key) for key in ("call_id", "name", "input", "state")}
                | {"result": (tool.get("result") or {}).get("pi_result")}
                for tool in tools
            ]
        }
    )
