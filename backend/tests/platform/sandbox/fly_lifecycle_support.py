"""Shared Fly Cloud Computer lifecycle driver used by live and unit tests.

Exercises the real ``FlyRuntimeProvider`` lifecycle end-to-end:
  1. Initialize & allocate (creates encrypted Fly Volume + Fly Machine and waits for started).
  2. Connect over the provider's SSH control transport after the boot-ready gate.
  3. Write a unique probe file onto ``/data`` and read it back verbatim.
  4. Destroy the Machine and Volume in ``finally`` (with bounded retry for async detach)
     and confirm the Machine is absent.
"""

from __future__ import annotations

import asyncio
import shlex
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4

from src.config import settings
from src.platform.sandbox.errors import WorkerDisconnected
from src.platform.sandbox.providers.fly.provider import FlyRuntimeProvider, _after_boot, _transport_app
from src.platform.sandbox.providers.fly.transport import acquire_transport

ExecCommand = Callable[[dict[str, Any], list[str]], Awaitable[str]]


@dataclass
class FlyLifecycleHost:
    """Minimal host contract consumed by ``FlyRuntimeProvider``."""

    artifact: str
    resource: dict[str, Any] = field(default_factory=dict)
    restore_point: Any = None
    attached: bool = False
    connection: Any = None
    process: Any = None
    compute_epoch: int = 1
    internet_access: bool = False
    sandbox_features: tuple[str, ...] = ()


async def run_fly_ssh_command(resource: dict[str, Any], command: list[str], *, timeout: float = 60.0) -> str:
    """Connect to a started Fly Machine via ``flyctl`` SSH transport and return stdout."""
    transport = await acquire_transport(
        _transport_app(resource),
        settings.CLOUD_AGENT_FLY_TOKEN,
        settings.CLOUD_AGENT_FLY_CLI,
    )
    try:
        process = await asyncio.create_subprocess_exec(
            settings.CLOUD_AGENT_FLY_CLI,
            "ssh",
            "console",
            "--quiet",
            "--app",
            resource["app"],
            "--machine",
            resource["resource_id"],
            "--command",
            shlex.join(_after_boot(command)),
            env=transport.env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            async with asyncio.timeout(timeout):
                stdout, stderr = await process.communicate()
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode != 0:
            raise RuntimeError(
                f"Fly SSH command exited with {process.returncode}: "
                f"{stderr.decode('utf-8', errors='replace')[:300]}"
            )
        return stdout.decode("utf-8")
    finally:
        transport.release()


async def run_fly_lifecycle(
    provider: FlyRuntimeProvider,
    *,
    artifact: str,
    region: str | None = None,
    exec_command: ExecCommand = run_fly_ssh_command,
    destroy_attempts: int = 10,
    destroy_retry_seconds: float = 2.0,
    sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
) -> dict[str, Any]:
    """Create a Fly Cloud Computer, connect, write + read back a file, then delete it."""
    workbench_id = str(uuid4())
    generation = str(uuid4())
    project_id = f"fly-live-{uuid4().hex[:12]}"
    user_id = str(uuid4())
    nonce = f"fly-probe-{uuid4().hex}"
    probe_path = f"/data/.puppyone-fly-lifecycle-{uuid4().hex[:10]}.txt"

    host = FlyLifecycleHost(
        artifact=artifact,
        resource={
            "workbench_id": workbench_id,
            "workbench_generation": generation,
            "project_id": project_id,
            "user_id": user_id,
            "allocation_pending": True,
            **({"region": region} if region else {}),
        },
    )
    provider.initialize(host)

    receipt: dict[str, Any] = {
        "created": False,
        "connected": False,
        "file_round_trip": False,
        "deleted": False,
    }
    try:
        # 1. Create Volume + Machine and wait for started.
        await provider.allocate(host)
        inspected = await provider.inspect(host.resource)
        if inspected.get("state") != "started":
            raise RuntimeError(f"Expected started Fly machine, got {inspected.get('state')!r}")
        receipt["created"] = True
        receipt["machine_id"] = host.resource["resource_id"]
        receipt["volume_id"] = host.resource["volume_id"]

        # 2. Connect & prove /data volume is writable + readable.
        probe_script = (
            f"printf '%s' {shlex.quote(nonce)} > {shlex.quote(probe_path)} "
            f"&& cat {shlex.quote(probe_path)} "
            f"&& rm -f {shlex.quote(probe_path)}"
        )
        observed = (await exec_command(host.resource, ["sh", "-c", probe_script])).strip()
        receipt["connected"] = True
        if observed != nonce:
            raise RuntimeError(
                f"Fly file round-trip mismatch: expected {nonce!r}, read {observed!r}"
            )
        receipt["file_round_trip"] = True
        return receipt
    finally:
        # 3. Always destroy Machine + Volume (retrying async Fly volume detach).
        if host.resource.get("resource_id") or host.resource.get("volume_id"):
            last_error: Exception | None = None
            for attempt in range(destroy_attempts):
                try:
                    await provider.destroy_workspace(host.resource)
                    remaining = await provider.resolve(
                        {**host.resource, "allocation_pending": True}
                    )
                    if not remaining:
                        receipt["deleted"] = True
                        last_error = None
                        break
                    last_error = RuntimeError("Fly machine still present after destroy_workspace")
                except WorkerDisconnected as exc:
                    last_error = exc
                if attempt + 1 < destroy_attempts:
                    await sleep(destroy_retry_seconds)
            if last_error is not None:
                raise last_error
        await provider.aclose()
