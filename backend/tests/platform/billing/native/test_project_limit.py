"""projects.max counts the Projects a Space has, not the ones it is deleting.

A deleted Project stays ``deleting`` until its deletion drains (seconds to
minutes; longer while work on it still holds a lease), while lists already
hide it. With limits enforced, a free Space (one Project) that had just
deleted its Project was told "Entitlement required" during that window.
Real PostgreSQL.
"""
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest

from tests.platform.billing.native.conftest import space


def create(pg, org_id, user_id, limit):
    """Creation as Cloud admits it: one idempotent operation, decided in SQL."""
    key = str(uuid4())
    digest = hashlib.sha256(key.encode()).hexdigest()
    result = json.loads(
        pg.sql(
            "SELECT public.create_project_idempotent("
            f"'{key}','{digest}','p-{uuid4().hex[:12]}','Plans',NULL,'{org_id}','{user_id}',"
            f"'{uuid4().hex}','empty',{limit})"
        )
    )
    return result


def finish(pg, created):
    """Its first content is in (the version engine's part, not under test here):
    the Project is ready, and only a ready Project can be deleted."""
    pg.sql(
        f"UPDATE projects SET lifecycle_status='ready' WHERE id='{created['project']['id']}'"
    )


def admitted(result):
    return result["outcome"] in ("created", "initializing_created")


def delete(pg, project_id, user_id):
    return json.loads(
        pg.sql(
            f"SELECT public.delete_project_control_plane('{project_id}','{user_id}',3600)"
        )
    )


@pytest.fixture
def deletion_ready(pg):
    # No stored objects here: the installed-inventory precondition of deletion
    # is met, and restored for the other tests on this pg.
    previous = pg.sql("SELECT inventory_complete FROM project_storage_inventory_state")
    pg.sql("UPDATE project_storage_inventory_state SET inventory_complete=true")
    yield
    pg.sql(
        "UPDATE project_storage_inventory_state SET inventory_complete="
        + ("true" if previous == "t" else "false")
    )


def test_a_deleted_project_frees_its_place_at_once(pg, deletion_ready):
    free = space(pg)
    org, owner = free["org"], free["owner"]
    first = create(pg, org, owner, 1)
    assert admitted(first), first

    # The limit holds while the Project is live.
    finish(pg, first)
    refused = create(pg, org, owner, 1)
    assert {k: refused.get(k) for k in ("outcome", "current", "maximum")} == {
        "outcome": "capacity_exceeded",
        "current": 1,
        "maximum": 1,
    }

    deleted = delete(pg, first["project"]["id"], owner)
    assert deleted.get("job", {}).get("project_id") == first["project"]["id"], deleted
    assert pg.sql(
        f"SELECT lifecycle_status FROM projects WHERE id='{first['project']['id']}'"
    ) == "deleting"  # still there for its cleanup window

    # ...but it no longer holds the Space's one place.
    second = create(pg, org, owner, 1)
    assert admitted(second), second
    assert create(pg, org, owner, 1)["outcome"] == "capacity_exceeded"


def test_a_project_still_initializing_counts(pg):
    free = space(pg)
    org, owner = free["org"], free["owner"]
    first = create(pg, org, owner, 1)
    assert admitted(first), first  # not finished: still initializing
    assert pg.sql(
        f"SELECT lifecycle_status FROM projects WHERE id='{first['project']['id']}'"
    ) == "initializing"
    assert create(pg, org, owner, 1)["outcome"] == "capacity_exceeded"


def test_pro_last_computer_slot_is_shared_across_members_and_creation_clients(pg):
    team = space(pg, members=2)
    org = team["org"]
    for _ in range(4):
        assert admitted(create(pg, org, team["owner"], 5))

    # Both client generations use this same RPC. Start two independent
    # connections against the last slot with distinct operation keys.
    start = Barrier(2, timeout=10)

    def claim(user_id):
        start.wait()
        return create(pg, org, user_id, 5)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(claim, team["members"]))
    assert sum(map(admitted, results)) == 1, results
    refused = next(row for row in results if not admitted(row))
    assert refused["outcome"] == "capacity_exceeded"
    assert refused["current"] == refused["maximum"] == 5

    # Reducing capacity blocks a new computer without deleting existing ones.
    limited = create(pg, org, team["owner"], 1)
    assert limited["outcome"] == "capacity_exceeded"
    assert pg.sql(f"SELECT count(*) FROM projects WHERE org_id='{org}'") == "5"
