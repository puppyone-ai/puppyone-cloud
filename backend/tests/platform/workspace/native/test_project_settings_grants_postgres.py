"""Real PostgreSQL 17: the backend can write every project setting it exposes.

public.projects grants service_role UPDATE column by column. A column added to
the project update model without its grant fails only at runtime, as
`permission denied for table projects` (42501) surfaced as HTTP 400.
"""

from __future__ import annotations

import json

from src.platform.project.supabase_schemas import ProjectUpdate

from .conftest import literal, seed_project


def _can_update(pg, column: str) -> bool:
    return pg.row(
        "SELECT has_column_privilege('service_role','public.projects',"
        f"{literal(column)},'UPDATE') AS ok"
    )["ok"]


def test_every_project_update_field_is_writable_by_the_backend(pg):
    fields = sorted(ProjectUpdate.model_fields)
    assert "appearance" in fields
    missing = [field for field in fields if not _can_update(pg, field)]
    assert missing == [], f"service_role lacks UPDATE on public.projects: {missing}"
    # The control plane alone moves a project through its lifecycle.
    assert _can_update(pg, "lifecycle_status") is False


def test_the_backend_saves_a_cloud_machine_appearance(pg):
    env = seed_project(pg)
    appearance = {
        "version": 1,
        "shape": "cray1",
        "color": "#9C616E",
        "banner": {"kind": "livery", "family": "camo", "seed": 5372},
    }
    pg.sql(
        "BEGIN; SET LOCAL ROLE service_role; "
        f"UPDATE public.projects SET appearance={literal(json.dumps(appearance))}::jsonb "
        f"WHERE id={literal(env['project'])}; COMMIT;"
    )
    saved = pg.row(f"SELECT appearance FROM public.projects WHERE id={literal(env['project'])}")[
        "appearance"
    ]
    assert saved == appearance
