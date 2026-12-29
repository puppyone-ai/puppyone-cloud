"""Release upgrade rehearsal for the device-host migrations on real PostgreSQL 17.

The database is built exactly as the accepted release (origin/qubits) leaves
it, filled with data, and only then upgraded with this branch's host
migrations. They are additive: nothing that existed changes, and the new
objects work and stay service-only.
"""

import importlib.util
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[5]
LAST_ACCEPTED = "20261105090000_workspace_state_exits.sql"
HOST_MIGRATIONS = ["20261105120000_expand_device_hosts.sql", "20261106100000_expand_host_execution.sql",
                   "20261107090000_expand_host_device_challenge.sql", "20261107100000_expand_host_tunnels.sql",
                   "20261107110000_expand_host_connection_records.sql"]
OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
STRANGER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"


def native():
    spec = importlib.util.spec_from_file_location("host_upgrade_postgres", ROOT / "scripts/testing/native_postgres.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def psql(url, statement):
    result = subprocess.run(["psql", url, "-X", "-qAt", "-v", "ON_ERROR_STOP=1"], input=statement,
                            capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


SNAPSHOT = """
SELECT string_agg(format('%s.%s=%s', table_schema, table_name,
  (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name),
   false, true, '')))[1]::text), ',' ORDER BY table_schema, table_name)
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema IN ('public', 'auth') AND table_name NOT LIKE 'host\\_%';
"""


def test_host_migrations_upgrade_the_accepted_release_without_touching_existing_data():
    module = native()
    current = sorted(path.name for path in (ROOT / "supabase/migrations").glob("*.sql"))
    # Pin this domain's complete upgrade interval; later independent migrations
    # have their own populated-upgrade proofs and must not invalidate this one.
    assert current[current.index(LAST_ACCEPTED) + 1:current.index(HOST_MIGRATIONS[-1]) + 1] == HOST_MIGRATIONS
    with module.native_postgres(through=LAST_ACCEPTED) as cluster:
        url = cluster["url"]
        assert cluster["migrations"][-1] == LAST_ACCEPTED
        psql(url, f"INSERT INTO auth.users(id) VALUES ('{OWNER}'), ('{STRANGER}');")
        before_schema = psql(url, "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace "
                                  "WHERE n.nspname='public' AND p.proname NOT LIKE 'host\\_%';")
        before_rows = psql(url, SNAPSHOT)
        assert psql(url, "SELECT to_regclass('public.host_devices') IS NULL;") == "t"

        for name in HOST_MIGRATIONS:
            psql(url, module.product_migration_sql(ROOT / "supabase/migrations" / name))

        # Additive: no existing table's rows and no existing function changed.
        assert psql(url, SNAPSHOT) == before_rows
        assert psql(url, "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace "
                         "WHERE n.nspname='public' AND p.proname NOT LIKE 'host\\_%';") == before_schema
        # Every host RPC is callable by the service role only.
        privileges = psql(url, """
          SELECT string_agg(DISTINCT format('%s:%s%s%s', p.proname,
            has_function_privilege('anon', p.oid, 'EXECUTE')::int,
            has_function_privilege('authenticated', p.oid, 'EXECUTE')::int,
            has_function_privilege('service_role', p.oid, 'EXECUTE')::int), ',')
          FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.proname LIKE 'host\\_%' AND p.proname <> 'host_capability_for';""")
        assert privileges and all(item.endswith(":001") for item in privileges.split(",")), privileges
        assert "host_device_key:001" in privileges and "host_file_event_record:001" in privileges

        # The upgraded schema works: register, read the key back, record a tunnel.
        device = psql(url, f"SET ROLE service_role; SELECT public.host_device_register('{OWNER}', "
                           "decode(repeat('ab',32),'hex'), 'Mac', 'darwin');").splitlines()[-1]
        key = psql(url, f"SET ROLE service_role; SELECT public.host_device_key('{OWNER}', '{device}')->>'public_key';")
        assert key.splitlines()[-1] == "ab" * 32
        stranger = subprocess.run(["psql", url, "-X", "-qAt", "-v", "ON_ERROR_STOP=1"], capture_output=True, text=True,
                                  input=f"SET ROLE service_role; SELECT public.host_device_key('{STRANGER}', '{device}');")
        assert stranger.returncode != 0 and "host_access_denied" in stranger.stderr
        folder = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        psql(url, f"SET ROLE service_role; SELECT public.host_folder_register('{OWNER}', '{device}', '{folder}', "
                  "'Notes', ARRAY['folder.read']);")
        psql(url, f"SET ROLE service_role; SELECT public.host_file_event_record('{OWNER}', '{device}', '{folder}', "
                  "'tunnel', 'intended');")
        assert psql(url, "SELECT operation || ':' || outcome FROM public.host_file_events;") == "tunnel:intended"


def test_upgrading_a_machine_with_a_removed_folder_does_not_reopen_it():
    module = native()
    migration = ROOT / "supabase/migrations/20261216030000_expand_host_personal_home.sql"
    with module.native_postgres(through="20261216020000_expand_host_machine_identity.sql") as cluster:
        url = cluster["url"]
        device = "11111111-1111-4111-8111-111111111111"
        psql(url, f"""
          INSERT INTO auth.users(id) VALUES ('{OWNER}');
          INSERT INTO public.host_devices(id,owner_user_id,display_name,platform,public_key)
          VALUES ('{device}','{OWNER}','CNM','win32',decode(repeat('ab',32),'hex'));
          INSERT INTO public.host_folders(device_id,display_name,state)
          VALUES ('{device}','Home','removed');
        """)
        psql(url, module.product_migration_sql(migration))
        assert psql(url, f"""
          SET ROLE service_role;
          SELECT public.host_personal_home_register('{OWNER}','{device}',gen_random_uuid(),
              decode(repeat('ab',32),'hex'),true)->>'skipped';
        """) == "true"
        assert psql(url, f"SELECT state,personal_home FROM public.host_folders WHERE device_id='{device}'") == "removed|f"


def test_access_upgrade_preserves_history_and_retires_all_bound_logins():
    module = native()
    migration = ROOT / "supabase/migrations/20261218010000_expand_host_access_lifecycle.sql"
    with module.native_postgres(through="20261216030000_expand_host_personal_home.sql") as cluster:
        url = cluster["url"]
        mac = "11111111-1111-4111-8111-111111111111"
        win = "22222222-2222-4222-8222-222222222222"
        one = "33333333-3333-4333-8333-333333333333"
        two = "44444444-4444-4444-8444-444444444444"
        psql(url, f"""
          INSERT INTO auth.users(id) VALUES ('{OWNER}');
          INSERT INTO public.host_devices(id,owner_user_id,display_name,platform,public_key) VALUES
            ('{mac}','{OWNER}','STEVE','darwin',decode(repeat('12',32),'hex')),
            ('{win}','{OWNER}','CNM','win32',decode(repeat('34',32),'hex'));
          INSERT INTO public.host_device_sessions(device_id,owner_user_id,session_id) VALUES
            ('{win}','{OWNER}','{one}'), ('{win}','{OWNER}','{two}');
          INSERT INTO public.host_chat_record_sessions(device_id,id,owner_user_id,workspace_root,
              provider_id,title,title_source,last_state,created_at,updated_at)
            VALUES ('{win}','s1','{OWNER}','/home','provider','hello','manual','finished','2026','2026');
          INSERT INTO public.host_chat_record_events(device_id,session_id,sequence,kind,emitted_at,envelope)
            VALUES ('{win}','s1',1,'msg','2026','{{}}');
        """)
        psql(url, module.product_migration_sql(migration))
        assert psql(url, f"""
          SET ROLE service_role;
          SELECT jsonb_array_length(public.host_device_catalog('{OWNER}'));
          SELECT public.host_device_set_paused('{OWNER}','{win}',true);
          SELECT public.host_device_revoke_access('{OWNER}','{win}','{mac}',gen_random_uuid());
          SELECT jsonb_array_length(public.host_device_catalog('{OWNER}'));
        """) == "2\nt\nt\n1"
        assert psql(url, f"SELECT count(*) FROM public.host_chat_record_events WHERE device_id='{win}'") == "1"
        for session in (one, two):
            assert psql(url, f"SELECT public.host_session_retired('{OWNER}','{session}')") == "t"


def test_client_upgrade_neither_reclassifies_empty_linux_hosts_nor_revives_sessions():
    module = native()
    migration = ROOT / "supabase/migrations/20261219010000_expand_host_client_access.sql"
    with module.native_postgres(through="20261218020000_expand_host_device_identity.sql") as cluster:
        url = cluster["url"]
        login = "33333333-3333-4333-8333-333333333333"
        psql(url, f"""
          INSERT INTO auth.users(id) VALUES ('{OWNER}');
          SELECT public.host_device_register('{OWNER}',decode(repeat('12',32),'hex'),'Server','linux');
          SELECT public.host_device_revoke('{OWNER}',public.host_device_register_session(
            '{OWNER}',decode(repeat('34',32),'hex'),'Old','linux','{login}'));
        """)
        before = psql(url, f"SELECT public.host_device_catalog('{OWNER}')")
        psql(url, module.product_migration_sql(migration))
        assert psql(url, f"SELECT public.host_device_catalog('{OWNER}')") == before
        assert psql(url, f"SELECT public.host_session_retired('{OWNER}','{login}')") == "t"
        assert psql(url, f"SET ROLE service_role; SELECT public.host_client_catalog('{OWNER}')") == "[]"


def test_device_id_upgrade_keeps_the_registration_and_existing_resources():
    module = native()
    migration = ROOT / "supabase/migrations/20261218020000_expand_host_device_identity.sql"
    baseline = "20261218010000_expand_host_access_lifecycle.sql"
    with module.native_postgres(through=baseline) as cluster:
        assert cluster["migrations"] == sorted(p.name for p in migration.parent.glob("*.sql") if p.name <= baseline)
        url = cluster["url"]
        registration = "11111111-1111-4111-8111-111111111111"
        stable = "22222222-2222-4222-8222-222222222222"
        login = "33333333-3333-4333-8333-333333333333"
        psql(url, f"""
          INSERT INTO auth.users(id) VALUES ('{OWNER}');
          INSERT INTO public.host_devices(id,owner_user_id,display_name,platform,public_key)
            VALUES ('{registration}','{OWNER}','CNM','win32',decode(repeat('12',32),'hex'));
          INSERT INTO public.host_device_sessions(device_id,owner_user_id,session_id)
            VALUES ('{registration}','{OWNER}','{login}');
          INSERT INTO public.host_folders(device_id,display_name) VALUES ('{registration}','Home');
          INSERT INTO public.host_chat_record_sessions(device_id,id,owner_user_id,workspace_root,
              provider_id,title,title_source,last_state,created_at,updated_at)
            VALUES ('{registration}','s1','{OWNER}','/home','provider','hello','manual','finished','2026','2026');
        """)
        psql(url, module.product_migration_sql(migration))
        assert psql(url, f"""
          SET ROLE service_role;
          SELECT public.host_device_catalog('{OWNER}')->0->>'device_id';
          SELECT public.host_device_register_identity('{OWNER}',decode(repeat('12',32),'hex'),
            'CNM','win32','{login}','{stable}',decode(repeat('34',32),'hex'));
          SELECT d->>'device_id',d->>'registration_id',d->'folders'->0->>'name'
            FROM jsonb_array_elements(public.host_device_catalog('{OWNER}')) d;
        """) == f"{registration}\n{registration}\n{stable}|{registration}|Home"
        assert psql(url, f"SELECT title FROM host_chat_record_sessions WHERE device_id='{registration}'") == "hello"
        assert psql(url, f"SELECT session_id FROM host_device_sessions WHERE device_id='{registration}'") == login


def test_attachment_inventory_upgrade_and_per_registration_lifecycle():
    import json

    import pytest

    module = native()
    previous = "20261221010000_expand_host_chat_title.sql"
    migration = ROOT / "supabase/migrations/20261230010000_expand_host_attachments.sql"
    with module.native_postgres(through=previous) as cluster:
        url = cluster["url"]
        assert cluster["migrations"] == sorted(p.name for p in migration.parent.glob("*.sql") if p < migration)
        mac = "11111111-1111-4111-8111-111111111111"
        win = "22222222-2222-4222-8222-222222222222"
        psql(url, f"""
          INSERT INTO auth.users(id) VALUES ('{OWNER}'), ('{STRANGER}');
          INSERT INTO public.host_devices(id,owner_user_id,display_name,platform,public_key) VALUES
          ('{mac}','{OWNER}','Mac','darwin',decode(repeat('ab',32),'hex')),
          ('{win}','{OWNER}','PC','win32',decode(repeat('cd',32),'hex'));
          INSERT INTO public.host_folders(device_id,display_name) VALUES ('{mac}','Notes');
        """)

        def catalog():
            result = psql(url, f"SET ROLE service_role; SELECT public.host_device_catalog('{OWNER}')")
            return {row["id"]: row for row in json.loads(result)}

        before = catalog()
        psql(url, module.product_migration_sql(migration))
        after = catalog()
        for device in (mac, win):
            assert after[device].pop("attachments") == []
        assert after == before

        def change(host, n, adapter="adb", action="add", user=OWNER, proof=None):
            key = proof or ("ab" if host == mac else "cd")
            return json.loads(psql(url, f"""SET ROLE service_role;
              SELECT public.host_attachment_apply('{user}','{host}',decode(repeat('{key}',32),'hex'),
                '33333333-3333-4333-8333-{n:012d}','phone','{adapter}','Phone','{action}');"""))

        apple = "apple_mirroring"
        assert change(mac, 1, apple) == change(mac, 1, apple)
        for device in (mac, win):
            change(device, 2)
            change(device, 3)
        with pytest.raises(RuntimeError, match="unique"):
            change(mac, 4, apple)
        with pytest.raises(RuntimeError, match="invalid_attachment"):
            change(win, 4, apple)
        with pytest.raises(RuntimeError, match="access_denied"):
            change(mac, 5, user=STRANGER)
        with pytest.raises(RuntimeError, match="access_denied"):
            change(mac, 5, proof="cd")
        rows = catalog()
        assert not rows[mac]["online"] and len(rows[mac]["attachments"]) == 3
        assert len(rows[win]["attachments"]) == 2
        assert change(mac, 1, apple, "remove")["removed"]
        assert change(mac, 1, apple)["removed"]
        change(mac, 4, apple)
        change(mac, 5, action="remove")
        assert change(mac, 5)["removed"]
        change(mac, 2, action="remove")
        assert len(catalog()[mac]["attachments"]) == 2
        assert catalog()[win] == rows[win]
        for role in ("anon", "authenticated"):
            with pytest.raises(RuntimeError, match="permission denied"):
                psql(url, f"SET ROLE {role}; SELECT * FROM public.host_attachments")
            with pytest.raises(RuntimeError, match="permission denied"):
                psql(url, f"SET ROLE {role}; SELECT public.host_attachment_apply(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)")
        psql(url, f"UPDATE public.host_devices SET state='revoked' WHERE id='{mac}'")
        assert mac not in catalog()
        with pytest.raises(RuntimeError, match="access_denied"):
            change(mac, 6)
