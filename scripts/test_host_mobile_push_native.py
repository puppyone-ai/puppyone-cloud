"""Populated upgrade on an isolated PostgreSQL 17, never an external URL."""

import subprocess
import sys

from testing.native_postgres import ROOT, native_postgres, run

FIXTURE = """
CREATE TABLE auth.sessions(id uuid PRIMARY KEY, user_id uuid, not_after timestamptz);
INSERT INTO auth.users(id) VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
INSERT INTO auth.sessions VALUES ('11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',NULL),
 ('22222222-2222-4222-8222-222222222222','dddddddd-dddd-4ddd-8ddd-dddddddddddd',NULL);
INSERT INTO public.host_devices(id,owner_user_id,public_key,display_name,platform)
VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',decode(repeat('ab',32),'hex'),'Mac','darwin');
INSERT INTO public.host_folders(id,device_id,display_name,capabilities) VALUES
 ('cccccccc-cccc-4ccc-8ccc-cccccccccccc','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','Notes','{folder.read,folder.write,folder.agent}');
SELECT public.host_session_status_report('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
 'cccccccc-cccc-4ccc-8ccc-cccccccccccc','desk','running',1,1,now());
SELECT public.host_chat_record_session_put('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
 '{"id":"cloud","workspace_root":"/private","provider_id":"agent","title_source":"user","last_state":"running","created_at":"1","updated_at":"1"}');
"""

