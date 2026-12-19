"""Two registered devices, zero folders. API → dedicated gateway → online Host."""

import asyncio
import base64
import json
import time
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import websockets
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from src.config import settings
from src.infra.supabase import dependencies
from src.infra.supabase.client import SupabaseClient
from src.platform.entitlements.models import (
    REQUIRED_ENTITLEMENT_FEATURES,
    REQUIRED_ENTITLEMENT_LIMITS,
)
from src.platform.hosts.connection_auth import device_request_message, proof_message
from src.platform.workspace import repository as workbenches
from src.platform.workspace.screen import ice
from tests.platform.hosts.native.support import caller_headers, client_registration


@pytest.mark.asyncio
@pytest.mark.parametrize("client_only", [False, True])
async def test_no_path_screen_relay_and_revocation(
    deployed, repository, database, monkeypatch, client_only
):
    owner, address = deployed["owner"], deployed["api"]
    monkeypatch.setattr(workbenches, "get_supabase_client", lambda: repository.client)
    monkeypatch.setattr(settings, "ENTITLEMENTS_MODE", "db")
    monkeypatch.setattr(dependencies, "get_supabase_client", lambda: repository.client)
    monkeypatch.setattr(SupabaseClient, "get_client", lambda self: repository.client)
    org = str(uuid4())
    payload = json.dumps(
        {
            "features": dict.fromkeys(REQUIRED_ENTITLEMENT_FEATURES, True),
            "limits": dict.fromkeys(REQUIRED_ENTITLEMENT_LIMITS, 1),
            "allow": {"access_surface_kinds": "*"},
        }
    )
    database.sql(f"""
        INSERT INTO public.organizations(id,name,slug,type,created_by)
        VALUES ('{org}','Screen','{org}','team','{owner}');
        INSERT INTO public.org_members(org_id,user_id,role) VALUES ('{org}','{owner}','owner');
        INSERT INTO public.organization_entitlements(org_id, plan_id, status, source, entitlements,
            seat_quantity, catalog_version, source_revision, effective_at, current_period_end, payload_hash)
        VALUES ('{org}','free','free','puppypay','{payload}',1,'screen-test',1,now(),
            now() + interval '1 day',repeat('a',64));
    """)
    monkeypatch.setattr(
        ice, "resolve_ice_servers", AsyncMock(return_value=[{"urls": ["stun:localhost:3478"]}])
    )

    def sign(key, data):
        return base64.b64encode(key.sign(data)).decode()

    async with httpx.AsyncClient(base_url=f"http://{address}/api/v1", trust_env=False) as http:

        async def register(name, platform):
            key = Ed25519PrivateKey.generate()
            public = base64.b64encode(key.public_key().public_bytes_raw()).decode()
            row = await http.post(
                "/hosts/devices", json={"name": name, "platform": platform, "public_key": public}
            )
            row.raise_for_status()
            return row.json()["device_id"], key

        target, key = await register("CNM", "win32")
        if client_only:
            client_key = Ed25519PrivateKey.generate()
            result = await http.post("/hosts/clients", json=client_registration(client_key, owner))
            result.raise_for_status()
            caller = "client:" + result.json()["client_id"]
            catalog = (await http.get("/hosts")).json()
            assert [d["id"] for d in catalog["devices"]] == [target]
        else:
            caller, client_key = await register("Mac", "darwin")
        timestamp = int(time.time())
        challenge = (
            await http.post(
                f"/hosts/devices/{target}/device-challenge",
                json={
                    "owner": owner,
                    "timestamp": timestamp,
                    "signature": sign(key, device_request_message(owner, target, timestamp)),
                },
            )
        ).json()
        base = f"ws://{address}/api/v1/hosts/devices/{target}"
        async with asyncio.timeout(15), websockets.connect(f"{base}/connect", proxy=None) as host:
            proof = proof_message(
                owner, target, challenge["challenge_id"], challenge["epoch"], challenge["nonce"]
            )
            await host.send(
                json.dumps(
                    {
                        "owner": owner,
                        "protocol": 1,
                        "boot_id": str(uuid4()),
                        "app_version": "1.4.0",
                        "signature": sign(key, proof),
                        **{k: challenge[k] for k in ("challenge_id", "epoch", "nonce")},
                    }
                )
            )
            assert json.loads(await host.recv())["type"] == "ready"
            headers = caller_headers(owner, caller, client_key, "screen", target)
            headers["Authorization"] = "Bearer owner-token"
            async with websockets.connect(
                f"{base}/screen", additional_headers=headers, proxy=None
            ) as unpaid:
                assert json.loads(await unpaid.recv()) == {
                    "type": "error",
                    "code": "desktop_plan_required",
                }
            database.sql(f"""
                UPDATE public.organization_entitlements SET plan_id='team_v2', status='active',
                    source_revision=2 WHERE org_id='{org}';
            """)
            headers = caller_headers(owner, caller, client_key, "screen", target)
            headers["Authorization"] = "Bearer owner-token"
            async with websockets.connect(
                f"{base}/screen", additional_headers=headers, proxy=None
            ) as viewer:
                probe = json.loads(await host.recv())
                assert probe["type"] == "screen" and probe["data"]["type"] == "probe"

                async def reply(kind, **kw):
                    await host.send(json.dumps({**probe, "data": {"type": kind, **kw}}))

                await reply("displays", displays=[{"id": "one"}], control=False)
                caps = json.loads(await viewer.recv())
                await viewer.send(
                    json.dumps(
                        {
                            "type": "select",
                            "display": "one",
                            "control": False,
                            "ticket": caps["ticket"],
                        }
                    )
                )
                opening = json.loads(await host.recv())["data"]
                assert opening["type"] == "open" and not opening["control"]
                await reply("opened")
                assert json.loads(await viewer.recv())["ice_servers"] == opening["ice_servers"]
                await viewer.send(json.dumps({"type": "offer", "sdp": "v=0"}))
                assert json.loads(await host.recv())["data"] == {"type": "offer", "sdp": "v=0"}
                await reply("answer", sdp="v=0")
                assert json.loads(await viewer.recv())["type"] == "answer"
                if client_only:
                    client_id = caller.removeprefix("client:")
                    removal = caller_headers(owner, caller, client_key, "revoke-client", client_id)
                    assert (await http.delete(f"/hosts/clients/{client_id}", headers=removal)).json()["revoked"]
                else:
                    assert (await http.delete(f"/hosts/devices/{caller}")).json()["revoked"]
                assert json.loads(await host.recv())["data"]["type"] == "close"
                with pytest.raises(websockets.exceptions.ConnectionClosed):
                    await viewer.recv()
                await host.send('{"type":"heartbeat"}')
                assert json.loads(await host.recv())["type"] == "heartbeat_ack"
