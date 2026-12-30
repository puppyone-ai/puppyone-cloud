"""Upgrade real project rows, then exercise both legacy and combined workbenches."""

import importlib.util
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