CHECK = """
SET plpgsql.check_asserts=on;
DO $$
DECLARE
 owner_id uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 other_id uuid := 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
 device uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 folder uuid := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
 login uuid := '11111111-1111-4111-8111-111111111111';
 other_login uuid := '22222222-2222-4222-8222-222222222222';
 intent jsonb := jsonb_build_object('installation',repeat('a',64),'platform','apns','token_hash','hash',
                 'sealed_token','encrypted','approvals',true,'finished',true,'revision',1);
 live jsonb := intent || jsonb_build_object('token_hash','live','activity','island','device_id',device,'session_id','cloud','revision',2);
 event jsonb := jsonb_build_object('kind','approval.requested','emitted_at',now(),'envelope','{"private":"prompt"}'::jsonb);
 jobs jsonb; job jsonb; dest jsonb; item uuid; claim uuid; proc regprocedure;
BEGIN
 ASSERT NOT EXISTS(SELECT FROM host_mobile_push_outbox);
 ASSERT NOT has_table_privilege('authenticated','host_mobile_push_targets','SELECT');
 ASSERT NOT has_table_privilege('anon','host_mobile_push_outbox','INSERT');
 ASSERT NOT has_table_privilege('service_role','host_mobile_push_targets','SELECT');
 FOR proc IN SELECT oid FROM pg_proc WHERE proname LIKE 'host_mobile_push_%' LOOP
   ASSERT has_function_privilege('service_role',proc,'EXECUTE');
   ASSERT NOT has_function_privilege('authenticated',proc,'EXECUTE');
   ASSERT NOT has_function_privilege('anon',proc,'EXECUTE');
 END LOOP;
 BEGIN
   PERFORM host_mobile_push_register(other_id,login,intent);
   RAISE EXCEPTION 'wrong owner accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 ASSERT host_mobile_push_register(owner_id,login,intent);
 ASSERT NOT host_mobile_push_register(owner_id,login,intent);
 ASSERT NOT host_mobile_push_register(owner_id,login,live || '{"session_id":"wrong"}');
 ASSERT host_mobile_push_register(owner_id,login,live);
 BEGIN
   PERFORM host_mobile_push_register(other_id,other_login,intent || jsonb_build_object('installation',repeat('c',64)));
   RAISE EXCEPTION 'reclaimed token';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 PERFORM host_session_status_report(owner_id,device,folder,'desk','needs_approval',1,2,now());
 PERFORM host_session_status_report(owner_id,device,folder,'desk','needs_approval',1,2,now());
 PERFORM host_session_status_report(owner_id,device,folder,'desk','needs_approval',1,3,now());
 PERFORM host_session_status_report(owner_id,device,folder,'desk','failed',1,1,now());
 PERFORM host_session_status_report(owner_id,device,folder,'old','failed',1,1,now()-interval '1 day');
 ASSERT (SELECT count(*) FROM host_mobile_push_outbox)=1;
 jobs := host_mobile_push_claim(8);
 ASSERT jsonb_array_length(jobs)=1 AND host_mobile_push_claim(8)='[]'::jsonb;
 item := (jobs->0->>'id')::uuid; claim := (jobs->0->>'lease')::uuid;
 ASSERT host_mobile_push_destination(item,claim)->>'state'='needs_approval';
 ASSERT NOT host_mobile_push_finish(item,gen_random_uuid(),'sent');
 PERFORM host_session_status_report(owner_id,device,folder,'desk','running',1,4,now());
 ASSERT host_mobile_push_destination(item,claim) IS NULL;
 PERFORM host_session_status_report(owner_id,device,folder,'desk','finished',1,5,now());
 FOR attempt IN 1..4 LOOP
   jobs := host_mobile_push_claim(8);
   ASSERT jsonb_array_length(jobs)=1;
   item := (jobs->0->>'id')::uuid; claim := (jobs->0->>'lease')::uuid;
   ASSERT host_mobile_push_finish(item,claim,'retry');
   ASSERT host_mobile_push_claim(8)='[]'::jsonb;
   UPDATE host_mobile_push_outbox SET available_at=now() WHERE id=item AND attempts<4;
 END LOOP;
 ASSERT (SELECT attempts FROM host_mobile_push_outbox WHERE id=item)=4;
 ASSERT host_mobile_push_claim(8)='[]'::jsonb;
 PERFORM host_chat_record_events_append(owner_id,device,'cloud',1,jsonb_build_array(event),NULL);
 PERFORM host_chat_record_events_append(owner_id,device,'cloud',1,jsonb_build_array(event),NULL);
 jobs := host_mobile_push_claim(8);
 ASSERT jsonb_array_length(jobs)=2 AND jobs::text NOT LIKE '%prompt%';
 FOR job IN SELECT value FROM jsonb_array_elements(jobs) LOOP
   item := (job->>'id')::uuid; claim := (job->>'lease')::uuid;
   dest := host_mobile_push_destination(item,claim);
   ASSERT dest->>'state'='needs_approval' AND dest::text NOT LIKE '%prompt%';
 END LOOP;
 PERFORM host_chat_record_events_append(owner_id,device,'cloud',2,jsonb_build_array(event || '{"kind":"approval.resolved"}'),NULL);
 ASSERT host_mobile_push_destination(item,claim) IS NULL;
 PERFORM host_chat_record_events_append(owner_id,device,'cloud',3,jsonb_build_array(event || '{"kind":"turn.completed"}'),NULL);
 jobs := host_mobile_push_claim(8);
 ASSERT jsonb_array_length(jobs)=3;
 FOR job IN SELECT value FROM jsonb_array_elements(jobs) LOOP
   item := (job->>'id')::uuid; claim := (job->>'lease')::uuid;
   dest := host_mobile_push_destination(item,claim);
   IF dest IS NULL THEN CONTINUE; END IF;
   ASSERT dest->>'state'='finished';
   IF (dest->>'activity')::boolean THEN
     ASSERT host_mobile_push_finish(item,claim,'sent');
   ELSE
     UPDATE host_devices SET state='revoked' WHERE id=device;
     ASSERT host_mobile_push_destination(item,claim) IS NULL;
     UPDATE host_devices SET state='active' WHERE id=device;
     UPDATE auth.sessions SET not_after=now() WHERE id=login;
     ASSERT host_mobile_push_destination(item,claim) IS NULL;
     UPDATE auth.sessions SET not_after=NULL WHERE id=login;
     ASSERT host_mobile_push_destination(item,claim) IS NOT NULL;
     ASSERT host_mobile_push_finish(item,claim,'invalid');
   END IF;
 END LOOP;
 ASSERT NOT EXISTS(SELECT FROM host_mobile_push_targets WHERE activity='' AND sealed_token IS NOT NULL);
 ASSERT host_mobile_push_register(owner_id,login,intent || '{"revision":3,"token_hash":"new","finished":false}');
 PERFORM host_session_status_report(owner_id,device,folder,'desk','finished',2,1,now());
 ASSERT host_mobile_push_claim(8)='[]'::jsonb;
 PERFORM host_session_status_report(owner_id,device,folder,'desk','needs_answer',2,2,now());
 job := host_mobile_push_claim(1)->0;
 item := (job->>'id')::uuid; claim := (job->>'lease')::uuid;
 ASSERT host_mobile_push_destination(item,claim) IS NOT NULL;
 ASSERT host_mobile_push_register(other_id,other_login,intent || '{"revision":6}');
 ASSERT host_mobile_push_destination(item,claim) IS NULL;
 ASSERT NOT host_mobile_push_register(owner_id,login,intent || '{"revision":5}');
 ASSERT NOT host_mobile_push_register(owner_id,login,intent || '{"revision":7,"approvals":false,"finished":false}');
 ASSERT host_mobile_push_register(other_id,other_login,intent || '{"revision":8,"approvals":false,"finished":false}');
 ASSERT NOT EXISTS(SELECT FROM host_mobile_push_targets WHERE sealed_token IS NOT NULL);
 ASSERT NOT host_mobile_push_register(other_id,other_login,intent || '{"revision":7}');
 UPDATE host_mobile_push_targets SET expires_at=now();
 PERFORM host_mobile_push_claim(8);
 ASSERT NOT EXISTS(SELECT FROM host_mobile_push_targets);
END $$;
"""


def main():
    with native_postgres(through="20261214010000_expand_host_chat_record_cursor.sql") as cluster:
        migration = ROOT / "supabase/migrations/20261214020000_expand_host_mobile_push.sql"
        run("psql", cluster["url"], "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
            input=FIXTURE + migration.read_text() + CHECK)
        print("Populated Host mobile push upgrade and delivery lifecycle passed", cluster["server_version"])


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        print(exc.stderr, file=sys.stderr)
        raise
