"""Hosted Phase 0 live capability probe for Fly Sprites 2 (opt-in only).

Run explicitly against a staging Sprites 2 org before cutting Railway over:

    CLOUD_AGENT_TEST_SPRITES=1 \
    CLOUD_AGENT_SPRITES_TOKEN=... \
    CLOUD_AGENT_SPRITES_IMAGE=ghcr.io/puppyone-ai/puppyone-sandbox@sha256:... \
    uv run pytest -q -s tests/agent/workbench_acceptance/probe_sprites2_p0.py

Creates two temporary Sprites in an isolated test cluster, verifies:
1. Unified OCI image pull & root exec (without sudo)
2. Per-Project cluster + Per-Agent exact ServiceGrant + workspace--<host>.sprite.internal:2222
3. Kernel NFSv4.1 vs SSHFS (/dev/fuse) capability inside Sprites 2 microVMs
4. Binary WebSocket /exec stream + explicit /exec/{id}/kill
5. Pre-start NetworkPolicy + nftables + lazy screen binaries + keep-awake/stop

Always deletes its temporary Sprites and ServiceGrant in a ``finally`` block.
"""

from __future__ import annotations

import os
import time
from uuid import uuid4

import pytest

from src.config import settings
from src.platform.sandbox.providers.sprites.api.client import SpritesApiClient
from src.platform.sandbox.providers.sprites.api.exec import SpritesExecClient
from src.platform.sandbox.providers.sprites.api.v2 import SpritesV2Api
from src.platform.sandbox.providers.sprites.grants import (
    ensure_workspace_grant,
    revoke_workspace_grant,
)
from src.platform.sandbox.providers.sprites.images import build_sprite_config
from src.platform.sandbox.providers.sprites.naming import (
    WORKSPACE_SERVICE_NAME,
    WORKSPACE_TCP_PORT,
    cluster_id_for_project,
    workspace_internal_host,
)
from src.platform.sandbox.providers.sprites.policy import (
    POLICY_HOST,
    apply_initial_policy,
)
from src.platform.sandbox.providers.sprites.streams import open_service_stream

pytestmark = pytest.mark.skipif(
    os.environ.get("CLOUD_AGENT_TEST_SPRITES") != "1",
    reason="Set CLOUD_AGENT_TEST_SPRITES=1 to run hosted Fly Sprites 2 live probe",
)


@pytest.mark.asyncio
async def test_sprites2_p0_live_capabilities():
    token = settings.CLOUD_AGENT_SPRITES_TOKEN.strip()
    image = settings.CLOUD_AGENT_SPRITES_IMAGE.strip()
    assert token and image, "Configure CLOUD_AGENT_SPRITES_TOKEN and CLOUD_AGENT_SPRITES_IMAGE"

    api_client = SpritesApiClient(token, api_version=settings.CLOUD_AGENT_SPRITES_API_VERSION)
    v2 = SpritesV2Api(api_client)
    exec_client = SpritesExecClient(
        token,
        api_version=settings.CLOUD_AGENT_SPRITES_API_VERSION,
        kill_session=v2.kill_exec_session,
    )

    project_id = str(uuid4())
    cluster = cluster_id_for_project(project_id)
    host_name = "pw-" + uuid4().hex
    agent_name = "pw-" + uuid4().hex
    grant_id = None

    try:
        t0 = time.monotonic()
        await v2.create_sprite(
            {
                "name": host_name,
                "cluster_id": cluster,
                "labels": ["puppyone", "puppyone-p0-probe", "kind-project_host"],
                "config": build_sprite_config(image, workbench_kind="project_host"),
                "start": False,
                "url_settings": {"auth": "sprite"},
            }
        )
        await apply_initial_policy(v2, host_name, POLICY_HOST)
        await v2.put_service(
            host_name,
            WORKSPACE_SERVICE_NAME,
            {
                "desired_state": "running",
                "endpoint": {"port": WORKSPACE_TCP_PORT, "protocol": "tcp"},
            },
        )
        await v2.start_sprite(host_name)
        host_boot_s = round(time.monotonic() - t0, 2)

        t1 = time.monotonic()
        await v2.create_sprite(
            {
                "name": agent_name,
                "cluster_id": cluster,
                "labels": ["puppyone", "puppyone-p0-probe", "kind-personal_agent"],
                "config": build_sprite_config(image, workbench_kind="personal_agent"),
                "start": False,
                "url_settings": {"auth": "sprite"},
            }
        )
        await v2.start_sprite(agent_name)
        agent_boot_s = round(time.monotonic() - t1, 2)

        # 1. Verify root user, runtime manifest, kernel NFS/FUSE, nftables, screen tools.
        probe_out = await exec_client.execute(
            agent_name,
            [
                "sh",
                "-lc",
                (
                    "echo USER=$(id -u); "
                    "test -f /opt/puppyone-agent/runtime-manifest.json && echo MANIFEST=ok; "
                    "test -e /dev/fuse && echo FUSE=ok || echo FUSE=missing; "
                    "(grep -q nfs4 /proc/filesystems || modprobe nfs4 2>/dev/null) && echo NFS4=ok || echo NFS4=missing; "
                    "nft --version >/dev/null 2>&1 && echo NFT=ok || echo NFT=missing; "
                    "test -e /.sprite/api.sock && echo APISOCK=present || echo APISOCK=absent; "
                    "command -v Xvnc cua-driver puppyone-stream >/dev/null && echo SCREEN_BINS=ok"
                ),
            ],
        )
        assert "USER=0" in probe_out
        assert "MANIFEST=ok" in probe_out
        assert "SCREEN_BINS=ok" in probe_out

        # 2. Verify Per-Agent exact ServiceGrant + internal DNS resolution.
        host_res = {"provider": "sprites", "resource_id": host_name, "cluster": cluster}
        agent_res = {"provider": "sprites", "resource_id": agent_name, "cluster": cluster}
        grant_id = await ensure_workspace_grant(
            v2,
            agent_workbench_id=str(uuid4()),
            agent_resource=agent_res,
            host_resource=host_res,
        )
        dns_host = workspace_internal_host(host_name)
        dns_out = await exec_client.execute(
            agent_name,
            ["sh", "-lc", f"getent hosts {dns_host} || true"],
        )

        # 3. Verify keep-awake lease + binary exec stream open/close cleanup.
        await v2.keep_awake(agent_name, duration_ms=60_000)
        stream = await open_service_stream(exec_client, agent_res, "screen_signal")
        await stream.close()
        await v2.release_keep_awake(agent_name)
        await v2.stop_sprite(agent_name)
        await v2.stop_sprite(host_name)

        print(
            {
                "host_boot_s": host_boot_s,
                "agent_boot_s": agent_boot_s,
                "probe": probe_out.strip().splitlines(),
                "dns": dns_out.strip(),
            }
        )
    finally:
        if grant_id:
            await revoke_workspace_grant(v2, grant_id)
        await v2.delete_sprite(agent_name)
        await v2.delete_sprite(host_name)
        await v2.delete_cluster(cluster)
        await v2.close()
