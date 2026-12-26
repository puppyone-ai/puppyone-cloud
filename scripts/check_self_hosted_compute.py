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
    target = settings.configured_compute_provider()
    if target == "microvm":
        if not os.getenv("DOCKER_HOST", "").startswith("tcp://") or os.getenv("DOCKER_TLS_VERIFY") != "1":
            raise RuntimeError("Expected a dedicated mTLS Kata engine")
    elif (
        settings.COMPUTE_ISOLATION != "trusted_single_tenant"
        or os.getenv("DOCKER_HOST") != "unix:///engine/compute.sock"
    ):
        raise RuntimeError("Expected the dedicated Compose engine")
    result = await check()
    provider = runtime_provider()
    assert provider.name == result["provider"] == target
    generation = str(uuid4())
    name = ("puppyone-agent-" if target == "microvm" else "acceptance-") + generation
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
        if target == "microvm":
            info = json.loads(await provider._docker("container", "inspect", name))[0]
            assert info["HostConfig"]["Runtime"] == settings.CLOUD_AGENT_MICROVM_RUNTIME
            assert info["HostConfig"]["NetworkMode"] == "none"
            assert not any(m["Type"] == "bind" for m in info["Mounts"])
            assert sum(m["Destination"] == "/workspace" for m in info["Mounts"]) == 1
            assert provider.capabilities.host_export_transport == "none"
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
        print(json.dumps({target: "passed", "generation": generation}))
    finally:
        await provider.cleanup(resource)
        for kind in ("files", "control"):
            await provider._docker(
                "volume", "rm", "-f", f"puppyone-workbench-{kind}-{generation}"
            )
        await provider.aclose()


asyncio.run(main())
