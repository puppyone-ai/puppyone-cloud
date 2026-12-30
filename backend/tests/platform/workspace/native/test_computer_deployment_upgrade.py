"""Upgrade real project rows, then exercise both legacy and combined workbenches."""

import importlib.util
import json
from uuid import uuid4

import pytest

from .conftest import ROOT, NativeDatabase, make_running_workbench, seed_project

pytestmark = pytest.mark.native
PREVIOUS = "20261230010000_expand_host_attachments.sql"


def test_populated_computer_upgrade_and_private_shell():
    spec = importlib.util.spec_from_file_location(
        "deployment_postgres", ROOT / "scripts/testing/native_postgres.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with module.native_postgres(through=PREVIOUS) as cluster:
        pg = NativeDatabase(cluster["url"])
        old = seed_project(pg, extra_members=[("editor", "editor")])
        existing = make_running_workbench(pg, old["owner"], old["project"])
        current = seed_project(pg, extra_members=[("editor", "editor")])
        owner = {"user": current["owner"], "project": current["project"]}
        ctx = pg.wb_rpc("context", **owner)
        fresh = pg.wb_rpc("default", **owner, revision=ctx["revision"])

        for path in sorted((ROOT / "supabase/migrations").glob("*.sql")):
            if path.name > PREVIOUS:
                pg.sql(module.product_migration_sql(path))

        def connect(env, machine, person):
            user = {"user": env[person], "project": env["project"]}
            revision = pg.wb_rpc("context", **user)["revision"]
            return pg.wb_rpc(
                "connection_acquire",
                id=str(uuid4()),
                workbench=machine["id"],
                generation=machine["generation"],
                revision=revision,
                **user,
            )

        assert connect(old, existing, "editor")["user_id"] == old["editor"]
        pin = "UPDATE public.cloud_workbenches SET sandbox_deployment='sprites_v2_single' WHERE id="
        with pytest.raises(RuntimeError, match="workbench_deployment_locked"):
            pg.sql(f"{pin}'{existing['id']}'")
        pg.sql(f"{pin}'{fresh['id']}'")
        with pytest.raises(RuntimeError, match="workbench_deployment_incompatible_child"):
            pg.wb_rpc("personal_agent", **owner)

        binding = {
            "deployment": "sprites_v2_single",
            "deployment_version": 1,
            "provider": "sprites_v2",
            "artifact": "single-pinned",
            "api_version": "v2",
            "topology": "single_host",
            "workspace_link": "none",
        }
        claimed = pg.wb_rpc("acquire", workbench=fresh["id"], binding=binding, **owner)["workbench"]
        running = pg.wb_rpc(
            "transition",
            workbench=fresh["id"],
            generation=claimed["generation"],
            version=claimed["version"],
            operation=claimed["operation_id"],
            state="running",
            resource={
                "provider": "sprites_v2",
                "resource_id": "fixture-single",
                "workbench_id": fresh["id"],
                "workbench_generation": claimed["generation"],
                "allocation_pending": False,
                "project_id": current["project"],
            },
        )
        editor = {"user": current["editor"], "project": current["project"]}
        revision = pg.wb_rpc("context", **editor)["revision"]
        assert pg.wb_rpc(
            "activity",
            workbench=running["id"],
            generation=running["generation"],
            revision=revision,
            write=True,
            **editor,
        )["unpublished_changes"]
        with pytest.raises(RuntimeError, match="workspace_connection_denied"):
            connect(current, running, "editor")
        with pytest.raises(RuntimeError, match="workspace_connection_denied"):
            pg.sql(
                "INSERT INTO public.workspace_ssh_grants"
                "(id,workbench_id,generation,user_id,project_id,public_key,expires_at) "
                f"VALUES (gen_random_uuid(),'{running['id']}','{running['generation']}',"
                f"'{editor['user']}','{editor['project']}',repeat('a',80),now()+interval '5 min')"
            )
        assert connect(current, running, "owner")["user_id"] == current["owner"]
        report = json.loads(pg.sql((ROOT / "scripts/check_computer_rollout.sql").read_text()))
        assert report["total"] == 2
        assert report["unversioned_rows_to_review"] == report["single_hosts"] == 1
        assert report["inconsistent_bindings"] == report["unexpected_children"] == 0
        assert report["new_unbound_defaults"] == 0
        assert report["unregistered_single_hosts"] == 1
        assert report["active_connections"] == 2
        assert all(type(value) is int for value in report.values())


def test_guest_cannot_become_a_workbench_and_project_share_is_summary_only(pg):
    env = seed_project(pg, extra_members=[("reader", "editor")])
    owner, project = env["owner"], env["project"]
    cloud = make_running_workbench(pg, owner, project)
    guest_key = "decode(repeat('ab',32),'hex')"
    guest_code, cloud_code = uuid4().hex * 2, uuid4().hex * 2
    guest = pg.row(
        f"SELECT public.host_guest_issue('{owner}','{uuid4()}','{guest_code}') AS deadline"
    )
    assert guest["deadline"]
    enrolled = pg.row(
        f"SELECT public.host_guest_enroll('{guest_code}',{guest_key},'Lima','{uuid4()}','workspace') AS item"
    )["item"]
    assert enrolled["owner_user_id"] == owner
    pg.sql(f"SELECT public.host_enrollment_issue('{owner}','{cloud['id']}','{cloud_code}',600)")

    def bind(key):
        return pg.row(
            f"SELECT public.host_device_enroll('{cloud_code}',{key},'Cloud','{uuid4()}','workspace') AS item"
        )["item"]["device_id"]

    with pytest.raises(RuntimeError, match="host_enrollment_denied"):
        bind(guest_key)
    assert (
        pg.row(f"SELECT count(*) AS n FROM host_folders WHERE device_id='{enrolled['device_id']}'")[
            "n"
        ]
        == 1
    )
    device = bind("decode(repeat('cd',32),'hex')")
    assert device != enrolled["device_id"]
    pg.sql(
        "INSERT INTO public.host_chat_record_sessions(device_id,id,owner_user_id,workspace_root,"
        "provider_id,provider_session_id,title,title_source,last_state,last_sequence,created_at,updated_at)"
        f"VALUES ('{device}','s','{owner}','/workspace','codex','private-id','private',"
        "'user','idle',3,'a','b')"
    )
    share = pg.call_rpc(
        "host_chat_handoff",
        actor=owner,
        project=project,
        action="publish",
        device=device,
        session="s",
        sequence=3,
        summary="reviewed text",
    )
    assert set(share) == {"id", "summary", "created_at", "through_sequence"}

    def read():
        return pg.call_rpc(
            "host_chat_handoff", actor=env["reader"], project=project, action="read", id=share["id"]
        )

    assert read() == share
    pg.call_rpc("host_chat_handoff", actor=owner, project=project, action="revoke", id=share["id"])
    assert read() is None
