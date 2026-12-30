-- Run in a disposable, empty PostgreSQL cluster only.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE public.host_devices (id uuid PRIMARY KEY, owner_user_id uuid, state text);
CREATE TABLE public.host_chat_record_sessions (
 device_id uuid, id text COLLATE "C", owner_user_id uuid, deleted_at text, last_sequence bigint,
 PRIMARY KEY (device_id,id)
);
CREATE TABLE public.cloud_workbenches (
 project_id text, user_id uuid, host_device_id uuid, owner_deleted_at timestamptz
);
CREATE TABLE public.members (project text, actor uuid, effective_role text);
CREATE FUNCTION public.resolve_project_role(text,uuid)
 RETURNS TABLE(effective_role text) LANGUAGE sql AS $$
 SELECT effective_role FROM public.members WHERE project=$1 AND actor=$2
$$;
\ir ../migrations/20261231020000_expand_host_chat_handoffs.sql
DO $$
DECLARE
 author uuid := gen_random_uuid();
 reader uuid := gen_random_uuid();
 device uuid := gen_random_uuid();
 h uuid;
 item jsonb;
BEGIN
 INSERT INTO auth.users VALUES (author),(reader);
 INSERT INTO public.host_devices VALUES (device,author,'active');
 INSERT INTO public.host_chat_record_sessions VALUES (device,'native',author,NULL,7);
 INSERT INTO public.cloud_workbenches VALUES ('p',author,device,NULL);
 INSERT INTO public.members VALUES ('p',author,'admin'),('p',reader,'editor'),('other',reader,'editor');
 IF public.host_chat_handoff(reader,'p','publish',NULL,device,'native',7,'text') IS NOT NULL OR
    public.host_chat_handoff(author,'p','publish',NULL,device,'native',6,'text') IS NOT NULL THEN
   RAISE EXCEPTION 'published another account or stale history';
 END IF;
 h := (public.host_chat_handoff(author,'p','publish',NULL,device,'native',7,'approved')->>'id')::uuid;
 item := public.host_chat_handoff(reader,'p','read',h);
 IF h IS NULL OR item->>'summary' IS DISTINCT FROM 'approved'
    OR item - ARRAY['id','created_at','summary','through_sequence'] <> '{}'::jsonb
    OR public.host_chat_handoff(reader,'other','read',h) IS NOT NULL THEN
    RAISE EXCEPTION 'wrong share visibility';
 END IF;
 DELETE FROM public.members WHERE actor=reader;
 IF public.host_chat_handoff(reader,'p','read',h) IS NOT NULL THEN
    RAISE EXCEPTION 'removed member can still read';
 END IF;
 UPDATE public.host_devices SET state='revoked';
 IF public.host_chat_handoff(author,'p','read',h) IS NOT NULL THEN
    RAISE EXCEPTION 'revoked device can still share';
 END IF;
 PERFORM public.host_chat_handoff(reader,'p','revoke',h);
 IF NOT EXISTS (SELECT FROM public.host_chat_handoffs WHERE id=h) THEN
    RAISE EXCEPTION 'another actor revoked the share';
 END IF;
 PERFORM public.host_chat_handoff(author,'p','revoke',h);
 IF EXISTS (SELECT FROM public.host_chat_handoffs) THEN RAISE EXCEPTION 'revoke failed'; END IF;
 IF has_table_privilege('authenticated','public.host_chat_handoffs','SELECT')
    OR has_function_privilege('authenticated','public.host_chat_handoff(uuid,text,text,uuid,uuid,text,bigint,text)','EXECUTE') THEN
   RAISE EXCEPTION 'direct access allowed';
 END IF;
END $$;
