"""Registration → real PostgreSQL → worker → in-memory APNs, with two phones.

Only the Supabase REST transport and external providers are replaced. The
fixture creates a private, migrated PostgreSQL cluster, not a hosted database.
"""

import json
import time
from uuid import uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.config import settings
from src.platform.auth.dependencies import get_current_user
from src.platform.auth.models import CurrentUser
from src.platform.hosts.push_delivery import PushDelivery
from src.platform.hosts.push_worker import dispatch_batch
from src.platform.hosts.repository import HOST_COMMANDS
from src.platform.hosts.router import get_host_service, router
from src.platform.hosts.service import HostService
from tests.platform.hosts.unit.test_mobile_push import LOGIN, OWNER, PATH, TOKEN, signed


class LocalRPC:
    def __init__(self, database):
        self.db = database

    def command(self, name, **params):
        assert name in HOST_COMMANDS
        args = []
        for key, value in params.items():
            assert key.isidentifier()
            encoded = json.dumps(value) if isinstance(value, dict) else str(value)
            args.append(f"{key}=>'{encoded.replace(chr(39), chr(39) * 2)}'")
        return json.loads(self.db.sql(f"SET ROLE service_role; SELECT coalesce(to_jsonb(public.{name}({','.join(args)})), 'null'::jsonb);"))


@pytest.mark.asyncio
async def test_two_installations_replay_logout_and_renewal(database, monkeypatch, tmp_path):
    key = tmp_path / "key"
    key.write_bytes(ec.generate_private_key(ec.SECP256R1()).private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
    for name, value in dict(HOST_DEVICES_ENABLED=True, MOBILE_PUSH_ENABLED=True,
                            MOBILE_PUSH_KEYS=Fernet.generate_key().decode(), MOBILE_PUSH_APNS_KEY_FILE=str(key),
                            MOBILE_PUSH_APNS_KEY_ID="fixture", MOBILE_PUSH_APNS_TEAM_ID="test",
                            MOBILE_PUSH_APNS_SANDBOX=False, MOBILE_PUSH_FCM_CREDENTIALS_FILE="").items():
        monkeypatch.setattr(settings, name, value)
    device, folder = uuid4(), uuid4()
    database.sql(f"""
        CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid,not_after timestamptz);
        INSERT INTO auth.users(id) VALUES ('{OWNER}');
        INSERT INTO auth.sessions VALUES ('{LOGIN}','{OWNER}',NULL);
        INSERT INTO host_devices(id,owner_user_id,public_key,display_name,platform)
          VALUES ('{device}','{OWNER}',decode(repeat('ac',32),'hex'),'Mac','darwin');
        INSERT INTO host_folders(id,device_id,display_name,capabilities)
          VALUES ('{folder}','{device}','Notes','{{folder.read,folder.write,folder.agent}}');
    """)
    rpc = LocalRPC(database)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_current_user] = lambda: CurrentUser(user_id=OWNER, role="authenticated", session_id=LOGIN)
    app.dependency_overrides[get_host_service] = lambda: HostService(rpc)
    sent = []

    def provider(request):
        sent.append(request.url.path)
        assert b"session-private" not in request.content
        return httpx.Response(200)

    adapter = PushDelivery(settings, httpx.MockTransport(provider))
    try:
        with TestClient(app) as client:
            second = "cd" * 32
            for body in (signed(), signed(seed=8, token=second)):
                assert client.put(PATH, json=body).status_code == 204
            assert database.sql("SELECT count(*) FROM host_mobile_push_targets;") == "2"
            report = f"""SET ROLE service_role; SELECT host_session_status_report('{OWNER}', '{device}', '{folder}',
                'session-private', 'needs_approval', 1, 1, now());"""
            database.sql(report)
            database.sql(report)
            assert database.sql("SELECT count(*) FROM host_mobile_push_outbox;") == "2"
            assert client.put(PATH, json=signed(approvals=False)).status_code == 204
            assert client.put(PATH, json=signed(seed=8, token=second, revision=time.time_ns() // 1000)).status_code == 204
            assert await dispatch_batch(rpc, adapter) == 1
            assert sent == [f"/3/device/{second}"] and TOKEN not in str(sent)
            database.sql(report)
            assert await dispatch_batch(rpc, adapter) == 0
    finally:
        await adapter.close()
