"""Real PostgreSQL 17 tests proving `cloud_workbench_update_binding` works as `service_role`.

Reproduces the exact P0 split-brain bug (`42501 permission denied for table cloud_workbenches`
when `service_role` issued direct `UPDATE public.cloud_workbenches`) and proves the new
fenced `SECURITY DEFINER` RPC `public.cloud_workbench_update_binding` enforces all
ownership, version, operation-fence, provider, and persistent-volume invariants.
"""

from __future__ import annotations

import json
from uuid import uuid4

import pytest

from .conftest import NativeDatabase, literal, make_running_workbench, seed_project

pytestmark = pytest.mark.native


def _as_service_role(pg: NativeDatabase, sql: str) -> str:
    return pg.sql(f"BEGIN; SET LOCAL ROLE service_role; {sql}; COMMIT;")


def test_service_role_cannot_direct_update_but_can_call_update_binding_rpc(pg: NativeDatabase):
    ids = seed_project(pg)
    wb = make_running_workbench(pg, ids["owner"], ids["project"])
    # Attach a persistent volume_id via superuser seed to verify volume preservation.
    initial_resource = {
        **wb["resource"],
        "volume_id": "vol_original_disk_1",
        "image_id": "registry.fly.io/app@sha256:old",
    }
    pg.sql(
        f"UPDATE public.cloud_workbenches SET resource = {literal(initial_resource)} "
        f"WHERE id = {literal(wb['id'])};"
    )
    wb = json.loads(
        pg.sql(f"SELECT to_jsonb(w) FROM public.cloud_workbenches w WHERE id = {literal(wb['id'])};")
    )

    # 0. Verify strict RPC privilege confinement: service_role only (never anon/authenticated).
    sig = "public.cloud_workbench_update_binding(uuid,uuid,bigint,jsonb,jsonb,uuid)"
    assert pg.sql(f"SELECT has_function_privilege('anon', '{sig}', 'EXECUTE');") == "f"
    assert pg.sql(f"SELECT has_function_privilege('authenticated', '{sig}', 'EXECUTE');") == "f"
    assert pg.sql(f"SELECT has_function_privilege('service_role', '{sig}', 'EXECUTE');") == "t"

    # 1. Reproduce P0 root cause: direct UPDATE as service_role MUST fail with permission denied (42501).
    with pytest.raises(RuntimeError, match="permission denied for table cloud_workbenches"):
        _as_service_role(
            pg,
            f"UPDATE public.cloud_workbenches SET version = version + 1 WHERE id = {literal(wb['id'])}",
        )

    # 2. Fenced SECURITY DEFINER RPC succeeds as service_role and bumps version + compute_epoch.
    new_binding = {**wb["binding"], "artifact": "registry.fly.io/app@sha256:new"}
    new_resource = {
        **initial_resource,
        "resource_id": "vm-replacement-2",
        "image_id": "registry.fly.io/app@sha256:new",
    }
    raw = _as_service_role(
        pg,
        "SELECT public.cloud_workbench_update_binding("
        f"{literal(wb['id'])}::uuid, "
        f"{literal(wb['generation'])}::uuid, "
        f"{wb['version']}::bigint, "
        f"{literal(new_binding)}, "
        f"{literal(new_resource)}, "
        "NULL::uuid"
        ")::text",
    )
    updated = json.loads(raw)
    assert updated["version"] == wb["version"] + 1
    assert updated["compute_epoch"] == wb["compute_epoch"]
    assert updated["binding"]["artifact"] == "registry.fly.io/app@sha256:new"
    assert updated["resource"]["resource_id"] == "vm-replacement-2"
    assert updated["resource"]["volume_id"] == "vol_original_disk_1"

    # 3. Stale version is rejected with workbench_version_conflict.
    with pytest.raises(RuntimeError, match="workbench_version_conflict"):
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_update_binding("
            f"{literal(wb['id'])}::uuid, "
            f"{literal(wb['generation'])}::uuid, "
            f"{wb['version']}::bigint, "
            f"{literal(new_binding)}, "
            f"{literal(new_resource)}, "
            "NULL::uuid"
            ")",
        )

    # 4. Swapping persistent volume_id is forbidden (workbench_resource_mismatch).
    swapped_disk = {**new_resource, "volume_id": "vol_wrong_disk_999"}
    with pytest.raises(RuntimeError, match="workbench_resource_mismatch"):
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_update_binding("
            f"{literal(wb['id'])}::uuid, "
            f"{literal(wb['generation'])}::uuid, "
            f"{updated['version']}::bigint, "
            f"{literal(new_binding)}, "
            f"{literal(swapped_disk)}, "
            "NULL::uuid"
            ")",
        )

    # 5. Swapping provider in place is forbidden (workbench_binding_mismatch).
    wrong_provider = {**new_binding, "provider": "sprites"}
    with pytest.raises(RuntimeError, match="workbench_binding_mismatch"):
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_update_binding("
            f"{literal(wb['id'])}::uuid, "
            f"{literal(wb['generation'])}::uuid, "
            f"{updated['version']}::bigint, "
            f"{literal(wrong_provider)}, "
            f"{literal(new_resource)}, "
            "NULL::uuid"
            ")",
        )

    # 6. While `resuming`, operation_id fence is strictly enforced.
    op_id = str(uuid4())
    pg.sql(
        f"UPDATE public.cloud_workbenches SET state = 'resuming', "
        f"operation_id = {literal(op_id)}::uuid, "
        f"operation_until = clock_timestamp() + interval '180 seconds' "
        f"WHERE id = {literal(wb['id'])};"
    )
    wrong_op = str(uuid4())
    with pytest.raises(RuntimeError, match="workbench_fenced"):
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_update_binding("
            f"{literal(wb['id'])}::uuid, "
            f"{literal(wb['generation'])}::uuid, "
            f"{updated['version']}::bigint, "
            f"{literal(new_binding)}, "
            f"{literal(new_resource)}, "
            f"{literal(wrong_op)}::uuid"
            ")",
        )
    resumed_resource = {**new_resource, "resource_id": "vm-replacement-3"}
    raw2 = _as_service_role(
        pg,
        "SELECT public.cloud_workbench_update_binding("
        f"{literal(wb['id'])}::uuid, "
        f"{literal(wb['generation'])}::uuid, "
        f"{updated['version']}::bigint, "
        f"{literal(new_binding)}, "
        f"{literal(resumed_resource)}, "
        f"{literal(op_id)}::uuid"
        ")::text",
    )
    updated2 = json.loads(raw2)
    assert updated2["version"] == updated["version"] + 1
    assert updated2["compute_epoch"] == updated["compute_epoch"]
    assert updated2["resource"]["resource_id"] == "vm-replacement-3"
    assert updated2["operation_id"] == op_id


