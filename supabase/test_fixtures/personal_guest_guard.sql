-- Disposable cluster. Run the real device registration procedures.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE TABLE auth.users(id uuid PRIMARY KEY);
\ir ../migrations/20261105120000_expand_device_hosts.sql
\ir ../migrations/20261231030000_expand_host_personal_guest_enrollment.sql
DO $$
DECLARE
 person uuid := gen_random_uuid();
 guest uuid := gen_random_uuid();
 folder uuid := gen_random_uuid();
 key bytea := decode(repeat('ab',32),'hex');
 code text := repeat('a',64);
 first_result jsonb;
BEGIN
 INSERT INTO auth.users VALUES (person);
 PERFORM public.host_guest_issue(person,guest,code);
 first_result := public.host_guest_enroll(code,key,'Guest',folder,'workspace');
 IF first_result->>'owner_user_id' IS DISTINCT FROM person::text
    OR public.host_guest_enroll(code,key,'Guest',folder,'workspace') IS DISTINCT FROM first_result
    OR public.host_guest_issue(person,guest,repeat('b',64)) IS NOT NULL
    OR (SELECT capabilities FROM public.host_folders WHERE id=folder) IS DISTINCT FROM
       ARRAY['folder.read','folder.write'] THEN
    RAISE EXCEPTION 'guest replay, access or identity failure';
 END IF;
 BEGIN
   PERFORM public.host_guest_enroll(code,decode(repeat('cc',32),'hex'),'Guest',folder,'workspace');
   RAISE EXCEPTION 'code reused with a different key';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.host_devices SET state='revoked';
 BEGIN
   PERFORM public.host_guest_enroll(code,key,'Guest',folder,'workspace');
   RAISE EXCEPTION 'revoked guest returned';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM public.host_guest_issue(person,guest,repeat('b',64));
 UPDATE public.host_guest_enrollments SET expires_at=now()-interval '1 second';
 BEGIN
   PERFORM public.host_guest_enroll(repeat('b',64),key,'Guest',folder,'workspace');
   RAISE EXCEPTION 'expired code accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
