"""Durable computer ownership. All mutations go through fenced SQL commands."""

from src.infra.supabase.dependencies import get_supabase_client

from .errors import WorkspaceError


class WorkbenchRepository:
    def __init__(self, client=None):
        self.client = client if client is not None else get_supabase_client()

    def command(self, name, **values):
        return (
            self.client.rpc(
                "cloud_workbench_" + name, {"p_" + key: value for key, value in values.items()}
            )
            .execute()
            .data
        )

    def context(self, user, project):
        return self.command("context", user=user, project=project)

    def directory_states(self, project_ids):
        # Match cloud_workbench_context's shared default workspace predicate.
        return (
            self.client.table("cloud_workbenches")
            .select("project_id,state,generation")
            .in_("project_id", project_ids)
            .eq("is_default", True)
            .is_("owner_deleted_at", "null")
            .is_("agent_registration_id", "null")
            .execute()
            .data
        )

    def default(self, user, project, revision):
        return self.command("default", user=user, project=project, revision=revision)

    def personal_agent_get(self, user, project):
        return self.command("personal_agent_get", user=user, project=project)

    def personal_agent(self, user, project):
        return self.command("personal_agent", user=user, project=project)

    def personal_agents_for_member(self, project, user):
        return self.command("personal_agents_for_member", project=project, user=user) or []

    def personal_agents_for_org_member(self, org, user):
        return self.command("personal_agents_for_org_member", org=org, user=user) or []

    def get(self, identity):
        rows = (
            self.client.table("cloud_workbenches")
            .select("*")
            .eq("id", identity)
            .limit(1)
            .execute()
            .data
        )
        return rows[0] if rows else None

    def platforms(self, projects):
        """The chosen operating system of each project's computer, where it is not Linux."""
        rows = (
            self.client.table("cloud_workbenches")
            .select("project_id,platform:sandbox_settings->>platform")
            .in_("project_id", projects)
            .eq("is_default", True)
            .eq("sandbox_settings->>platform", "windows")
            .execute()
            .data
        )
        return {row["project_id"]: row["platform"] for row in rows}

    def linked_host_devices(self, owner, device_ids):
        """Provider-owned IDs only, scoped to the caller's existing inventory."""
        if not device_ids:
            return set()
        rows = (
            self.client.table("cloud_workbenches")
            .select("host_device_id")
            .eq("user_id", str(owner))
            .in_("host_device_id", list(device_ids))
            .execute()
            .data
        )
        return {str(row["host_device_id"]) for row in rows if row.get("host_device_id")}

    def get_by_host_device(self, owner, host_device_id):
        rows = (
            self.client.table("cloud_workbenches")
            .select("*")
            .eq("user_id", str(owner))
            .eq("host_device_id", str(host_device_id))
            .limit(1)
            .execute()
            .data
        )
        return rows[0] if rows else None

    def acquire(self, row, binding):
        return self.command(
            "acquire",
            workbench=row["id"],
            user=row["user_id"],
            project=row["project_id"],
            binding=binding,
        )

    def begin_open(self, row):
        return self.command(
            "begin_open",
            workbench=row["id"],
            generation=row["generation"],
            user=row["user_id"],
            project=row["project_id"],
            binding=row["binding"],
            deadline=row["open_deadline"],
        )

    def transition(self, row, state, resource=None):
        return self.command(
            "transition",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
            operation=row["operation_id"],
            state=state,
            resource=resource,
        )

    def activity(self, row, revision, *, write=False, user=None):
        try:
            return self.command(
                "activity",
                workbench=row["id"],
                generation=row["generation"],
                user=user or row["user_id"],
                project=row["project_id"],
                revision=revision,
                write=write,
            )
        except Exception as exc:
            # A pause can win after the API cached a running admission snapshot.
            # Preserve the same public conflict as a fresh paused-state read;
            # never turn a normal lifecycle race into 500 or attempt a wake.
            if (
                getattr(exc, "code", None) == "55000"
                and getattr(exc, "message", None) == "workbench_not_running"
            ):
                raise WorkspaceError(409, {"code": "workbench_not_running"}) from None
            raise

    def set_sandbox_settings(self, row, value, revision, *, user=None):
        """Owner's sandbox choices; the shape is enforced by the table constraint."""
        return self.command(
            "set_sandbox_settings",
            workbench=row["id"],
            user=user or row["user_id"],
            project=row["project_id"],
            settings=value,
            revision=revision,
        )

    def project_collab_mode(self, project) -> str | None:
        """Return optional per-project collaboration mode override, if set."""
        rows = (
            self.client.table("projects")
            .select("agent_collab_mode")
            .eq("id", project)
            .limit(1)
            .execute()
            .data
        )
        return (rows[0] or {}).get("agent_collab_mode") if rows else None

    def set_project_collab_mode(self, project, mode: str) -> str:
        """Persist the project-wide external Agent collaboration mode."""
        rows = (
            self.client.table("projects")
            .update({"agent_collab_mode": mode})
            .eq("id", project)
            .execute()
            .data
        )
        if not rows:
            raise WorkspaceError(404, {"code": "project_not_found"})
        return rows[0].get("agent_collab_mode") or mode

    def request_open(self, row, binding, revision, pool, *, user=None):
        """Record open intent, executed by workers of ``pool``."""
        return self.command(
            "request_open_in_pool",
            workbench=row["id"],
            user=user or row["user_id"],
            project=row["project_id"],
            binding=binding,
            revision=revision,
            pool=pool,
        )

    def pending(self, provider, pool):
        return self.command("pending_in_pool", provider=provider, pool=pool)

    def progress(self, row, phase, error=None, retryable=False):
        return self.command(
            "progress",
            workbench=row["id"],
            generation=row["generation"],
            operation=row["operation_id"],
            phase=phase,
            error=error,
            retryable=retryable,
        )

    def ready(self, row, resource):
        return self.command(
            "ready",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
            operation=row["operation_id"],
            resource=resource,
        )

    def finish_open(self, row, revision):
        return self.command(
            "finish_open",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
            operation=row["operation_id"],
            epoch=row["compute_epoch"],
            resource=row["resource"],
            revision=revision,
        )

    def verify_opening_contract(self):
        """Probe the exact RPC signature with a guaranteed rejected, absent identity."""
        try:
            self.command(
                "finish_open",
                workbench=None,
                generation=None,
                version=None,
                operation=None,
                epoch=None,
                resource=None,
                revision=None,
            )
        except Exception as exc:
            if (
                getattr(exc, "code", None) == "P0001"
                and getattr(exc, "message", None) == "agent_context_changed"
            ):
                pass
            else:
                raise
        else:
            raise RuntimeError("Workspace opening contract did not reject an absent identity")
        try:
            self.command(
                "begin_open",
                workbench=None,
                generation=None,
                user=None,
                project=None,
                binding=None,
                deadline=None,
            )
        except Exception as exc:
            if (
                getattr(exc, "code", None) == "22023"
                and getattr(exc, "message", None) == "workbench_open_claim_invalid"
            ):
                return
            raise
        raise RuntimeError("Workspace opening contract did not reject an absent identity")

    def has_active_runs(self, row):
        rows = (
            self.client.table("agent_runs")
            .select("id")
            .eq("workbench_id", row["id"])
            .in_("state", ["queued", "running", "waiting_approval", "publishing"])
            .limit(1)
            .execute()
            .data
        )
        return bool(rows)

    def has_active_occupants(self, row):
        """True when active Agent runs, tasks, or external connections occupy this machine."""
        if self.has_active_runs(row):
            return True
        try:
            tasks = (
                self.client.table("cloud_workbench_tasks")
                .select("execution_id")
                .eq("workbench_id", row["id"])
                .eq("generation", row["generation"])
                .eq("state", "active")
                .limit(1)
                .execute()
                .data
            )
            if tasks:
                return True
            connections = (
                self.client.table("cloud_workbench_connections")
                .select("id")
                .eq("workbench_id", row["id"])
                .eq("generation", row["generation"])
                .neq("state", "released")
                .limit(1)
                .execute()
                .data
            )
            return bool(connections)
        except Exception:
            return False

    def update_binding_and_resource(self, row, binding, resource):
        """Persist an in-place compute/profile upgrade through the fenced SQL RPC."""
        try:
            updated = self.command(
                "update_binding",
                workbench=row["id"],
                generation=row["generation"],
                version=row["version"],
                binding=binding,
                resource=resource,
                operation=row.get("operation_id"),
            )
        except Exception as exc:
            message = str(exc)
            if any(
                code in message
                for code in (
                    "workbench_version_conflict",
                    "workbench_transition_invalid",
                    "workbench_fenced",
                )
            ):
                raise WorkspaceError(
                    409,
                    {"code": "workbench_transition_in_progress", "retryable": True},
                ) from exc
            raise
        if not updated:
            raise WorkspaceError(409, {"code": "workbench_transition_in_progress", "retryable": True})
        return updated

    def expire_open(self, row):
        return self.command("expire_open", workbench=row["id"], deadline=row["open_deadline"])

    def due(self, provider, pool):
        """Claim workbenches of ``pool`` on ``provider`` whose maintenance is due."""
        return self.command("maintenance_in_pool", provider=provider, pool=pool)

    def idle(self, row):
        return self.command(
            "idle_claim",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
            action="pause",
        )

    def retire(self, row):
        return self.command(
            "idle_claim",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
            action="retire",
        )

    def save_outcome(self, row, status, *, error=None, oid=None):
        return self.command(
            "save_outcome",
            workbench=row["id"],
            generation=row["generation"],
            status=status,
            error=error,
            oid=oid,
        )

    def record_sync(self, row, oid):
        """The Project branch commit this Workspace took in."""
        return self.command(
            "record_sync",
            workbench=row["id"],
            generation=row["generation"],
            oid=oid,
        )

    def backup_claim(self, row, interval_seconds, *, lease_seconds=180):
        return self.command(
            "backup_claim",
            workbench=row["id"],
            generation=row["generation"],
            interval_seconds=interval_seconds,
            lease_seconds=lease_seconds,
        )

    def reclaim_claim(self, row):
        """Claim a deleted owner's workspace for destruction once unoccupied."""
        return self.command(
            "reclaim_claim",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
        )

    def disk_lost(self, row):
        """Retire a generation whose compute and disk the provider confirmed gone."""
        return self.command(
            "disk_lost",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
            operation=row["operation_id"],
        )

    def lifecycle_claim(self, row, *, suspend=False):
        return self.command(
            "suspend" if suspend else "reconcile_claim",
            workbench=row["id"],
            generation=row["generation"],
            version=row["version"],
        )

    def audit(self, user, project, generation, operation, identity, status):
        # Intent precedes native mutation. An intent without completion means
        # unknown outcome; neither an exception nor a dropped HTTP reply is undo.
        self.client.table("audit_logs").insert(
            {
                "action": "workbench." + operation["action"],
                "path": operation["path"],
                "project_id": project,
                "operator_type": "user",
                "operator_id": user,
                "status": status,
                "source_channel": "workbench",
                "metadata": {
                    "operation_id": identity,
                    "generation": generation,
                    "destination": operation.get("destination"),
                    "expected_revision": operation.get("expected_revision"),
                },
            }
        ).execute()
