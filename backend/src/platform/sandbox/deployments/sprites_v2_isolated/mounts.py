"""Grant and verify an isolated executor's workspace before allowing writes."""

import asyncio
from contextlib import suppress

from ...errors import WorkspaceUnavailable
from ...sharing import WorkspaceLink, require_link_affinity


async def mount_workspace(
    host_row, agent_row, *, agent_host, channel_factory, protocol, validate_runtime
):
    require_link_affinity(host_row, agent_row)
    project_host = channel_factory(host_row)
    owned_agent = agent_host is None
    agent_channel = agent_host or channel_factory(agent_row)
    grant_id = None
    key_submitted = False
    mount_submitted = False
    try:
        await project_host.connect()
        host_cap = await project_host.control("capabilities")
        if (
            type(host_cap.get("host_export")) is not int
            or host_cap["host_export"] != 1
            or "combined_host" in host_cap
        ):
            raise WorkspaceUnavailable("workbench_host_export_unsupported", retryable=False)

        link = WorkspaceLink.for_host(project_host.runtime, host_row)
        export_info = await project_host.control("host-export-start", link.start_params(protocol))

        if (
            export_info.get("protocol") != protocol
            or export_info.get("transport", link.transport) != link.transport
        ):
            raise WorkspaceUnavailable("workbench_host_export_unsupported", retryable=False)
        if owned_agent:
            await agent_channel.connect()
        agent_cap = await agent_channel.control("capabilities")
        validate_runtime(agent_cap.get("runtime"))
        if (
            type(agent_cap.get("host_export")) is not int
            or agent_cap["host_export"] != 1
            or "combined_host" in agent_cap
        ):
            raise WorkspaceUnavailable("workbench_host_export_unsupported", retryable=False)

        client_key = await agent_channel.control("host-export-client-key")
        grant_id = await link.grant(agent_row["id"], agent_channel.resource)
        grant_payload = {
            "agent_id": agent_row["id"],
            "public_key": client_key["public_key"],
            "protocol": export_info["protocol"],
            "transport": link.transport,
        }
        key_submitted = True
        await project_host.control("host-export-grant", grant_payload)

        target_host, target_port = link.address()
        mount_payload = {
            "protocol": export_info["protocol"],
            "host_ip": target_host,
            "port": target_port,
            "host_public_key": export_info["host_public_key"],
            "export_path": export_info["export_path"],
            "target_ref": "refs/heads/workspace",
        }
        mount_payload["transport"] = link.transport
        mount_submitted = True
        mount_info = await agent_channel.control("host-export-mount", mount_payload)
        expected = {"nfs_ganesha": "nfs4", "sshfs": "fuse.sshfs"}.get(protocol)
        if (
            not expected
            or mount_info.get("mounted") is not True
            or mount_info.get("fstype") != expected
            or mount_info.get("protocol", protocol) != protocol
        ):
            raise WorkspaceUnavailable("workbench_mount_unverified", retryable=False)
        receipt = {
            "host_workbench_id": host_row["id"],
            "host_generation": host_row["generation"],
            "host_compute_epoch": host_row.get("compute_epoch"),
            "protocol": export_info["protocol"],
            "host_ip": target_host,
            "transport": link.transport,
            "port": target_port,
            "grant_id": grant_id,
            "fstype": mount_info.get("fstype"),
            "reused": bool(mount_info.get("reused")),
        }
        if (
            agent_row.get("workbench_kind") == "personal_agent"
            and mount_info.get("host_bootstrap") == 1
        ):
            receipt["host_bootstrap"] = 1
        return receipt
    except (Exception, asyncio.CancelledError):
        # A failed mount has no durable receipt for the normal revoke path.
        if mount_submitted:
            with suppress(Exception):
                async with asyncio.timeout(10):
                    await agent_channel.control("host-export-unmount")
        if grant_id:
            with suppress(Exception):
                async with asyncio.timeout(10):
                    await link.revoke(grant_id)
        if key_submitted:
            with suppress(Exception):
                async with asyncio.timeout(10):
                    await project_host.control(
                        "host-export-revoke", {"agent_id": agent_row["id"], "protocol": protocol}
                    )
        raise
    finally:
        try:
            await project_host.close()
        finally:
            if owned_agent:
                await agent_channel.close()
