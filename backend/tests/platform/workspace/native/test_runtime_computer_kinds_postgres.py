"""Real PostgreSQL 17: a computer's meter row accepts catalog computer kinds.

Rolling computer billing records ``computer.personal`` / ``computer.project``.
The kind check must accept them without admitting arbitrary names.
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from .conftest import literal, seed_project


def _insert(pg, org: str, kind: str) -> None:
    run_id = f"cloud-workbench:{uuid4()}:1:1"
    pg.sql(
        "INSERT INTO public.runtime_billing_runs"
        "(run_id,org_id,runtime_kind,compute_profile,idempotency_key) VALUES ("
        f"{literal(run_id)},{literal(org)},{literal(kind)},'linux-2c2g',"
        f"{literal('runtime-reserve:' + run_id)});"
    )


@pytest.mark.parametrize(
    "kind", ["computer.personal", "computer.project", "workspace", "agent", "automation"]
)
def test_catalog_computer_kinds_and_original_sources_are_accepted(pg, kind):
    env = seed_project(pg)
    _insert(pg, env["org"], kind)


@pytest.mark.parametrize("kind", ["computer.", "Computer.personal", "anything", "computer.a b"])
def test_other_kinds_are_still_refused(pg, kind):
    env = seed_project(pg)
    with pytest.raises(RuntimeError, match="runtime_billing_runs_kind_check"):
        _insert(pg, env["org"], kind)
