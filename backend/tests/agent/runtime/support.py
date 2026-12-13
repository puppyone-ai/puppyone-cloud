"""Shared integration test helpers for alive version-engine, storage, and workbench tests.

Relocated out of retired Cloud Pi tests (`test_supervisor.py`, `test_data_access.py`,
`test_workbench_attachment.py`) so live storage, publication, lease, organization,
and read-budget integration tests retain full coverage without referencing retired
Cloud Pi runtime modules.
"""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

import pytest

from src.infra.supabase.instrumentation import DatabaseTrace, database_trace
from src.platform.access.adapters.git.workspace_transport import RunGitTransport
from src.platform.authorization.factory import build_authorization_service


def measured(name: str, call):
    """Run ``call`` under a DatabaseTrace and return ``(result, report)``."""
    trace = DatabaseTrace(name)
    with database_trace(trace):
        value = call()
    return value, trace.report()


def shared_submit(postgres, args, workbench, **changes):
    """Invoke the durable ``agent_run_submit_context`` SQL RPC bound to ``workbench``."""
    return postgres.rpc(
        "submit_context",
        **{
            **args,
            "request": str(uuid4()),
            "policy": {**args["policy"], "workbench_id": workbench["id"]},
            **changes,
        },
    )


async def native_write(case, name: str, content: bytes):
    """Write ``name`` directly through the native version-engine command path."""
    from src.version_engine.write_engine.tree_patch import splice_batch

    grant = case.admission.authorization.resolve_project_grant(case.project, case.user)
    with case.ops.open_read(case.project, grant) as reader:
        base = reader.get_read_revision(case.project)
    return await case.ops.apply_native_command(
        case.project,
        grant,
        channel="papi",
        request_key=str(uuid4()),
        base=base,
        input_sha256="b" * 64,
        splice=lambda store, tree: splice_batch(store, tree, [("put", name, content)]),
        message="Human knowledge edit",
    )


@pytest.fixture
async def prepared(services, postgres, submitted, request):
    """Provision a native version-engine project with billing, file policy, and Git transport."""
    client, _storage, container = services
    args, first = submitted
    postgres.sql(f"UPDATE agent_runs SET state='failed' WHERE id='{first['id']}'")
    project, user, agent = args["project"], args["user"], args["agent"]

    from src.file_operations.dependencies import product_operations
    from tests.repository_hosting.integration.test_repository_file_policy import (
        enroll_file_policy,
    )
    from tests.repository_hosting.integration.test_repository_logical_billing import (
        enroll_billing,
    )

    ops = product_operations(container).for_user(project, user)
    profile = getattr(request, "param", "native")
    org = postgres.row(f"SELECT org_id FROM projects WHERE id='{project}'")["org_id"]
    object_format = "sha256" if profile == "native_sha256" else "sha1"
    postgres.sql(f"""
        INSERT INTO version_repositories(project_id,authority,object_format) VALUES('{project}','native','{object_format}');
        INSERT INTO version_repository_refs(project_id,name,object_format,symbolic_target)
            VALUES('{project}',decode('48454144','hex'),'{object_format}',decode('726566732f68656164732f6d61696e','hex'));
        INSERT INTO version_organization_capacity(org_id,initialized) VALUES('{org}',true);
        INSERT INTO version_repository_capacity(project_id,org_id,initialized) VALUES('{project}','{org}',true);
    """)
    enrolled = enroll_billing(SimpleNamespace(pg=postgres, project=project, org=org))
    enroll_file_policy(enrolled, maximum=65536)
    postgres.sql(
        f"UPDATE organization_entitlements SET entitlements=jsonb_set(entitlements,'{{limits,storage.max_bytes}}','1048576'::jsonb) WHERE org_id='{org}'"
    )
    postgres.sql(
        f"INSERT INTO access_surfaces(project_id,org_id,kind,name,created_by) SELECT id,org_id,'git_remote','Git','{user}' FROM projects WHERE id='{project}'"
    )
    config = {
        "name": "Agent fixture",
        "llm_model": "fixture",
        "bash_view": {"path_prefix": "", "excludes": [], "max_mode": "rw"},
    }
    client.table("access_surfaces").update({"config": config}).eq("id", agent).execute()
    authorization = build_authorization_service(client)
    value = SimpleNamespace(
        admission=SimpleNamespace(authorization=authorization),
        publication=SimpleNamespace(transport=RunGitTransport(container.repo_manager)),
        ops=ops,
        user=user,
        project=project,
        agent=agent,
        postgres=postgres,
    )
    yield value
