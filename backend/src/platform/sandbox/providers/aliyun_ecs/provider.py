"""Windows computers on Alibaba Cloud ECS.

A new computer is one instance of an image baked by ``bake.py``: the runtime, the
unattended desktop account and the boot task are already installed, so opening one only
starts it and hands it its own settings. Setup goes through Cloud Assistant; afterwards
everything uses the outbound reverse tunnel, so the instance needs no inbound rule.
"""

import asyncio
import base64
import json
import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.sandbox.errors import WorkerDisconnected, WorkerLost, WorkspaceDiskLost
from src.platform.sandbox.port import (
    TRANSPORT_REVERSE_TUNNEL,
    RuntimeCapabilities,
    RuntimeConnection,
    RuntimeTransition,
    resource_identity,
)
from src.shared_types.compute_target import TARGETS

from .api import ecs_call
from .client import (
    DATA,
    EcsClient,
    Remote,
    StageFailed,
    require_isolated_group,
    wait_for_agent,
    wait_for_state,
)

_IMAGE = re.compile(r"m-[a-z0-9]{8,40}")
WIN32 = f"{DATA}\\agent\\platform\\win32"
POWERSHELL = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass"


def with_stdin(text: str, command: str) -> str:
    """PowerShell that pipes ``text`` to a native ``command`` without quoting it."""
    encoded = base64.b64encode(text.encode()).decode()
    return (
        "$ErrorActionPreference='Stop'; $OutputEncoding=[Text.UTF8Encoding]::new($false)\n"
        "[Console]::OutputEncoding=$OutputEncoding\n"
        f"[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{encoded}')) | {command}\n"
        "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n"
    )


# A clone must not share the image's desktop password. The signed-in session continues;
# the new password is the one Windows uses at the next boot.
ROTATE_AND_WAIT = f"""$ErrorActionPreference='Stop'
$account=& '{WIN32}\\unattended-desktop.ps1' | ConvertFrom-Json
for ($i=0; $i -lt 60; $i++) {{
  $state=& {POWERSHELL} -File '{WIN32}\\desktop-preflight.ps1' -AccountSid $account.sid | Out-String | ConvertFrom-Json
  if ($state.accountSession -ge 1) {{ $account.sid; exit 0 }}
  Start-Sleep -Seconds 2
}}
throw 'the desktop account did not sign in'
"""


