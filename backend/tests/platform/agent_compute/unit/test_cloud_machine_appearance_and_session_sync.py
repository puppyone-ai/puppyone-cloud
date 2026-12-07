"""Contract tests for Cloud Machine appearance, project-scoped hosted sessions,
and cloud-synced Personal BYO Agent sessions.
"""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from src.platform.agent.service import AgentService
from src.platform.agent_compute.sessions import (
    PersonalAgentSessionStore,
    PersonalAgentSessionUpsert,
)
from src.platform.project.models import Project
from src.platform.project.presenters import project_to_out
from src.platform.project.schemas import ProjectAppearance, ProjectCreate, ProjectUpdate
from src.shared_types.grants import (
    GrantSource,
    ProjectAction,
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


# ── 2. Project-scoped hosted session history (no agent_id required) ──────────


def test_agent_service_history_without_agent_id_queries_project_view():
    repo = MagicMock()
    expected_sessions = [
        {"id": "sess-1", "agent_id": "agent-1", "mode": "cloud_pi", "title": "Hello"},
    ]
    repo.load_project_history_view.return_value = {
        "facts": {"project_id": "proj-1"},
        "sessions": expected_sessions,
    }
    admission = MagicMock()
    service = AgentService(repo, admission=admission)

    sessions = service.history("user-1", "proj-1", None, 200)
    assert sessions == expected_sessions
    repo.load_project_history_view.assert_called_once_with("user-1", "proj-1", 200)
    admission.authorization.authorize_facts.assert_called_once_with(
        {"project_id": "proj-1"}, "proj-1", "user-1", ProjectAction.AGENT_READ
    )


# ── 3. Cloud-synced Personal BYO Agent sessions ──────────────────────────────


class _FakeTableQuery:
    def __init__(self, rows: dict[tuple[str, str, str], dict]):
        self._rows = rows
        self._filters: list = []
        self._op = "select"
        self._payload = None
        self._order_col = None
        self._order_desc = False
        self._limit = None
        self._negate = False

    def select(self, *_args, **_kwargs):
        self._op = "select"
        return self

    def eq(self, col: str, val):
        self._filters.append(lambda row, c=col, v=val: row.get(c) == v)
        return self

    @property
    def not_(self):
        self._negate = True
        return self

    def is_(self, col: str, val):
        negate = self._negate
        self._negate = False
        if val == "null":
            if negate:
                self._filters.append(lambda row, c=col: row.get(c) is not None)
            else:
                self._filters.append(lambda row, c=col: row.get(c) is None)
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def upsert(self, payload: dict, **_kwargs):
        self._op = "upsert"
        self._payload = dict(payload)
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def execute(self):
        if self._op == "upsert":
            key = (
                self._payload["project_id"],
                self._payload["user_id"],
                self._payload["session_id"],
            )
            self._rows[key] = dict(self._payload)
            return SimpleNamespace(data=[dict(self._payload)])

        matched = [
            row
            for row in self._rows.values()
            if all(fn(row) for fn in self._filters)
        ]
        if self._op == "update":
            updated = []
            for row in matched:
                row.update(self._payload)
                updated.append(dict(row))
            return SimpleNamespace(data=updated)

        if self._order_col:
            matched.sort(
                key=lambda r: r.get(self._order_col) or "",
                reverse=self._order_desc,
            )
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=[dict(r) for r in matched])


class _FakeSupabase:
    def __init__(self):
        self.rows: dict[tuple[str, str, str], dict] = {}

    def table(self, _name: str):
        return _FakeTableQuery(self.rows)


def test_personal_agent_session_store_syncs_isolates_and_guards_stale_writes():
    db = _FakeSupabase()
    store = PersonalAgentSessionStore(db)

    # Device A creates a Codex session on Cloud Machine proj-1.
    saved = store.upsert_session(
        user_id="user-a",
        project_id="proj-1",
        session_id="byo-session-1",
        payload=PersonalAgentSessionUpsert(
            cli="codex",
            runtime_id="cloud-byo-codex",
            title="Check news",
            model="gpt-5.4",
            updated_at_ms=2000,
            next_seq=3,
            provider_sessions={"codex": "thread-xyz"},
            runs=[{"id": "run-1", "prompt": "hi", "state": "succeeded", "sequence": 1}],
        ),
    )
    assert saved["session_id"] == "byo-session-1"
    assert saved["provider_sessions"] == {"codex": "thread-xyz"}

    # Device B (same user) lists sessions and gets lightweight summary without runs.
    listed = store.list_sessions(user_id="user-a", project_id="proj-1")
    assert len(listed["sessions"]) == 1
    assert listed["sessions"][0]["provider_session_id"] == "thread-xyz"
    assert "runs" not in listed["sessions"][0]

    # Teammate user-b on the same project sees ZERO of user-a's personal BYO sessions.
    other = store.list_sessions(user_id="user-b", project_id="proj-1")
    assert other["sessions"] == []
    assert store.get_session(user_id="user-b", project_id="proj-1", session_id="byo-session-1") is None

    # Stale write from an older offline device must not overwrite newer state.
    kept = store.upsert_session(
        user_id="user-a",
        project_id="proj-1",
        session_id="byo-session-1",
        payload=PersonalAgentSessionUpsert(
            cli="codex",
            title="Stale title",
            updated_at_ms=1000,
            next_seq=2,
            runs=[],
        ),
    )
    assert kept["title"] == "Check news"
    assert len(kept["runs"]) == 1

    # Soft delete creates a tombstone and blocks stale resurrection.
    deleted = store.delete_session(user_id="user-a", project_id="proj-1", session_id="byo-session-1")
    assert deleted == {"deleted": True, "session_id": "byo-session-1"}
    listed_after = store.list_sessions(user_id="user-a", project_id="proj-1")
    assert listed_after["sessions"] == []
    assert "byo-session-1" in listed_after["deleted_session_ids"]
    with pytest.raises(HTTPException) as exc_info:
        store.upsert_session(
            user_id="user-a",
            project_id="proj-1",
            session_id="byo-session-1",
            payload=PersonalAgentSessionUpsert(cli="codex", title="Zombie", updated_at_ms=1500),
        )
    assert exc_info.value.status_code == 410
