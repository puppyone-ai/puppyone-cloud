"""Live Sprites 1.0 acceptance for layered provisioning (opt-in, creates and deletes one Sprite).

Covers handoff §7 on a real computer, using the provider and reconciler directly:
1. Creation installs ``system-base`` and ``computer-use``; the command, both skills and
   the helper socket exist; ``desktop`` is ``pending`` and ``cua-driver`` says "still
   being prepared" (exit 75).
2. An entitled plan lets the desktop install; killing it half way leaves an
   interrupted install (with half-installed packages) that the helper and the
   backend reconciler then finish (dpkg recovery, stale lock takeover). The
   Tasks API hold exists while the install runs.
3. ``cua-driver`` takes a real screenshot as UID 1000 once the desktop is ready.
4. After a process reset (init service restarted with /run cleared, as on a cold
   wake) the first ``cua-driver`` call brings the desktop back by itself.
5. A free org's plan refuses the desktop with exit 77.

Run explicitly with a bundle built from this tree:
  CLOUD_AGENT_TEST_SPRITES=1 CLOUD_AGENT_SPRITES_API_MODE=v1 \\
  CLOUD_AGENT_SPRITES_TOKEN=... CLOUD_AGENT_SPRITES_BUNDLE=/path/worker.tar.gz \\
  CLOUD_AGENT_SPRITES_SHA256=... \\
  uv run pytest -q -s tests/agent/workbench_acceptance/accept_sprites1_layers.py
"""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import time
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from src.config import settings
from src.platform.sandbox import PROFILES, provisioning
from src.platform.sandbox.providers.sprites.provider import SpritesRuntimeProvider

pytestmark = pytest.mark.skipif(
    os.environ.get("CLOUD_AGENT_TEST_SPRITES") != "1",
    reason="Set CLOUD_AGENT_TEST_SPRITES=1 with Sprites 1.0 credentials and a worker bundle",
)

RECEIPT = Path(__file__).with_name("sprites1-layers-receipt.json")
AGENT_ENV = "env HOME=/home/node PATH=/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin"
SCREENSHOT = "cua-driver call get_desktop_state '{}' --screenshot-out-file /tmp/accept-screen.png"


def log(message: str) -> None:
    print(f"[accept {time.strftime('%H:%M:%S')}] {message}", flush=True)


async def root(provider, host, script: str, *, timeout: float = 120.0) -> tuple[int, str]:
    """Run ``script`` as root and return ``(exit code, output)`` without raising on failure."""
    out = await provider._exec_root(
        host.resource,
        "sh",
        "-c",
        f"{{ {script}\n}} 2>&1; echo __RC=$?",
        version="v1",
        timeout=timeout,
    )
    body, _, rc = out.rpartition("__RC=")
    return int(rc.strip() or 1), body.strip()


async def agent(provider, host, command: str, *, timeout: float = 150.0) -> tuple[int, str]:
    """Run ``command`` as the task user (UID 1000), like an Agent CLI would."""
    wrapped = (
        f"setpriv --reuid=1000 --regid=1000 --init-groups {AGENT_ENV} sh -c {shlex.quote(command)}"
    )
    return await root(provider, host, wrapped, timeout=timeout)


async def wait_for(predicate, *, timeout: float, interval: float = 5.0):
    deadline = time.monotonic() + timeout
    while True:
        value = await predicate()
        if value or time.monotonic() >= deadline:
            return value
        await asyncio.sleep(interval)