class AliyunEcsProvider:
    name = "aliyun_ecs"
    capabilities = RuntimeCapabilities(
        recovery_backend=None,
        file_retention="provider-disk",
        preserves_processes=False,
        streams=frozenset({"screen_signal"}),
        platforms=frozenset({"windows"}),
        topology=TARGETS[name].topology,
        billing_unit="second",
        custom_images=True,
        provisioning_hooks=True,
        transport=TRANSPORT_REVERSE_TUNNEL,
    )

    def __init__(self, call=None):
        self._injected = call

    def call(self, resource=None):
        """ECS answers per region, and a computer stays in the one it was bought in."""
        return self._injected or ecs_call((resource or {}).get("region"))

    @classmethod
    def capabilities_for(cls, *, binding=None, resource=None):
        return cls.capabilities

    # --- selection -------------------------------------------------------------------
    def artifact(self, image):
        return settings.CLOUD_AGENT_ALIYUN_ECS_IMAGE

    def validate(self, artifact, resource=None):
        if not _IMAGE.fullmatch(artifact or ""):
            raise ValueError("A baked ECS image is required")
        if resource:
            return
        if not (
            settings.CLOUD_AGENT_ALIYUN_ECS_VSWITCH
            and settings.CLOUD_AGENT_ALIYUN_ECS_SECURITY_GROUP
        ):
            raise ValueError("The ECS network is not configured")
        self.call()

    async def preflight(self, artifact):
        self.validate(artifact)
        images = await run_blocking(self.call(), "DescribeImages", ImageId=artifact)
        if not images["Images"]["Image"]:
            raise ValueError("The baked ECS image does not exist in this region")
        rules = await run_blocking(
            self.call(),
            "DescribeSecurityGroupAttribute",
            SecurityGroupId=settings.CLOUD_AGENT_ALIYUN_ECS_SECURITY_GROUP,
            Direction="ingress",
        )
        require_isolated_group(rules)

    def initialize(self, host):
        # Saved with the intent to buy, so a later change of region never loses it.
        host.resource["region"] = settings.CLOUD_AGENT_ALIYUN_ECS_REGION

    def bind_recovery(self, host):
        return None

    def restore_directory(self, recovery):
        return None

    # --- lifecycle -------------------------------------------------------------------
    def prepare_tunnel_boot(self, host, *, connect_url, token, workbench_id, generation):
        return {"PUPPYONE_TUNNEL_URL": connect_url, "PUPPYONE_TUNNEL_TOKEN": token}

    async def _find(self, resource) -> str | None:
        """The instance name is the durable identity, so a lost create reply is adopted."""
        found = await run_blocking(EcsClient(self.call(resource)).find, resource["resource_id"])
        if len(found) > 1:
            raise WorkerDisconnected("More than one ECS instance has this identity")
        return found[0] if found else None

    async def _state(self, resource) -> tuple[str, str]:
        instance = resource.get("instance_id") or await self._find(resource)
        state = (
            await run_blocking(EcsClient(self.call(resource)).state, instance) if instance else None
        )
        if state is None:
            raise WorkerLost("The ECS instance no longer exists")
        return instance, state

    async def allocate(self, host):
        instance = await self._find(host.resource)
        if instance is None:
            fields = {
                "InstanceType": settings.CLOUD_AGENT_ALIYUN_ECS_INSTANCE_TYPE,
                "ImageId": host.artifact,
                "Amount": 1,
                "InstanceChargeType": "PostPaid",
                "VSwitchId": settings.CLOUD_AGENT_ALIYUN_ECS_VSWITCH,
                "SecurityGroupId": settings.CLOUD_AGENT_ALIYUN_ECS_SECURITY_GROUP,
                "SystemDisk.Category": "cloud_essd",
                "InternetChargeType": "PayByTraffic",
                "InternetMaxBandwidthOut": 20,
                "InstanceName": host.resource["resource_id"],
                "ClientToken": host.resource["session_id"],
            }
            if minutes := settings.CLOUD_AGENT_ALIYUN_ECS_MAX_MINUTES:
                end = datetime.now(UTC) + timedelta(minutes=max(minutes, 35))
                fields["AutoReleaseTime"] = end.strftime("%Y-%m-%dT%H:%M:00Z")
            created = await run_blocking(self.call(host.resource), "RunInstances", **fields)
            [instance] = created["InstanceIdSets"]["InstanceIdSet"]
        host.resource.update(instance_id=instance, image_id=host.artifact)
        await self._connect_guest(host)

    async def resume(self, host):
        instance, state = await self._state(host.resource)
        client = EcsClient(self.call(host.resource))
        if state == "Stopping":
            await run_blocking(wait_for_state, client, instance, "Stopped")
            state = "Stopped"
        if state == "Stopped":
            await run_blocking(client.start, instance)
        host.resource["instance_id"] = instance
        await self._connect_guest(host)

    async def _connect_guest(self, host) -> None:
        """Hand the computer its settings; its boot task then dials the tunnel."""
        instance = host.resource["instance_id"]
        boot = getattr(host, "tunnel_boot_env", None)
        if not boot:
            raise WorkerDisconnected("Tunnel boot settings are required")
        machine = {
            **boot,
            "PUPPYONE_WORKBENCH_KIND": getattr(host, "workbench_kind", "project_host"),
            "PUPPYONE_SANDBOX_FEATURES": ",".join(getattr(host, "sandbox_features", ())),
        }
        configure = with_stdin(
            json.dumps(machine), f"{POWERSHELL} -File '{WIN32}\\machine.ps1' -Configure"
        )

        def prepare():
            call = self.call(host.resource)
            wait_for_state(EcsClient(call), instance, "Running")
            wait_for_agent(call, instance)
            remote = Remote(call, instance)
            sid = remote.run(ROTATE_AND_WAIT, timeout=180).strip().splitlines()[-1]
            remote.run(configure, timeout=60)
            return sid

        try:
            sid = await run_blocking(prepare)
        except StageFailed as exc:
            raise WorkerDisconnected(f"The Windows computer did not start: {exc}") from None
        # The layers are baked in; nothing is installed on a live computer.
        host.resource.update(
            desktop_sid=sid,
            provisioning="layers",
            layers={"windows-desktop": {"state": "ready"}},
            allocation_pending=False,
        )
        host.attached = True

    async def pause_resource(self, host):
        instance, state = await self._state(host.resource)
        client = EcsClient(self.call(host.resource))
        if state not in {"Stopping", "Stopped"}:
            await run_blocking(client.stop, instance)
        await run_blocking(wait_for_state, client, instance, "Stopped")
        return RuntimeTransition(resource_identity(host.resource), True, False)

    async def pause(self, host):
        await self.pause_resource(host)

    async def attach(self, host):
        await self.running_connection(host)

    async def running_connection(self, host):
        _, state = await self._state(host.resource)
        if state != "Running":
            raise WorkerDisconnected("Workbench lifecycle must make the resource running")
        return RuntimeConnection(resource_identity(host.resource))

    async def connect_task(self, host, resource, connection):
        if connection is None:
            connection = await self.running_connection(host)
        connection.validate(resource)
        host.connection = connection

    async def resolve(self, resource):
        if not resource.get("allocation_pending"):
            return [resource]
        instance = await self._find(resource)
        return [{**resource, "instance_id": instance}] if instance else []

    async def recreate(self, host):
        # The system disk is released with its instance, so nothing outlives it.
        raise WorkspaceDiskLost("The ECS instance held the only copy")

    async def cleanup(self, resource):
        await self.destroy_workspace(resource)

    async def destroy_workspace(self, resource):
        instance = await self._find(resource)
        if instance:
            await run_blocking(EcsClient(self.call(resource)).delete, instance)
            async with asyncio.timeout(120):
                while await self._find(resource):  # noqa: ASYNC110
                    await asyncio.sleep(3)

    async def destroy_resource(self, resource_id, *, pool="runtime"):
        await self.destroy_workspace({"resource_id": resource_id})

    async def resource_absent(self, resource_id, *, pool="runtime"):
        return await self._find({"resource_id": resource_id}) is None

    async def snapshot(self, host):
        raise ValueError("ECS computers keep their files on their own disk")

    async def renew(self, host):
        return None

    async def aclose(self):
        return None

    # --- provisioning hooks ----------------------------------------------------------
    async def run_layers(self, host, argv, *, stdin=None, timeout=120.0):
        text = stdin.decode() if isinstance(stdin, bytes) else (stdin or "")
        sid = host.resource["desktop_sid"]
        if list(argv) == ["host-enrollment"]:
            command = f"{POWERSHELL} -File '{WIN32}\\enroll-host.ps1'"
        else:
            words = " ".join("'" + str(arg).replace("'", "''") + "'" for arg in argv)
            command = f"& '{DATA}\\tools\\node\\node.exe' '{DATA}\\agent\\layers\\run.mjs' {words}"
        script = f"$env:PUPPYONE_HOST_USER_SID='{sid}'\n" + with_stdin(text, command)
        if list(argv) == ["host-enrollment"]:
            # The Host's logon task ended while it had nothing to enroll with.
            script += "Start-ScheduledTask -TaskName PuppyOneCloudHost\n"
        remote = Remote(self.call(host.resource), host.resource["instance_id"])
        try:
            return await run_blocking(remote.run, script, timeout=max(30, int(timeout)))
        except StageFailed as exc:
            raise WorkerDisconnected(str(exc)) from None

    @asynccontextmanager
    async def install_network(self, host, domains=()):
        yield

    async def is_desktop_installed(self, host):
        return True

    async def ensure_desktop_installed(self, host):
        return False

    async def ensure_npm_installed(self, host):
        return False

    # --- transport: always the reverse tunnel ----------------------------------------
    async def _tunnel_only(self, *args, **kwargs):
        raise WorkerDisconnected("ECS computers are reached through the reverse tunnel")

    open_channel = open_service = open_stream = send = _tunnel_only

    async def disconnect(self, host):
        return None

    async def close_channel(self, host):
        return None