def test_full_resume_upgrade_and_finish_open_as_service_role(pg: NativeDatabase):
    """End-to-end PG17 state-machine proof:
    paused -> request_open -> begin_open -> update_binding -> checking_files -> finish_open -> running.
    Verifies compute_epoch stays aligned with the active billing meter session across upgrade.
    """
    ids = seed_project(pg)
    wb = make_running_workbench(pg, ids["owner"], ids["project"])
    # Attach persistent disk and pause the workbench.
    seeded_resource = {
        **wb["resource"],
        "volume_id": "vol_persistent_42",
        "image_id": "registry.fly.io/app@sha256:old",
    }
    pg.sql(
        f"UPDATE public.cloud_workbenches SET state = 'paused', "
        f"operation_id = NULL, operation_phase = NULL, open_requested = false, "
        f"resource = {literal(seeded_resource)} "
        f"WHERE id = {literal(wb['id'])};"
    )
    paused = json.loads(
        pg.sql(f"SELECT to_jsonb(w) FROM public.cloud_workbenches w WHERE id = {literal(wb['id'])};")
    )
    ctx = pg.wb_rpc("context", user=ids["owner"], project=ids["project"])

    # 1. API requests open (in pool)
    requested = json.loads(
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_request_open_in_pool("
            f"{literal(paused['id'])}::uuid, "
            f"{literal(ids['owner'])}::uuid, "
            f"{literal(ids['project'])}, "
            f"{literal(paused['binding'])}, "
            f"{literal(ctx['revision'])}, "
            "'default'"
            ")::text",
        )
    )
    assert requested["open_requested"] is True

    # 2. agent-worker claims begin_open -> state='resuming', compute_epoch += 1
    begin_res = json.loads(
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_begin_open("
            f"{literal(requested['id'])}::uuid, "
            f"{literal(requested['generation'])}::uuid, "
            f"{literal(ids['owner'])}::uuid, "
            f"{literal(ids['project'])}, "
            f"{literal(requested['binding'])}, "
            f"{literal(requested['open_deadline'])}::timestamptz"
            ")::text",
        )
    )
    assert begin_res["acquired"] is True
    resuming = begin_res["workbench"]
    assert resuming["state"] == "resuming"
    assert resuming["compute_epoch"] == paused["compute_epoch"] + 1
    epoch_for_billing = resuming["compute_epoch"]

    # 3. _resume_or_upgrade replaces compute on the same volume and calls update_binding RPC
    upgraded_binding = {**resuming["binding"], "artifact": "registry.fly.io/app@sha256:sota"}
    upgraded_resource = {
        **seeded_resource,
        "resource_id": "vm-upgraded-sota",
        "image_id": "registry.fly.io/app@sha256:sota",
    }
    after_upgrade = json.loads(
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_update_binding("
            f"{literal(resuming['id'])}::uuid, "
            f"{literal(resuming['generation'])}::uuid, "
            f"{resuming['version']}::bigint, "
            f"{literal(upgraded_binding)}, "
            f"{literal(upgraded_resource)}, "
            f"{literal(resuming['operation_id'])}::uuid"
            ")::text",
        )
    )
    assert after_upgrade["version"] == resuming["version"] + 1
    assert after_upgrade["compute_epoch"] == epoch_for_billing
    assert after_upgrade["resource"]["resource_id"] == "vm-upgraded-sota"

    # 4. agent-worker marks checking_files
    checking = json.loads(
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_progress("
            f"{literal(after_upgrade['id'])}::uuid, "
            f"{literal(after_upgrade['generation'])}::uuid, "
            f"{literal(after_upgrade['operation_id'])}::uuid, "
            "'checking_files', NULL, false"
            ")::text",
        )
    )
    assert checking["operation_phase"] == "checking_files"

    # 5. API consumer completes finish_open with matching compute_epoch + updated resource + version
    finished = json.loads(
        _as_service_role(
            pg,
            "SELECT public.cloud_workbench_finish_open("
            f"{literal(checking['id'])}::uuid, "
            f"{literal(checking['generation'])}::uuid, "
            f"{checking['version']}::bigint, "
            f"{literal(checking['operation_id'])}::uuid, "
            f"{epoch_for_billing}::bigint, "
            f"{literal(checking['resource'])}, "
            f"{literal(ctx['revision'])}"
            ")::text",
        )
    )
    assert finished["state"] == "running"
    assert finished["operation_phase"] == "ready"
    assert finished["open_requested"] is False
    assert finished["compute_epoch"] == epoch_for_billing
    assert finished["binding"]["artifact"] == "registry.fly.io/app@sha256:sota"
    assert finished["resource"]["resource_id"] == "vm-upgraded-sota"
    assert finished["resource"]["volume_id"] == "vol_persistent_42"


