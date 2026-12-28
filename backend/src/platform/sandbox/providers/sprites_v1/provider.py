from __future__ import annotations

import asyncio
import inspect
from collections.abc import Sequence
from contextlib import asynccontextmanager, suppress
from typing import Any

from src.config import settings
from src.infra.execution.runner import run_blocking
from src.platform.sandbox.errors import WorkerDisconnected
from src.platform.sandbox.port import (
    RuntimeCapabilities,
    RuntimeTransition,
    resource_identity,
)
from src.platform.sandbox.provisioning import (
    create_layer_ids,
    initial_plan_for_features,
    is_layered_resource,
    reconcile,
    required_network_domains,
    summarize_receipts,
)
from src.shared_types.compute_target import TARGETS

from ...identity import BUNDLE
from ...integrations.sprites.client import SpritesApiClient
from ...integrations.sprites.naming import sprite_labels
from ...integrations.sprites.policy import (
    POLICY_INSTALL,
    POLICY_OPEN,
    apply_initial_policy,
    rules_for_install_domains,
    select_policy_profile,
    task_internet_mode,
    update_policy,
)
from ...integrations.sprites.runtime import CONTROL_SCRIPT, SpriteRuntime
from ...integrations.sprites.services import (
    FILES_SERVICE,
    NODE_BIN,
    service_is_running,
    service_is_stopped,
)
from ...integrations.sprites.streams import SUPPORTED_STREAMS
from . import bootstrap
from .api import (
    SpritesV1Api,
    load_legacy_bundle,
    resolved_v1_bundle_path,
    resolved_v1_bundle_sha256,
)
from .services import build_v1_files_service

LAYERS_RUN_SCRIPT = "/opt/puppyone-agent/layers/run.mjs"
_DESKTOP_INSTALL_LOCKS: dict[str, asyncio.Lock] = {}


def _desktop_lock_for(name: str) -> asyncio.Lock:
    lock = _DESKTOP_INSTALL_LOCKS.get(name)
    if lock is None:
        lock = asyncio.Lock()
        _DESKTOP_INSTALL_LOCKS[name] = lock
    return lock