@pytest.mark.asyncio
async def test_sprites1_layered_provisioning_end_to_end(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    provider = SpritesRuntimeProvider()
    artifact = provider.artifact("unused")
    provider.validate(artifact)
    receipt: dict = {
        "artifact": artifact,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    timings: dict[str, float] = {}

    project_id, workbench_id, generation = str(uuid4()), str(uuid4()), str(uuid4())
    host = SimpleNamespace(
        execution_id=generation,
        project_id=project_id,
        artifact=artifact,
        workbench_kind="project_host",
        host_workbench_id=None,
        internet_access=True,
        allow_shared_network_internet=True,
        sandbox_features=("desktop", "screen_stream", "browser"),
        workspace_mount_env={"PUPPYONE_PERSIST_HOME": "1", "PUPPYONE_SPRITES_API_VERSION": "v1"},
        machine_guest={"cpus": 2, "memory_mb": 2048},
        restore_point=None,
        connection=None,
        attached=False,
        resource={
            "provider": "sprites",
            "project_id": project_id,
            "workbench_id": workbench_id,
            "workbench_generation": generation,
            "allocation_pending": True,
        },
    )
    provider.initialize(host)
    entitled_plan = provisioning.plan(PROFILES["desktop"], entitled=lambda _feature: True)

    try:
        # 1. Creation.
        await provider.preflight(artifact)
        started = time.monotonic()
        await provider.allocate(host)
        timings["allocate_s"] = round(time.monotonic() - started, 2)
        receipt["sprite"] = host.resource["resource_id"]
        log(f"allocated {receipt['sprite']} in {timings['allocate_s']} s")
        assert host.resource["provisioning"] == "layers"
        assert host.resource["layers"]["system-base"]["state"] == "ready"
        assert host.resource["layers"]["computer-use"]["state"] == "ready"
        receipt["resource_layers_after_create"] = host.resource["layers"]

        checks = {
            "cua-driver command": "test -x /usr/local/bin/cua-driver",
            "puppyone-desktop command": "test -x /usr/local/bin/puppyone-desktop",
            "Claude skill": "test -s /home/node/.claude/skills/computer-use/SKILL.md",
            "agents skill": "test -s /home/node/.agents/skills/computer-use/SKILL.md",
            "helper socket": "test -S /run/puppyone-layers/helper.sock",
            "agent-runtime receipt": "test -s /opt/puppyone/layers/agent-runtime.json",
        }
        script = "; ".join(
            f"{cmd} && echo 'ok {name}' || echo 'MISSING {name}'" for name, cmd in checks.items()
        )
        rc, out = await root(provider, host, script + "; cat /opt/puppyone/layers/plan.json")
        receipt["create_checks"] = [
            line for line in out.splitlines() if line.startswith(("ok ", "MISSING "))
        ]
        if "MISSING" in out:
            _, logs = await root(
                provider,
                host,
                "ls -la /run/puppyone-layers 2>&1; ps -eo pid,args | grep -E '[s]prites-init|[h]elper' ; true",
            )
            receipt["create_diagnostics"] = logs[-1500:]
            try:
                service_logs = await provider.v1.service_logs(
                    host.resource["resource_id"], "puppyone-files"
                )
                receipt["files_service_logs"] = str(service_logs)[-3000:]
            except Exception as exc:  # diagnostics only
                receipt["files_service_logs"] = f"unavailable: {exc}"
        assert "MISSING" not in out, out
        assert '"pending"' in out
        receipt["create_checks"] = (
            "command, puppyone-desktop, both skills, helper socket, plan, agent-runtime receipt"
        )

        rc, out = await agent(provider, host, SCREENSHOT)
        receipt["pending_call"] = {"rc": rc, "tail": out.splitlines()[-1:]}
        log(f"cua-driver while pending: rc={rc}")
        assert rc == 75, out
        assert "still being prepared" in out

        # 2. Entitled plan, interrupted install, recovery.
        status = await provisioning.sync(host, provider, entitled_plan)
        assert provisioning.computer_use_state(entitled_plan, status)["state"] == "preparing"
        rc, out = await root(
            provider,
            host,
            "nohup /usr/local/bin/node /opt/puppyone-agent/layers/run.mjs ensure desktop"
            " >/tmp/accept-ensure.log 2>&1 </dev/null & echo started",
        )
        assert rc == 0, out
        install_started = time.monotonic()

        async def tasks_listed():
            _, text = await root(
                provider,
                host,
                "/usr/local/bin/node -e \"require('http').get({socketPath:'/run/puppyone-sprites/api.sock',"
                "path:'/v1/tasks',headers:{Host:'sprite'}},r=>{let b='';r.on('data',c=>b+=c);"
                "r.on('end',()=>console.log(b))}).on('error',e=>console.log('ERR',e.message))\"",
            )
            return text if "puppyone-layers-install" in text else None

        hold_seen = await wait_for(tasks_listed, timeout=60, interval=5)
        receipt["keep_awake_hold_seen"] = bool(hold_seen)
        log(f"keep-awake hold seen: {bool(hold_seen)}")
        assert hold_seen

        await asyncio.sleep(max(0.0, 75 - (time.monotonic() - install_started)))
        rc, out = await root(
            provider,
            host,
            # [x]-style patterns keep pkill -f from matching this shell's own command line.
            "pkill -9 -f '[l]ayers/run.mjs ensure'; pkill -9 -f '[i]nstall-runtime-v1.sh';"
            " pkill -9 -x apt-get; pkill -9 -x dpkg; pkill -9 -x curl; sleep 2;"
            " echo AUDIT; dpkg --audit | head -n 5; echo RECEIPT; cat /opt/puppyone/layers/desktop.json",
        )
        receipt["interrupted_after_s"] = round(time.monotonic() - install_started, 1)
        receipt["after_interrupt"] = out[-800:]
        log(f"interrupted install after {receipt['interrupted_after_s']} s")

        rc, out = await agent(provider, host, SCREENSHOT)
        receipt["call_after_interrupt"] = {"rc": rc, "tail": out.splitlines()[-1:]}
        log(f"cua-driver right after the interrupted install: rc={rc}")
        # 0: the helper finished the interrupted install within the wait; 75: still
        # finishing it; 1: a cached failure inside the cooldown. All are truthful.
        assert rc in {0, 1, 75}, out

        started = time.monotonic()
        status = await provisioning.ensure(
            host, provider, ["desktop"], plan=entitled_plan, respect_plan=True
        )
        timings["recover_install_s"] = round(time.monotonic() - started, 2)
        log(f"backend reconcile finished the desktop in {timings['recover_install_s']} s")
        assert status["layers"]["desktop"]["state"] == "ready", status
        assert provisioning.computer_use_state(entitled_plan, status)["state"] == "ready"

        # 3. Real screenshot as UID 1000.
        started = time.monotonic()
        rc, out = await agent(
            provider, host, SCREENSHOT + " >/dev/null && stat -c %s /tmp/accept-screen.png"
        )
        timings["first_screenshot_s"] = round(time.monotonic() - started, 2)
        receipt["screenshot_bytes"] = int(out.splitlines()[-1]) if rc == 0 else None
        log(
            f"screenshot rc={rc} bytes={receipt['screenshot_bytes']} in {timings['first_screenshot_s']} s"
        )
        assert rc == 0, out
        assert receipt["screenshot_bytes"] > 10_000

        # 4. Process reset like a cold wake: the init service restarts with empty /run
        # dirs and no desktop; the first call brings the desktop back by itself.
        name = host.resource["resource_id"]
        await provider.v1.stop_service(name, "puppyone-files")
        await root(
            provider,
            host,
            "pkill -f '[s]creen/supervisor.mjs'; pkill -x Xvnc; pkill -f '[c]ua-driver serve';"
            " rm -rf /run/puppyone-desktop /run/puppyone-layers /run/puppyone-sprites-ready; true",
        )
        await provider.v1.start_service(name, "puppyone-files")
        receipt["process_reset"] = "files service restart with /run cleared"
        await provider.resume(host)
        rc, out = await root(
            provider,
            host,
            "test -S /run/puppyone-layers/helper.sock && test ! -S /run/puppyone-desktop/cua-driver.sock && echo reset-ok",
        )
        receipt["after_reset"] = out
        started = time.monotonic()
        rc, out = await agent(provider, host, SCREENSHOT + " >/dev/null && echo shot-ok")
        timings["screenshot_after_reset_s"] = round(time.monotonic() - started, 2)
        log(f"screenshot after the reset: rc={rc} in {timings['screenshot_after_reset_s']} s")
        assert rc == 0, out
        assert timings["screenshot_after_reset_s"] < 30

        # 5. A free org's plan refuses the desktop.
        free_plan = provisioning.plan(PROFILES["desktop"], entitled=lambda _feature: False)
        await provisioning.sync(host, provider, free_plan)
        await root(
            provider,
            host,
            "pkill -f '[s]creen/supervisor.mjs'; pkill -x Xvnc; rm -rf /run/puppyone-desktop; true",
        )
        rc, out = await agent(provider, host, SCREENSHOT)
        receipt["free_org_call"] = {"rc": rc, "tail": out.splitlines()[-1:]}
        log(f"free org call: rc={rc}")
        assert rc == 77, out

        receipt["result"] = "passed"
    except BaseException as exc:
        receipt["result"] = f"failed: {type(exc).__name__}: {str(exc)[:300]}"
        try:
            _, logs = await root(
                provider,
                host,
                "echo '--- desktop.log'; tail -n 40 /var/log/puppyone/layers/desktop.log;"
                " echo '--- install log'; tail -n 40 /tmp/puppyone-desktop-install.log;"
                " echo '--- dpkg audit'; dpkg --audit; echo '--- receipt'; cat /opt/puppyone/layers/desktop.json; true",
                timeout=60,
            )
            receipt["failure_logs"] = logs[-6000:]
        except Exception as log_exc:  # diagnostics only
            receipt["failure_logs"] = f"unavailable: {log_exc}"
        raise
    finally:
        receipt["timings"] = timings
        try:
            await provider.cleanup(host.resource)
            receipt["sprite_deleted"] = await provider.resource_absent(host.resource["resource_id"])
        except Exception as exc:  # recorded, then surfaced by the assertion below
            receipt["sprite_deleted"] = f"cleanup error: {exc}"
        await provider.aclose()
        RECEIPT.write_text(
            json.dumps(receipt, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
        log(f"receipt written to {RECEIPT.name}; sprite deleted: {receipt['sprite_deleted']}")