@pytest.mark.parametrize("provider", ["sprites", "sprites_v1", "sprites_v2"])
def test_sprites_binding_round_trip_keeps_provider_key(pg, provider, monkeypatch, tmp_path):
    """The existing RPC accepts split provider keys and keeps legacy rows byte-for-byte equivalent."""
    from src.config import settings
    from src.platform.sandbox import binding_for_write, bound_provider, runtime_provider
    from src.platform.workspace.lifecycle import new_binding

    ids = seed_project(pg)
    owner, project = ids["owner"], ids["project"]
    context = pg.wb_rpc("context", user=owner, project=project)
    row = pg.wb_rpc("default", user=owner, project=project, revision=context["revision"])
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", provider)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", "registry.invalid/worker@sha256:" + "a" * 64)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_BUNDLE", str(tmp_path / "bundle"))
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_SHA256", "b" * 64)
    binding = binding_for_write(new_binding(runtime_provider(), row))
    assert binding["provider"] == provider
    claimed = pg.wb_rpc("acquire", workbench=row["id"], user=owner, project=project, binding=binding)["workbench"]
    resource = {
        "provider": provider, "target_id": binding["target_id"], "image_id": binding["artifact"],
        "resource_id": "pw-" + uuid4().hex, "workbench_id": row["id"],
        "workbench_generation": claimed["generation"], "project_id": project,
        "allocation_pending": False, "api_version": binding["api_version"],
    }
    running = pg.wb_rpc("transition", workbench=claimed["id"], generation=claimed["generation"],
                        version=claimed["version"], operation=claimed["operation_id"], state="running", resource=resource)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2")
    assert bound_provider(running["binding"], running["resource"]) == ("sprites_v1" if provider == "sprites" else provider)
    assert running["binding"] == binding
    assert running["resource"] == resource
