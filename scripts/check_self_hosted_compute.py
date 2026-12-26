"""Run via compose exec -T agent-worker python - < scripts/check_self_hosted_compute.py."""

import asyncio
import json
import os
from types import SimpleNamespace
from uuid import uuid4

from src.config import settings
from src.platform.sandbox import runtime_provider
from src.platform.workspace.execution.preflight import check


async def main():
    if (
        settings.COMPUTE_ISOLATION != "trusted_single_tenant"
        or os.getenv("DOCKER_HOST") != "unix:///engine/compute.sock"
    ):
        raise RuntimeError("Expected the dedicated Compose engine")
    result = await check()
    provider = runtime_provider()
    assert provider.name == result["provider"] == "docker"
    generation = str(uuid4())
    name = "acceptance-" + generation
    resource = {
        "workbench_id": str(uuid4()),
        "workbench_generation": generation,
        "resource_id": name,
    }
    host = SimpleNamespace(
        image=result["artifact"],
        resource=resource,
        restore_point=None,
        process=None,
        workbench_kind="project_host",
        sandbox_features=(),
    )
    try:
        await provider.allocate(host)
        await provider.resume(host)
        await provider.attach(host)
        await provider._docker(
            "exec",
            name,
            "sh",
            "-ec",
            "test ! -e /var/run/docker.sock && test ! -e /engine/compute.sock && "
            "echo verified > /workspace/acceptance",
        )
        await provider.pause(host)
        await provider.resume(host)
        await provider.replace_compute(host)
        await provider.resume(host)
        assert (
            await provider._docker("exec", name, "cat", "/workspace/acceptance")
            == "verified"
        )
        await provider.destroy_workspace(resource)
        assert await provider.resource_absent(name)
        print(json.dumps({"docker": "passed", "generation": generation}))
    finally:
        await provider.cleanup(resource)
        for kind in ("files", "control"):
            await provider._docker(
                "volume", "rm", "-f", f"puppyone-workbench-{kind}-{generation}"
            )
        await provider.aclose()


asyncio.run(main())
