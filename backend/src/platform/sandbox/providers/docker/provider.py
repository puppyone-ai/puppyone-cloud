"""docker sandbox lifecycle and full-duplex process transport."""

import asyncio
import json
from collections.abc import Mapping
from contextlib import suppress
from typing import Any

from src.config import settings
from src.platform.sandbox.errors import WorkerDisconnected, WorkerLost, WorkspaceDiskLost
from src.platform.sandbox.port import (
    STREAM_COMMANDS,
    RuntimeCapabilities,
    RuntimeConnection,
    RuntimeStream,
    RuntimeTransition,
    close_process,
    read_process,
    resource_identity,
)
from src.shared_types.compute_target import TARGETS


class DockerRuntimeProvider:
    name = "docker"
    cold_stop = False

    def create_options(self, host):
        return []

    capabilities = RuntimeCapabilities(
        recovery_backend="docker-volume",
        file_retention="volume",
        streams=frozenset(STREAM_COMMANDS),
        platforms=frozenset({"linux"}),
        topology=TARGETS[name].topology,
        host_export_transport=TARGETS[name].export,
        billing_unit="second",
        pause_keeps_memory=False,
        auto_sleep=False,
        keep_awake="none",
        custom_images=True,
        provisioning_hooks=False,
        in_place_upgrade=True,
    )

    @classmethod
    def capabilities_for(
        cls,
        *,
        binding: Mapping[str, Any] | None = None,
        resource: Mapping[str, Any] | None = None,
    ) -> RuntimeCapabilities:
        _ = binding, resource
        return cls.capabilities

    async def _docker(self, *args):
        proc = await asyncio.create_subprocess_exec(
            "docker", *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
        stdout, stderr = await proc.communicate()
        if proc.returncode:
            raise RuntimeError(
                "Sandbox provider command failed: " + stderr.decode(errors="replace")[:300]
            )
        return stdout.decode().strip()

    def validate(self, artifact, resource=None):
        if not artifact:
            raise ValueError("A Docker worker image is required")

    async def _require_rootless(self):
        security = json.loads(await self._docker("info", "--format", "{{json .SecurityOptions}}"))
        if not any(option.split(",")[0] == "name=rootless" for option in security):
            raise RuntimeError("The dedicated rootless Docker engine is required")

    async def preflight(self, artifact):
        if settings.DOCKER_ROOTLESS_WORKBENCH:
            await self._require_rootless()
        self.validate(artifact)
        await self._docker("image", "inspect", artifact)

    async def allocate(self, host):
        inspected = json.loads(await self._docker("image", "inspect", host.image))[0]
        if host.restore_point and host.restore_point.get("artifact") != inspected["Id"]:
            raise ValueError("Recovery worker artifact mismatch")
        host.resource["image_id"] = inspected["Id"]
        control_caps = []
        if host.resource.get("workbench_id"):
            if settings.DOCKER_ROOTLESS_WORKBENCH:
                # HEAD must be a read-only bind mount where chattr is unavailable.
                # Only the trusted controller in the nested user namespace can
                # mount it. Tasks run as uid 1000 without these capabilities.
                await self._require_rootless()
                control_caps = ["--cap-add=SYS_ADMIN"]
            generation = host.resource["workbench_generation"]
            mounts = [
                "--mount",
                "type=volume,source=puppyone-workbench-files-" + generation + ",target=/workspace",
                "--mount",
                "type=volume,source=puppyone-workbench-control-"
                + generation
                + ",target=/run/puppyone-workbench",
            ]
        else:
            mounts = [
                "--tmpfs=/workspace:rw,nosuid,nodev,size=256m,uid=1000,gid=1000",
                "--mount",
                "type=volume,source=" + host.resource["recovery_volume"] + ",target=/recovery",
            ]
        features = getattr(host, "sandbox_features", ()) if host.resource.get("workbench_id") else ()
        # A desktop or Personal BYO Agent VM keeps /home/node on a persistent
        # volume so user CLI installs,
        # OAuth tokens, and browser state survive in-place image upgrades.
        persist_home = "desktop" in features or getattr(host, "workbench_kind", None) == "personal_agent"
        if persist_home:
            guest = host.machine_guest
            shape = [
                "--pids-limit=1024",
                f"--memory={guest['memory_mb']}m",
                f"--cpus={guest['cpus']}",
                "--shm-size=512m",
                "--tmpfs=/tmp:rw,nosuid,nodev,size=512m,uid=1000,gid=1000",
                "--mount",
                "type=volume,source=puppyone-workbench-home-"
                + host.resource["workbench_generation"]
                + ",target=/home/node",
                "--env",
                "PUPPYONE_WORKBENCH_KIND=" + getattr(host, "workbench_kind", "project_host"),
                *(["--env", "PUPPYONE_SANDBOX_FEATURES=" + ",".join(features)] if features else []),
            ]
        else:
            shape = [
                "--pids-limit=128",
                "--memory=768m",
                "--cpus=1",
                "--tmpfs=/tmp:rw,nosuid,nodev,size=128m,uid=1000,gid=1000",
                "--tmpfs=/home/node:rw,nosuid,nodev,size=8m,uid=1000,gid=1000",
            ]
        await self._docker(
            "create",
            *self.create_options(host),
            "--name",
            host.resource["resource_id"],
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--cap-add=SETUID",
            "--cap-add=SETGID",
            "--cap-add=KILL",
            "--cap-add=CHOWN",
            "--cap-add=DAC_OVERRIDE",
            "--cap-add=FOWNER",
            "--cap-add=LINUX_IMMUTABLE",
            *control_caps,
            "--security-opt=no-new-privileges",
            "--user=0:0",
            *mounts,
            *shape,
            "--tmpfs=/run:rw,nosuid,nodev,size=128m,uid=0,gid=0,mode=0755",
            "-i",
            *(["--entrypoint=node"] if host.resource.get("workbench_id") else []),
            inspected["Id"],
            *(
                ["/opt/puppyone-agent/workbench-machine.mjs"]
                if host.resource.get("workbench_id")
                else []
            ),
        )
        await self._docker("start", host.resource["resource_id"])
        host.attached = True

    async def attach(self, host):
        try:
            state = json.loads(
                await self._docker("container", "inspect", host.resource["resource_id"])
            )[0]["State"]
        except RuntimeError as exc:
            if "No such container:" in str(exc) or "No such object:" in str(exc):
                raise WorkerLost("Sandbox no longer exists") from exc
            raise
        if not state["Running"]:
            raise WorkerLost("Sandbox tmpfs no longer exists")
        if state.get("Paused"):
            await self._docker("unpause", host.resource["resource_id"])

    async def resume(self, host):
        resource = host.resource
        try:
            found = json.loads(await self._docker("container", "inspect", resource["resource_id"]))[
                0
            ]
        except RuntimeError as exc:
            if "No such container" in str(exc) or "No such object" in str(exc):
                raise WorkerLost("Workspace was reclaimed") from exc
            raise
        artifact = json.loads(await self._docker("image", "inspect", host.image))[0]["Id"]
        if (
            not found["State"]["Running"]
            and resource.get("workbench_id")
            and found["Image"] == artifact
        ):
            await self._docker("start", resource["resource_id"])
            found["State"]["Running"] = True
        if found["Image"] != artifact or not found["State"]["Running"]:
            raise WorkerLost("Workspace artifact or filesystem unavailable")
        if found["State"].get("Paused"):
            await self._docker("unpause", resource["resource_id"])
        host.attached = True

    async def pause(self, host):
        if host.process:
            await host.process.wait()
        state = json.loads(
            await self._docker("container", "inspect", host.resource["resource_id"])
        )[0]["State"]
        if (self.cold_stop or settings.DOCKER_ROOTLESS_WORKBENCH) and host.resource.get("workbench_id"):
            # Rootless engines without a delegated cgroup freezer can only cold
            # stop workbenches. Their files and control state live on volumes.
            if state["Running"]:
                await self._docker("stop", "--time=10", host.resource["resource_id"])
        elif not state.get("Paused"):
            await self._docker("pause", host.resource["resource_id"])

    async def open_channel(self, host):
        command = (
            [
                "docker",
                "exec",
                "-i",
                "--user=0:0",
                host.resource["resource_id"],
                *host.attached_control_command(),
            ]
            if getattr(host, "attached", False)
            else ["docker", "start", "-ai", host.resource["resource_id"]]
        )
        host.process = await asyncio.create_subprocess_exec(
            *command,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        read_process(host)

    async def open_service(self, host, service):
        if service != "files":
            raise ValueError("Unsupported workspace service")
        await self.open_channel(host)

    async def open_stream(self, host, service):
        if service not in STREAM_COMMANDS:
            raise ValueError("Unsupported workspace stream")
        process = await asyncio.create_subprocess_exec(
            "docker",
            "exec",
            "-i",
            "--user=0:0",
            host.resource["resource_id"],
            *STREAM_COMMANDS[service],
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

        async def close():
            if process.stdin and not process.stdin.is_closing():
                process.stdin.close()
            try:
                async with asyncio.timeout(5):
                    await process.wait()
            except TimeoutError:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()

        return RuntimeStream(process.stdout, process.stdin, close)

    async def snapshot(self, host):
        value = await host.control("snapshot")
        result = {
            "provider": self.name,
            "id": value["id"],
            "volume": host.resource["recovery_volume"],
            "project_id": host.project_id,
            "artifact": host.resource["image_id"],
        }
        return result

    async def send(self, host, data, *, timeout):
        host.process.stdin.write(data.encode())
        await host.process.stdin.drain()

    async def disconnect(self, host):
        return None

    async def close_channel(self, host):
        await close_process(host)
        host.connection = None

    async def aclose(self):
        return None

    async def renew(self, host):
        return None

    async def resolve(self, resource):
        if not resource.get("allocation_pending"):
            return [resource]
        proc = await asyncio.create_subprocess_exec(
            "docker",
            "container",
            "inspect",
            resource["resource_id"],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()
        if proc.returncode:
            if b"No such" in stderr:
                return []
            raise WorkerDisconnected("Docker allocation lookup failed")
        found = json.loads(stdout)[0]
        return [{**resource, "image_id": found["Image"], "allocation_pending": False}]

    async def running_connection(self, host):
        await self.connect_task(host, host.resource, None)
        return RuntimeConnection(resource_identity(host.resource))

    async def pause_resource(self, host):
        state = json.loads(
            await self._docker("container", "inspect", host.resource["resource_id"])
        )[0]["State"]
        if state["Running"] and not state.get("Paused"):
            await self._docker("pause", host.resource["resource_id"])
        if not state["Running"]:
            raise WorkerLost("Workspace is not running; preservation requires reconciliation")
        return RuntimeTransition(resource_identity(host.resource), True, True)

    async def cleanup(self, resource):
        proc = await asyncio.create_subprocess_exec(
            "docker",
            "rm",
            "-f",
            resource["resource_id"],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await proc.communicate()
        if proc.returncode and b"no such container" not in stderr.lower():
            raise RuntimeError("Pi sandbox cleanup failed")

    async def recreate(self, host):
        # No durable disk outlives this provider's compute.
        raise WorkspaceDiskLost("Provider compute is gone and holds the only copy")

    async def replace_compute(self, host):
        """Replace only the Docker container in place while keeping named
        workspace/control volumes mounted on the upgraded image & resources."""
        await self.cleanup(host.resource)
        await self.allocate(host)

    async def destroy_workspace(self, resource):
        await self.cleanup(resource)

    async def destroy_resource(self, resource_id, *, pool="runtime"):
        # Removing the container (not only stopping it) releases its resources.
        await self.cleanup({"resource_id": resource_id})

    async def resource_absent(self, resource_id, *, pool="runtime"):
        proc = await asyncio.create_subprocess_exec(
            "docker",
            "inspect",
            resource_id,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        return await proc.wait() != 0

    def artifact(self, image):
        return image

    def initialize(self, host):
        host.resource["recovery_volume"] = "puppyone-agent-recovery-" + host.execution_id

    def bind_recovery(self, host):
        host.resource["recovery_volume"] = host.restore_point["volume"]

    def restore_directory(self, recovery):
        return recovery["id"] if recovery else None

    async def connect_task(self, host, resource, connection):
        if connection is not None:
            connection.validate(resource)
            host.connection = connection
            return
        try:
            found = json.loads(await self._docker("container", "inspect", resource["resource_id"]))[
                0
            ]
        except RuntimeError as exc:
            if "No such container" in str(exc) or "No such object" in str(exc):
                raise WorkerLost("Workbench resource no longer exists") from exc
            raise
        if not found["State"]["Running"] or found["State"].get("Paused"):
            raise WorkerDisconnected("Workbench lifecycle must make the resource running")
        artifact = json.loads(await self._docker("image", "inspect", host.image))[0]["Id"]
        if found["Image"] != artifact:
            raise WorkerDisconnected("Workbench artifact differs from its binding")
