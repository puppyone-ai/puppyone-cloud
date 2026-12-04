import base64
import binascii
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

TERMINAL = frozenset({"succeeded", "stopped", "failed", "conflict", "outcome_unknown"})
ALLOWED_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/gif", "image/webp"})
MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_ATTACHMENTS_PER_RUN = 4


class ImageAttachment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["image"] = "image"
    name: str = Field(min_length=1, max_length=256)
    mime_type: Literal["image/png", "image/jpeg", "image/gif", "image/webp"]
    data_base64: str = Field(min_length=1, max_length=14_000_000)

    @field_validator("data_base64")
    @classmethod
    def validate_base64_payload(cls, value: str) -> str:
        raw = value.strip()
        if raw.startswith("data:") and ";base64," in raw:
            raw = raw.split(";base64,", 1)[1].strip()
        compact = "".join(raw.split())
        if not compact:
            raise ValueError("Image attachment payload is empty")
        try:
            decoded = base64.b64decode(compact, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("Image attachment payload is not valid base64") from exc
        if not decoded or len(decoded) > MAX_IMAGE_ATTACHMENT_BYTES:
            raise ValueError("Image attachment exceeds byte limit")
        return compact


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
    attachments: list[ImageAttachment] = Field(
        default_factory=list, max_length=MAX_ATTACHMENTS_PER_RUN
    )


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
