"""Owned Docker adapter. The release engine is identical to hosted execution."""

from __future__ import annotations

import subprocess
import time
from datetime import UTC, datetime
from pathlib import Path

from .backup import create_backup


class Docker:
    def __init__(
        self,
        root: Path,
        compose: list[str],
        *,
        project: str,
        directory: Path,
        accept,
        decisions=None,
    ):
        if (
            not project.startswith("puppyone-install-")
            or "--project-name" not in compose
            or compose[compose.index("--project-name") + 1] != project
        ):
            raise ValueError("Release rehearsal requires its owned Compose project")
        self.root, self.compose, self.project = root, compose, project
        self.directory, self.acceptance, self.decisions = directory, accept, decisions
        self.ingress = ["web", "api"]
        self.dependencies = ["device-gateway", "mcp"]
        # Owned Compose uses the default ARQ queues in Redis database zero.
        self.consumers = {
            "upload-worker": "etl",
            "import-worker": "imports",
            "synchronize-worker": "synchronize",
        }
        self.applications = [*self.ingress, *self.dependencies, *self.consumers]

    def command(self, *args, timeout=1800):
        result = subprocess.run(
            [*self.compose, *args], cwd=self.root, capture_output=True, text=True, timeout=timeout
        )
        if result.returncode:
            diagnostic = self.directory / "docker-operation.log"
            diagnostic.touch(mode=0o600, exist_ok=True)
            diagnostic.write_text(result.stdout + result.stderr)
            raise RuntimeError("Owned Compose release operation failed: " + args[0])
        return result.stdout

    def preflight(self, source):
        services = self.command("config", "--services").splitlines()
        if not {"db", "minio", "redis", *self.applications} <= set(services):
            raise ValueError("Incomplete rehearsal service inventory")

    def prepare_build(self, source):
        self.command("build")

    def prepare_recovery(self):
        # The owned rehearsal backs up to its private directory; its object
        # store is a disposable fixture volume, not hosted recovery storage.
        return None

    def quiesce(self):
        self.command("stop", "--timeout", "120", *self.ingress, *self.dependencies)
        # The rehearsal can upgrade a stack that predates the workers. Stop
        # ingress first and fail closed if any owned queue still has jobs.
        deadline = time.monotonic() + 120
        while not self.queues_empty():
            if time.monotonic() >= deadline:
                raise TimeoutError("Rehearsal queues did not drain")
            time.sleep(2)
        self.command("stop", "--timeout", "120", *self.consumers)
        running = self.command("ps", "--status", "running", "--services").splitlines()
        if set(self.applications) & set(running):
            raise RuntimeError("A rehearsal writer is still running")
        if not self.queues_empty():
            raise RuntimeError("Rehearsal work arrived during shutdown")
        return {
            "environment": self.project,
            "producer_stop_verified": True,
            "queue_drain_verified": True,
            "old_consumers_exited": True,
            "writers_stopped_at": datetime.now(UTC).isoformat(),
            "records": [
                {
                    "compose_project": self.project,
                    "stopped": self.applications,
                    "queue_consumers": list(self.consumers),
                }
            ],
        }

    def queues_empty(self):
        for name in self.consumers.values():
            count = self.command("exec", "-T", "redis", "redis-cli", "--raw", "ZCARD", name)
            if count.strip() != "0":
                return False
        return True

    def backup(self, db):
        return create_backup(db, self.directory / "backups")

    def entrypoint_decisions(self, inventory):
        if not inventory:
            return {"format_version": 1, "rows": []}
        if self.decisions is None:
            raise ValueError("Rehearsal fixture needs explicit source classifications")
        return self.decisions(inventory)

    def deploy(self, source):
        # --no-deps prevents a second migration/storage bootstrap. Start the
        # new API dependencies explicitly even when the old stack lacked them.
        up = ("up", "--detach", "--no-deps", "--wait", "--wait-timeout", "420")
        self.command(*up, *self.dependencies)
        self.command(*up, *self.consumers, "api")
        self.command(*up, "web")

    def accept(self):
        return self.acceptance()
