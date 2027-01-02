"""
Project API Schemas

Defines frontend API request/response models, matching the frontend ProjectInfo type.
"""

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_APPEARANCE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


class ProjectAppearanceBanner(BaseModel):
    """Extensible composer banner descriptor for a Cloud Machine."""

    model_config = ConfigDict(extra="allow")

    kind: Literal["neutral", "color", "livery"]
    color: str | None = None
    family: str | None = Field(default=None, min_length=1, max_length=64)
    seed: int | None = Field(default=None, ge=0, le=0xFFFFFFFF)

    @field_validator("color")
    @classmethod
    def validate_color(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not _HEX_COLOR_RE.fullmatch(normalized):
            raise ValueError("banner color must be a #RRGGBB hex string")
        return normalized.upper()

    @field_validator("family")
    @classmethod
    def validate_family(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip().lower()
        if not _APPEARANCE_ID_RE.fullmatch(normalized):
            raise ValueError("banner family must be a lowercase slug")
        return normalized


class ProjectAppearance(BaseModel):
    """Extensible visual identity stored on a Cloud Machine (`projects.appearance`).

    Allows additional keys (`extra="allow"`) so newer clients can persist new
    visual attributes without breaking older server/client builds.
    """

    model_config = ConfigDict(extra="allow")

    version: int = Field(default=1, ge=1, le=100)
    shape: str | None = Field(default=None, min_length=1, max_length=64)
    color: str | None = None
    banner: ProjectAppearanceBanner | None = None

    @field_validator("shape")
    @classmethod
    def validate_shape(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip().lower()
        if not _APPEARANCE_ID_RE.fullmatch(normalized):
            raise ValueError("appearance shape must be a lowercase identifier")
        return normalized

    @field_validator("color")
    @classmethod
    def validate_color(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not _HEX_COLOR_RE.fullmatch(normalized):
            raise ValueError("appearance color must be a #RRGGBB hex string")
        return normalized.upper()


class CloudComputerIdentity(BaseModel):
    """Stable catalog identity. Runtime generations never enter this contract."""

    model_config = ConfigDict(frozen=True)
    kind: Literal["cloud"] = "cloud"
    id: str = Field(min_length=1)
    organization_id: str = Field(min_length=1)


class ProjectOut(BaseModel):
    """Project metadata response.

    Versioned files are intentionally not part of this contract. Directory
    listings and file reads belong to the Content API so project metadata can
    stay fast and available even when a historical content object is damaged.
    """

    id: str
    name: str
    description: str | None = None
    org_id: str
    visibility: str = "org"
    bound_git_branch: str = "main"
    appearance: dict[str, Any] | None = None
    updated_at: str | None = None
    access_point_count: int | None = 0
    computer_platform: Literal["linux", "windows"] = "linux"
    effective_role: Literal["admin", "editor", "viewer"]
    grant_source: Literal["org_owner", "project_member", "org_visibility"]
    capabilities: list[str]

    @computed_field
    @property
    def computer(self) -> CloudComputerIdentity:
        # Project and computer are two representations of the same row. Keep
        # one authority, including for idempotent responses and older clients.
        return CloudComputerIdentity(id=self.id, organization_id=self.org_id)


class ProjectAuthorizationOut(BaseModel):
    project_id: str
    org_id: str
    effective_role: Literal["admin", "editor", "viewer"]
    grant_source: Literal["org_owner", "project_member", "org_visibility"]
    capabilities: list[str]


class ProjectDeletionOut(BaseModel):
    """Public state of durable Project deletion; storage prefixes stay private."""

    project_id: str
    deletion_job_id: str
    status: Literal["pending", "running", "failed", "completed"]


class NativeRepositoryCreate(BaseModel):
    """Explicit new-repository profile; never a legacy activation request."""

    model_config = ConfigDict(extra="forbid")
    profile: Literal["native"]
    object_format: Literal["sha1", "sha256"] = "sha1"
    default_branch: str = Field(default="main", min_length=1, max_length=1000)

    @field_validator("default_branch")
    @classmethod
    def validate_branch(cls, value: str) -> str:
        from src.version_engine.write_engine.ref_transaction import validate_ref_name

        if value.startswith("-") or value == "HEAD":
            raise ValueError("invalid initial branch")
        validate_ref_name(("refs/heads/" + value).encode("utf-8"))
        return value


class ProjectCreate(BaseModel):
    """Strict empty-Project creation request.

    Seeded/template workflows have their own explicit endpoints and are not
    compatibility fields on this operation.
    """

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=200)
    description: str | None = None
    org_id: str = Field(min_length=1, max_length=200)
    repository: NativeRepositoryCreate | None = None
    appearance: ProjectAppearance | None = None

    @field_validator("org_id")
    @classmethod
    def normalize_org_id(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("org_id must not be blank")
        return normalized


class ProjectUpdate(BaseModel):
    """Update project request"""

    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = None
    visibility: Literal["org", "private"] | None = None
    bound_git_branch: str | None = None
    appearance: ProjectAppearance | None = None


class ProjectMemberOut(BaseModel):
    """Project member output"""

    id: str
    user_id: str
    email: str | None = None
    display_name: str | None = None
    avatar_url: str | None = None
    role: Literal["admin", "editor", "viewer"]
    created_at: str


class AddProjectMember(BaseModel):
    """Add project member"""

    user_id: str
    role: Literal["admin", "editor", "viewer"] = "editor"


class UpdateProjectMemberRole(BaseModel):
    """Update project member role"""

    role: Literal["admin", "editor", "viewer"]