class SpritesV1Provider(SpriteRuntime):
    name = "sprites_v1"
    generation = "v1"
    backend = "sprites_1"
    sudo = True
    capabilities = RuntimeCapabilities(
        recovery_backend=None,
        file_retention="provider-filesystem",
        preserves_processes=False,
        streams=SUPPORTED_STREAMS,
        platforms=frozenset({"linux"}),
        topology=TARGETS[name].topology,
        host_export_transport=TARGETS[name].export,
        billing_unit="second",
        pause_keeps_memory=False,
        auto_sleep=True,
        keep_awake="in_machine",
        custom_images=False,
        provisioning_hooks=True,
        in_place_upgrade=False,
    )

    def __init__(self, *, api_client=None, v1=None, exec_client=None, rate_limiter=None):
        api = v1 or SpritesV1Api(
            api_client or SpritesApiClient(settings.sprites_token(self.name), api_version="")
        )
        super().__init__(api, exec_client, rate_limiter)

    def artifact(self, image: str) -> str:
        digest = resolved_v1_bundle_sha256()
        return f"sha256:{digest}" if digest else ""

    def validate_image(self, artifact, resource):
        if not BUNDLE.fullmatch(artifact or ""):
            raise ValueError("Sprites v1 requires a pinned worker bundle digest (sha256:...)")
        if not resource and not resolved_v1_bundle_path():
            raise ValueError("Sprites v1 worker bundle is not configured")

    async def preflight(self, artifact: str) -> None:
        self.validate(artifact)
        await run_blocking(load_legacy_bundle, artifact)
        await self.api.list_sprites(max_results=1)

    @staticmethod
    def workbench_mount_env(*, host_workbench_id=None, **kwargs):
        if host_workbench_id:
            raise ValueError("Sprites v1 only supports single-host workspaces")
        return {"PUPPYONE_PERSIST_HOME": "1", "PUPPYONE_SPRITES_API_VERSION": "v1"}

    async def renew(self, host: Any) -> None:
        await self._control_v1(host, "hold")

    async def _prepare_stream(self, host: Any, service: str) -> None:
        if service in {"screen", "screen_signal"}:
            await self.ensure_desktop_installed(host)

    async def _control_v1(self, host: Any, action: str) -> str:
        return await self._exec_root(
            host.resource,
            "python3",
            CONTROL_SCRIPT,
            action,
            host.artifact,
        )

    async def run_layers(
        self,
        host: Any,
        argv: Sequence[str],
        *,
        stdin: str | bytes | None = None,
        timeout: float = 120.0,
    ) -> str:
        """Execute ``/opt/puppyone-agent/layers/run.mjs`` as root inside a Sprites 1.0 VM."""
        data = stdin.encode("utf-8") if isinstance(stdin, str) else (stdin or b"")
        return await self._exec_root(
            host.resource,
            NODE_BIN,
            LAYERS_RUN_SCRIPT,
            *argv,
            data=data,
            timeout=timeout,
        )

    @asynccontextmanager
    async def install_network(self, host: Any, domains: Sequence[str] = ()):
        """Temporarily allow ``domains`` during layer install when egress is restricted."""
        name = self._name(host.resource)
        policy_profile = select_policy_profile(host, api_version="v1")
        if policy_profile == POLICY_OPEN or not domains:
            yield
            return
        await self.api.set_network_policy(name, rules_for_install_domains(domains))
        try:
            yield
        finally:
            with suppress(Exception):
                await update_policy(self.api, name, policy_profile)

    async def _allocate(self, host: Any) -> None:
        if host.resource.get("host_workbench_id") or getattr(host, "host_workbench_id", None):
            raise ValueError(
                "Sprites v1 runs in single-host mode; upgrade to Sprites v2 for host-export"
            )
        name = self._name(host.resource)
        workbench_kind = getattr(host, "workbench_kind", None) or host.resource.get(
            "workbench_kind", "project_host"
        )
        host.resource["workbench_kind"] = workbench_kind
        bundle = await run_blocking(load_legacy_bundle, host.artifact)

        row = await self.inspect(host.resource, missing=True)
        if row is None:
            await self.rate_limiter.acquire()
            labels = sprite_labels(host.resource, workbench_kind=workbench_kind)
            payload: dict[str, Any] = {
                "name": name,
                "labels": labels,
                "url_settings": {"auth": "sprite"},
            }
            with suppress(FileExistsError):
                await self.api.create_sprite(payload)
            row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Created Sprite could not be inspected")
        host.resource["sprites_id"] = row["id"]

        policy_profile = select_policy_profile(host, api_version="v1")
        command, preamble = bootstrap.invocation(inspect.getsource(bootstrap), host.artifact)
        await self._exec_root(
            host.resource,
            *command,
            data=preamble + bundle,
            timeout=300.0,
        )

        # Write allocation-time plan (background layers start `pending`) and ensure
        # `when=create` layers (`system-base`, `computer-use`) before starting files service.
        init_plan = initial_plan_for_features(getattr(host, "sandbox_features", ()) or ())
        create_ids = create_layer_ids(init_plan)
        if policy_profile != POLICY_OPEN and not required_network_domains(create_ids):
            await apply_initial_policy(self.api, name, policy_profile)
        status_payload = await reconcile.ensure(host, self, create_ids, plan=init_plan)
        host.resource["provisioning"] = "layers"
        host.resource["layers"] = summarize_receipts(status_payload)

        definition = build_v1_files_service(
            host,
            internet_mode=task_internet_mode(policy_profile),
        )
        await self.api.put_service(name, FILES_SERVICE, definition)
        await self._start(host, _reconcile_layers=False)
        host.resource["allocation_pending"] = False

    async def _start(self, host: Any, *, _reconcile_layers: bool = True) -> None:
        self.validate(host.artifact, host.resource)
        name = self._name(host.resource)
        row = await self.inspect(host.resource)
        if row is None:
            raise WorkerDisconnected("Sprite no longer exists")
        service = await self.api.get_service(name, FILES_SERVICE, missing=True)
        if not service_is_running(service):
            await self.api.start_service(name, FILES_SERVICE)
        # Waits for boot-specific readiness marker and renews a 5m hold via sealed api.sock.
        await self._control_v1(host, "hold")
        host.attached = True
        if _reconcile_layers and is_layered_resource(host.resource):
            status_payload = await reconcile.read(host, self)
            init_plan = initial_plan_for_features(getattr(host, "sandbox_features", ()) or ())
            expected_create = create_layer_ids(init_plan)
            layers_map = status_payload.get("layers") or {}
            missing_create = [
                layer_id
                for layer_id in expected_create
                if (layers_map.get(layer_id) or {}).get("state") not in {"ready", "outdated"}
            ]
            if missing_create:
                status_payload = await reconcile.ensure(host, self, missing_create)
            host.resource["layers"] = summarize_receipts(status_payload)

    async def is_desktop_installed(self, host: Any) -> bool:
        """Fast check for on-demand Desktop readiness (always True on Sprites 2 OCI)."""
        self._check_resource(host.resource)
        if is_layered_resource(host.resource):
            try:
                status_payload = await reconcile.read(host, self)
            except Exception:
                return False
            return (status_payload.get("layers") or {}).get("desktop", {}).get("state") == "ready"
        try:
            await self._exec_root(
                host.resource,
                "test",
                "-f",
                bootstrap.DESKTOP_MARKER,
                timeout=15.0,
            )
            return True
        except WorkerDisconnected:
            return False

    async def ensure_desktop_installed(self, host: Any) -> bool:
        """Install TigerVNC + XFCE4 + non-snap Chrome once on Sprites 1.0; no-op on v2.

        Returns True if installation ran, False if already installed (or v2).
        """
        self._check_resource(host.resource)
        name = self._name(host.resource)
        async with _desktop_lock_for(name):
            if await self.is_desktop_installed(host):
                return False
            if is_layered_resource(host.resource):
                await reconcile.ensure(host, self, ["desktop"])
                return True
            policy_profile = select_policy_profile(host, api_version="v1")
            if policy_profile != POLICY_OPEN:
                await update_policy(self.api, name, POLICY_INSTALL)
            try:
                await self._exec_root(
                    host.resource,
                    "/bin/sh",
                    bootstrap.DESKTOP_INSTALL_SCRIPT,
                    timeout=420.0,
                )
            finally:
                if policy_profile != POLICY_OPEN:
                    with suppress(Exception):
                        await update_policy(self.api, name, policy_profile)
            return True

    async def ensure_npm_installed(self, host: Any) -> bool:
        """Ensure ``/usr/local/bin/npm`` (and ``npx``) exist on Sprites 1.0 VMs for BYO CLI installs.

        Newly bootstrapped v1 Sprites get these shims during ``bootstrap.install()``;
        this idempotent fast-path also repairs already-provisioned v1 Sprites in-place
        (~100ms when already present, ~200ms when wrapping Sprites' preinstalled NVM npm).
        No-op on Sprites 2 OCI images.
        """
        self._check_resource(host.resource)
        script = (
            "if [ -x /usr/local/bin/npm ] || command -v npm >/dev/null 2>&1; then exit 0; fi; "
            "NVM_BIN=$(ls -d /.sprite/languages/node/nvm/versions/node/v*/bin 2>/dev/null "
            "| sort -V | tail -n 1); "
            'if [ -n "$NVM_BIN" ] && [ -x "$NVM_BIN/node" ] '
            '&& [ -f "$NVM_BIN/../lib/node_modules/npm/bin/npm-cli.js" ]; then '
            'printf \'#!/bin/sh\\nexec "%s/node" "%s/../lib/node_modules/npm/bin/npm-cli.js" "$@"\\n\' '
            '"$NVM_BIN" "$NVM_BIN" > /usr/local/bin/npm; '
            "chmod 755 /usr/local/bin/npm; "
            'if [ -f "$NVM_BIN/../lib/node_modules/npm/bin/npx-cli.js" ] '
            "&& [ ! -e /usr/local/bin/npx ]; then "
            'printf \'#!/bin/sh\\nexec "%s/node" "%s/../lib/node_modules/npm/bin/npx-cli.js" "$@"\\n\' '
            '"$NVM_BIN" "$NVM_BIN" > /usr/local/bin/npx; '
            "chmod 755 /usr/local/bin/npx; "
            "fi; exit 0; fi; "
            "DEBIAN_FRONTEND=noninteractive apt-get update -qq "
            "&& DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends npm"
        )
        await self._exec_root(
            host.resource,
            "/bin/sh",
            "-c",
            script,
            timeout=120.0,
        )
        return True

    async def pause_resource(self, host: Any) -> RuntimeTransition:
        name = self._name(host.resource)
        await self.inspect(host.resource)
        await self._control_v1(host, "release")

        files_svc = await self.api.get_service(name, FILES_SERVICE, missing=True)
        if files_svc is not None and not service_is_stopped(files_svc):
            try:
                await self.api.stop_service(name, FILES_SERVICE)
            except FileExistsError:
                refreshed = await self.api.get_service(name, FILES_SERVICE, missing=True)
                if not service_is_stopped(refreshed):
                    raise WorkerDisconnected("Sprites file service did not stop") from None

        for session in await self.api.list_exec_sessions(name):
            session_id = session.get("id") or session.get("session_id")
            if session_id:
                await self.api.kill_exec_session(name, str(session_id))

        async with asyncio.timeout(120):
            while True:
                row = await self.inspect(host.resource)
                if row and (
                    row.get("status") in {"warm", "suspended"}
                    or (row.get("status") == "cold" and row.get("last_running_at"))
                ):
                    break
                await asyncio.sleep(1)

        return RuntimeTransition(resource_identity(host.resource), True, False)
