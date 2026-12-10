"""Real PostgreSQL 17 with the whole migration chain, and a few project fixtures."""

import json
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[5]
PSQL = str(
    Path(shutil.which("postgres") or "/opt/homebrew/opt/postgresql@17/bin/postgres").with_name(
        "psql"
    )
)


def literal(value):
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, (dict, list)):
        return "'" + json.dumps(value).replace("'", "''") + "'::jsonb"
    return "'" + str(value).replace("'", "''") + "'"


class CommandError(RuntimeError):
    pass


class Database:
    def __init__(self, url):
        self.url = url

    def sql(self, value):
        result = subprocess.run(
            [PSQL, self.url, "-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
            input=value,
            capture_output=True,
            text=True,
            timeout=60,
        )
        if result.returncode:
            raise CommandError(result.stderr)
        return result.stdout.strip()

    def json(self, query):
        value = self.sql(query)
        return json.loads(value) if value else None

    def human(self, action, user, **payload):
        return self.json(
            f"SELECT public.chat_app_command({literal(action)},{literal(user)},{literal(payload)});"
        )

    def gateway(self, action, worker="gateway-a", **payload):
        return self.json(
            "SELECT public.chat_app_gateway_command("
            f"{literal(action)},{literal(worker)},{literal(payload)});"
        )


def project(db, role="admin"):
    """A ready project with one manager; returns (project_id, manager_id, org_id)."""
    user, org, project_id = str(uuid4()), str(uuid4()), str(uuid4())
    db.sql(f"""
      BEGIN;
      INSERT INTO auth.users(id) VALUES ('{user}');
      INSERT INTO public.profiles(user_id,email,display_name) VALUES ('{user}','{user}@example.test','Alex')
        ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name;
      INSERT INTO public.organizations(id,name,slug,created_by) VALUES ('{org}','Chat','chat-{org}','{user}');
      INSERT INTO public.org_members(org_id,user_id,role) VALUES ('{org}','{user}','owner');
      INSERT INTO public.projects(id,name,org_id,created_by,lifecycle_status)
        VALUES ('{project_id}','My project','{org}','{user}','ready');
      INSERT INTO public.project_members(project_id,org_id,user_id,role)
        VALUES ('{project_id}','{org}','{user}','{role}');
      COMMIT;
    """)
    return project_id, user, org


def member(db, project_id, org, role):
    user = str(uuid4())
    db.sql(f"""
      BEGIN;
      INSERT INTO auth.users(id) VALUES ('{user}');
      INSERT INTO public.profiles(user_id,email,display_name) VALUES ('{user}','{user}@example.test','Mia')
        ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name;
      INSERT INTO public.org_members(org_id,user_id,role) VALUES ('{org}','{user}','member');
      INSERT INTO public.project_members(project_id,org_id,user_id,role)
        VALUES ('{project_id}','{org}','{user}','{role}');
      COMMIT;
    """)
    return user


def code(n):
    return f"{n:064x}"


class FakeHostAgentRunner:
    """Fake HostAgentRunner backed by real PostgreSQL tables for native chat-app tests."""

    def __init__(self, db, client, authorization):
        self.db = db
        self.client = client
        self.authorization = authorization

    def _default_agent_id(self, project_id: str) -> str:
        rows = (
            self.client.from_("access_surfaces")
            .select("id")
            .eq("project_id", project_id)
            .eq("kind", "agent")
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            from fastapi import HTTPException

            raise HTTPException(404, {"code": "agent_not_found"})
        return rows[0]["id"]

    def submit(self, user_id, request, *, interactive: bool = True):
        import hashlib
        from fastapi import HTTPException
        from src.shared_types.grants import ProjectAction

        if not self.authorization.allows(request.project_id, user_id, ProjectAction.AGENT_RUN):
            raise HTTPException(403, {"code": "permission_denied"})
        agent_id = request.agent_id or self._default_agent_id(request.project_id)
        digest = hashlib.sha256(
            f"{request.project_id}:{agent_id}:{request.session_id}:{request.prompt}".encode()
        ).hexdigest()
        revision = self.db.json(
            f"SELECT public.authorization_revision_token({literal(request.project_id)})"
        )
        surface_updated_at = self.db.sql(
            f"SELECT updated_at FROM public.access_surfaces WHERE id={literal(agent_id)}"
        )
        policy = {
            "model": "fixture-model",
            "revision": revision,
            "surface_updated_at": surface_updated_at,
        }
        if getattr(request, "session_visibility", None):
            policy["session_visibility"] = request.session_visibility
        if request.attachments:
            policy["attachments"] = [
                {
                    "kind": att.kind,
                    "name": att.name,
                    "mime_type": att.mime_type,
                    "data_base64": att.data_base64,
                }
                for att in request.attachments
            ]
        run = self.db.json(
            "SELECT to_jsonb(public.agent_run_submit_context("
            f"p_user=>{literal(user_id)},"
            f"p_project=>{literal(request.project_id)},"
            f"p_agent=>{literal(agent_id)},"
            f"p_session=>{literal(request.session_id)},"
            f"p_request=>{literal(str(request.request_id))},"
            f"p_digest=>{literal(digest)},"
            f"p_prompt=>{literal(request.prompt)},"
            f"p_policy=>{literal(policy)},"
            "p_timeout=>600));"
        )
        return self._format_run(run, [])

    async def submit_async(self, user_id, request, *, interactive: bool = True):
        return self.submit(user_id, request, interactive=interactive)

    def snapshot(self, user_id, run_id):
        from fastapi import HTTPException
        from src.shared_types.grants import ProjectAction

        row = self.db.json(
            f"SELECT to_jsonb(r) FROM public.agent_runs r WHERE id={literal(str(run_id))}"
        )
        if not row:
            raise HTTPException(404, {"code": "host_run_not_found"})
        if not self.authorization.allows(row["project_id"], user_id, ProjectAction.AGENT_READ):
            raise HTTPException(403, {"code": "permission_denied"})
        tools = (
            self.db.json(
                "SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY updated_at, call_id), '[]') "
                f"FROM public.agent_run_tools t WHERE run_id={literal(str(run_id))}"
            )
            or []
        )
        return self._format_run(row, tools)

    async def snapshot_async(self, user_id, run_id):
        return self.snapshot(user_id, run_id)

    def command(self, user_id, run_id, command: str, **values):
        from fastapi import HTTPException
        from src.shared_types.grants import ProjectAction

        row = self.db.json(
            f"SELECT to_jsonb(r) FROM public.agent_runs r WHERE id={literal(str(run_id))}"
        )
        if not row:
            raise HTTPException(404, {"code": "host_run_not_found"})
        if not self.authorization.allows(row["project_id"], user_id, ProjectAction.AGENT_RUN):
            raise HTTPException(403, {"code": "permission_denied"})
        if row["user_id"] != user_id:
            raise HTTPException(403, {"code": "permission_denied"})
        if command == "stop":
            if row["state"] in ("succeeded", "failed", "stopped"):
                raise HTTPException(409, {"code": "run_already_finished"})
            self.db.sql(
                f"UPDATE public.agent_runs SET stop_requested=true, state='stopped', updated_at=now() "
                f"WHERE id={literal(str(run_id))}"
            )
        elif command == "approve":
            call_id = str(values["call"])
            allow = bool(values["allow"])
            tool = self.db.json(
                "SELECT to_jsonb(t) FROM public.agent_run_tools t "
                f"WHERE run_id={literal(str(run_id))} AND call_id={literal(call_id)}"
            )
            if not tool:
                raise HTTPException(404, {"code": "approval_not_found"})
            if tool["state"] != "waiting":
                raise HTTPException(409, {"code": "approval_already_resolved"})
            new_state = "approved" if allow else "denied"
            self.db.sql(
                f"UPDATE public.agent_run_tools SET state={literal(new_state)}, updated_at=now() "
                f"WHERE run_id={literal(str(run_id))} AND call_id={literal(call_id)}"
            )
            self.db.sql(
                f"UPDATE public.agent_runs SET state='running', updated_at=now() "
                f"WHERE id={literal(str(run_id))} AND state='waiting_approval'"
            )
        else:
            raise HTTPException(400, {"code": "unsupported_host_command"})
        return self.snapshot(user_id, run_id)

    async def command_async(self, user_id, run_id, command: str, **values):
        return self.command(user_id, run_id, command, **values)

    def session_runs(self, user_id, session_id):
        from fastapi import HTTPException
        from src.shared_types.grants import ProjectAction

        rows = (
            self.db.json(
                "SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY created_at DESC), '[]') "
                f"FROM public.agent_runs r WHERE session_id={literal(str(session_id))}"
            )
            or []
        )
        if not rows:
            raise HTTPException(404, {"code": "session_not_found"})
        if not self.authorization.allows(rows[0]["project_id"], user_id, ProjectAction.AGENT_READ):
            raise HTTPException(403, {"code": "permission_denied"})
        return [self._format_run(row, []) for row in rows]

    def _sender_name(self, user_id: str | None) -> str | None:
        if not user_id:
            return None
        name = self.db.sql(
            f"SELECT display_name FROM public.profiles WHERE user_id={literal(str(user_id))}"
        )
        return name or None

    def _format_run(self, run: dict, tools: list[dict]) -> dict:
        return {
            "id": run["id"],
            "project_id": run["project_id"],
            "agent_id": run["agent_id"],
            "session_id": run["session_id"],
            "request_id": run["request_id"],
            "state": run["state"],
            "sequence": run.get("sequence") or 0,
            "prompt": run.get("prompt") or "",
            "sender_name": self._sender_name(run.get("user_id")),
            "snapshot": run.get("snapshot") or {},
            "tools": tools,
            "created_at": run.get("created_at"),
            "updated_at": run.get("updated_at"),
            "stop_requested": bool(run.get("stop_requested")),
        }
