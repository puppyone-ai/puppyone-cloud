"""Contract tests for Cloud Machine appearance and project-scoped hosted sessions."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest
from pydantic import ValidationError

from src.platform.project.models import Project
from src.platform.project.presenters import project_to_out
from src.platform.project.schemas import ProjectAppearance, ProjectCreate, ProjectUpdate
from src.shared_types.grants import (
    GrantSource,
    ProjectGrant,
    ProjectRole,
)


# ── 1. ProjectAppearance validation & serialization ────────────────────────────


def test_project_appearance_validates_and_preserves_extensible_keys():
    app = ProjectAppearance(
        shape="MacPro13",
        color="#5d7d9c",
        banner={"kind": "livery", "family": "Camo", "seed": 445},
        sticker="retro-84",
    )
    dumped = app.model_dump(mode="json", exclude_none=True)
    assert dumped["version"] == 1
    assert dumped["shape"] == "macpro13"
    assert dumped["color"] == "#5D7D9C"
    assert dumped["banner"] == {"kind": "livery", "family": "camo", "seed": 445}
    assert dumped["sticker"] == "retro-84"

    create = ProjectCreate(name="Trash Can", org_id="org-1", appearance=app)
    assert create.appearance is not None
    assert create.appearance.shape == "macpro13"

    update = ProjectUpdate(appearance=app)
    assert update.appearance is not None
    assert update.appearance.color == "#5D7D9C"


def test_project_appearance_rejects_malformed_color_or_shape():
    with pytest.raises(ValidationError):
        ProjectAppearance(color="blue")
    with pytest.raises(ValidationError):
        ProjectAppearance(shape="../bad")
    with pytest.raises(ValidationError):
        ProjectAppearance(banner={"kind": "color", "color": "not-hex"})


def test_project_to_out_includes_appearance():
    now = datetime.now(timezone.utc)
    project = Project(
        id="proj-trash",
        name="Trash Can",
        org_id="org-1",
        appearance={
            "version": 1,
            "shape": "macpro13",
            "color": "#5D7D9C",
            "banner": {"kind": "neutral"},
        },
        created_at=now,
        updated_at=now,
    )
    grant = ProjectGrant(
        project_id="proj-trash",
        org_id="org-1",
        user_id="user-1",
        role=ProjectRole.ADMIN,
        source=GrantSource.ORG_OWNER,
        capabilities=frozenset(),
    )
    out = project_to_out(project, grant, access_point_count=0)
    assert out.appearance == project.appearance
