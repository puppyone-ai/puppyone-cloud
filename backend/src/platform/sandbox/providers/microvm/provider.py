"""Kata runs an OCI workload in a VM on a dedicated Linux engine.

The project has one local /workspace volume. Controller state stays on its
own protected volume and is never exported to another machine.
"""

import json
import os
import re
from dataclasses import replace
from uuid import UUID

from src.config import settings
from src.shared_types.compute_target import TARGETS

from ...errors import WorkerDisconnected
from ...identity import OCI, target_id
from ..docker import DockerRuntimeProvider


class MicroVMProvider(DockerRuntimeProvider):
    name = "microvm"
    capabilities = replace(
        DockerRuntimeProvider.capabilities,
        topology=TARGETS[name].topology,
        host_export_transport=TARGETS[name].export,
        streams=frozenset(),  # Files and shell use the control channel, not screen streams.
        recovery_backend=None,
        preserves_processes=False,
    )
    cold_stop = True

    def __init__(self):
        self.target_id = target_id(self.name)
        self.runtime = settings.CLOUD_AGENT_MICROVM_RUNTIME

    async def _docker(self, *args):
        if (
            settings.configured_compute_provider() != self.name
            and self.name not in settings.retained_compute_providers()
        ):
            raise ValueError("MicroVM requires an explicitly selected dedicated engine")
        if os.environ.get("DOCKER_CONTEXT") or (
            os.environ.get("DOCKER_HOST", "").startswith("tcp:")
            and os.environ.get("DOCKER_TLS_VERIFY") != "1"
        ):
            raise ValueError("Use an explicit Docker engine with verified TLS for remote access")
        return await super()._docker(*args)

    def initialize(self, host):
        host.resource["target_id"] = self.target_id

    def artifact(self, image):
        return settings.CLOUD_AGENT_MICROVM_IMAGE

    def validate(self, artifact, resource=None):
        if not isinstance(artifact, str) or not OCI.fullmatch(artifact):
            raise ValueError("MicroVM requires a digest-pinned OCI image")
        if resource and resource.get("target_id") != self.target_id:
            raise ValueError("MicroVM target mismatch")

    async def _runtime_check(self):
        runtimes = json.loads(await self._docker("info", "--format", "{{json .Runtimes}}"))
        entry = runtimes.get(self.runtime) or {}
        shim = str(entry.get("runtimeType") or entry.get("path") or "").rsplit("/", 1)[-1]
        if shim not in {"io.containerd.kata.v2", "containerd-shim-kata-v2", "kata-runtime"}:
            raise RuntimeError("Kata VM runtime missing from the dedicated engine")

    async def preflight(self, artifact):
        await self._runtime_check()
        await super().preflight(artifact)

    def create_options(self, host):
        return [
            "--runtime",
            self.runtime,
            "--label",
            f"puppyone.target={self.target_id}",
            "--label",
            f"puppyone.generation={host.resource['workbench_generation']}",
        ]

    async def allocate(self, host):
        if (
            not host.resource.get("workbench_id")
            or getattr(host, "host_workbench_id", None)
            or getattr(host, "workbench_kind", "project_host") != "project_host"
            or "desktop" in getattr(host, "sandbox_features", ())
        ):
            raise ValueError("MicroVM supports a single headless project host")
        generation = host.resource["workbench_generation"]
        if str(UUID(generation)) != generation:
            raise ValueError("Invalid MicroVM generation")
        if host.resource.get("target_id", self.target_id) != self.target_id:
            raise ValueError("MicroVM target mismatch")
        host.resource["target_id"] = self.target_id
        if host.image != host.resource.get("image_id") or not re.fullmatch(
            r"sha256:[0-9a-f]{64}", host.image
        ):
            self.validate(host.image)
        await self._runtime_check()
        await super().allocate(host)
        await self._require_owned(host.resource)

    async def _owned(self, resource):
        if resource.get("target_id", self.target_id) != self.target_id:
            raise ValueError("MicroVM target mismatch")
        try:
            record = json.loads(
                await self._docker("container", "inspect", resource["resource_id"])
            )[0]
        except RuntimeError as exc:
            if "No such container" in str(exc) or "No such object" in str(exc):
                return False
            raise
        labels = record["Config"].get("Labels") or {}
        if (
            record["HostConfig"]["Runtime"] != self.runtime
            or labels.get("puppyone.target") != self.target_id
            or not labels.get("puppyone.generation")
            or labels["puppyone.generation"]
            != resource.get("workbench_generation", labels["puppyone.generation"])
        ):
            raise WorkerDisconnected("Unexpected VM runtime or owner")
        return True

    async def _require_owned(self, resource):
        if not await self._owned(resource):
            raise WorkerDisconnected("VM no longer exists")

    async def attach(self, host):
        await self._require_owned(host.resource)
        await super().attach(host)

    async def resume(self, host):
        await self._require_owned(host.resource)
        await super().resume(host)

    async def pause(self, host):
        await self._require_owned(host.resource)
        await super().pause(host)

    async def resolve(self, resource):
        return await super().resolve(resource) if await self._owned(resource) else []

    async def open_stream(self, host, service):
        if service not in self.capabilities.streams:
            raise ValueError("Unsupported MicroVM stream")
        await self._require_owned(host.resource)
        return await super().open_stream(host, service)

    async def open_channel(self, host):
        await self._require_owned(host.resource)
        await super().open_channel(host)

    async def cleanup(self, resource):
        if await self._owned(resource):
            await super().cleanup(resource)

    async def destroy_workspace(self, resource):
        # Only final retirement removes data. Image replacement uses cleanup()
        # and reattaches the same volumes. Retrying after partial deletion is safe.
        generation = resource.get("workbench_generation")
        if (
            resource.get("target_id") != self.target_id
            or not isinstance(generation, str)
            or str(UUID(generation)) != generation
            or resource.get("resource_id") != "puppyone-agent-" + generation
        ):
            raise ValueError("Incomplete VM retirement identity")
        await self.cleanup(resource)
        for kind in ("files", "control"):
            await self._docker("volume", "rm", "-f", f"puppyone-workbench-{kind}-{generation}")

    async def resource_absent(self, resource_id, *, pool="runtime"):
        return not await self._owned({"resource_id": resource_id})
