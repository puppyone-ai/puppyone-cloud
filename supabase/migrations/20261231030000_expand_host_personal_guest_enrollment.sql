-- Personal Lima guests are devices. Their enrollment cannot update a cloud workbench.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_guest_enrollments (
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 guest_id uuid NOT NULL,
 code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
 expires_at timestamptz NOT NULL,
 device_id uuid UNIQUE REFERENCES public.host_devices(id) ON DELETE CASCADE,
 folder_id uuid,
 PRIMARY KEY (owner_user_id,guest_id),
 CHECK ((device_id IS NULL) = (folder_id IS NULL))
);
ALTER TABLE public.host_guest_enrollments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_guest_enrollments FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.host_guest_issue(p_owner uuid,p_guest uuid,p_code_hash text)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE deadline timestamptz;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_owner::text,70201));
 DELETE FROM public.host_guest_enrollments e WHERE owner_user_id=p_owner AND
    (e.expires_at <= clock_timestamp() AND e.device_id IS NULL OR
     e.guest_id=p_guest AND e.device_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.host_devices d WHERE d.id=e.device_id AND d.state='active'));
 IF (SELECT count(*) FROM public.host_guest_enrollments
      WHERE owner_user_id=p_owner AND device_id IS NULL AND guest_id<>p_guest) >= 8 THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501';
 END IF;
 INSERT INTO public.host_guest_enrollments AS e(owner_user_id,guest_id,code_hash,expires_at)
 VALUES(p_owner,p_guest,p_code_hash,clock_timestamp()+interval '5 minutes')
 ON CONFLICT (owner_user_id,guest_id) DO UPDATE
 SET code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at
 WHERE e.device_id IS NULL RETURNING expires_at INTO deadline;
 RETURN deadline;
END $$;

CREATE FUNCTION public.host_guest_enroll(p_code_hash text,p_key bytea,p_name text,p_folder uuid,p_folder_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE e public.host_guest_enrollments%ROWTYPE;
BEGIN
 SELECT * INTO e FROM public.host_guest_enrollments WHERE code_hash=p_code_hash FOR UPDATE;
 IF NOT FOUND OR e.expires_at<=clock_timestamp() OR p_key IS NULL OR octet_length(p_key)<>32 THEN
   RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE='42501';
 END IF;
 IF e.device_id IS NULL THEN
   PERFORM pg_advisory_xact_lock(hashtextextended(encode(p_key,'hex'),72344));
   IF EXISTS (SELECT 1 FROM public.host_devices WHERE public_key=p_key) THEN
     RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE='42501';
   END IF;
   e.device_id := public.host_device_register(e.owner_user_id,p_key,p_name,'linux');
   -- Shell, Agent, and screen authorization use ordinary personal-device grants.
   e.folder_id := public.host_folder_register(e.owner_user_id,e.device_id,p_folder,p_folder_name,
       ARRAY['folder.read','folder.write']);
   UPDATE public.host_guest_enrollments SET device_id=e.device_id,folder_id=e.folder_id
    WHERE code_hash=p_code_hash;
 ELSIF NOT EXISTS (SELECT 1 FROM public.host_devices d WHERE d.id=e.device_id
    AND d.owner_user_id=e.owner_user_id AND d.public_key=p_key AND d.state='active') THEN
   RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE='42501';
 END IF;
 RETURN jsonb_build_object('device_id',e.device_id,'owner_user_id',e.owner_user_id,'folder_id',e.folder_id);
END $$;
REVOKE ALL ON FUNCTION public.host_guest_issue(uuid,uuid,text),
 public.host_guest_enroll(text,bytea,text,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_guest_issue(uuid,uuid,text),
 public.host_guest_enroll(text,bytea,text,uuid,text) TO service_role;
COMMIT;
