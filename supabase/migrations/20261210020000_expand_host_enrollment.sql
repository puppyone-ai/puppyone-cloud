-- A new cloud computer's PuppyOne Host enrolls itself (ADR-025 decision A).
-- No person is signed in on a cloud computer. When the Cloud creates one it
-- hands the machine a one-time enrollment code (kept here only as its
-- SHA-256); the Host proves the code once with its own public key and becomes
-- a device of the machine's owner, sharing its workspace with everything the
-- owner's other computers need to run Agents there. The machine row
-- remembers which device is its Host.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.cloud_workbenches
  ADD COLUMN host_device_id uuid REFERENCES public.host_devices(id) ON DELETE SET NULL;

CREATE TABLE public.host_enrollments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 workbench_id uuid NOT NULL REFERENCES public.cloud_workbenches(id) ON DELETE CASCADE,
 expires_at timestamptz NOT NULL,
 used_at timestamptz,
 public_key bytea CHECK (public_key IS NULL OR octet_length(public_key) = 32),
 device_id uuid REFERENCES public.host_devices(id) ON DELETE CASCADE,
 folder_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((used_at IS NULL) = (device_id IS NULL))
);
CREATE INDEX host_enrollments_workbench ON public.host_enrollments(workbench_id);
CREATE INDEX host_enrollments_expires ON public.host_enrollments(expires_at);
ALTER TABLE public.host_enrollments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_enrollments FROM PUBLIC, anon, authenticated, service_role;

-- Issues the machine's enrollment code (the caller keeps the code, this keeps
-- its hash); a newer code replaces the machine's open ones. NULL (no code)
-- once the machine's Host has enrolled.
CREATE FUNCTION public.host_enrollment_issue(
 p_owner uuid, p_workbench uuid, p_code_hash text, p_ttl_seconds integer)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE expires timestamptz;
BEGIN
 IF p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' OR
    p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 60 AND 86400 THEN
   RAISE EXCEPTION 'host_invalid_enrollment' USING ERRCODE = '22023';
 END IF;
 PERFORM 1 FROM public.cloud_workbenches
  WHERE id = p_workbench AND user_id = p_owner AND owner_deleted_at IS NULL FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501'; END IF;
 IF EXISTS (SELECT 1 FROM public.cloud_workbenches w JOIN public.host_devices d ON d.id = w.host_device_id
            WHERE w.id = p_workbench AND d.state = 'active') THEN
   RETURN NULL;
 END IF;
 DELETE FROM public.host_enrollments WHERE workbench_id = p_workbench AND used_at IS NULL;
 expires := clock_timestamp() + make_interval(secs => p_ttl_seconds);
 INSERT INTO public.host_enrollments(code_hash, owner_user_id, workbench_id, expires_at)
 VALUES (p_code_hash, p_owner, p_workbench, expires);
 RETURN expires;
END $$;

-- Spends the code: registers the Host's key as a device of the machine's owner
-- and shares its workspace for Agents. The same key replaying a spent code gets
-- the same answer (a lost reply); any other key is refused.
CREATE FUNCTION public.host_device_enroll(
 p_code_hash text, p_key bytea, p_name text, p_folder uuid, p_folder_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
 e public.host_enrollments;
 device uuid;
 folder uuid;
BEGIN
 SELECT * INTO e FROM public.host_enrollments WHERE code_hash = p_code_hash FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE = '42501'; END IF;
 IF e.used_at IS NOT NULL THEN
   IF e.public_key = p_key AND EXISTS (
       SELECT 1 FROM public.host_devices WHERE id = e.device_id AND state = 'active') THEN
     RETURN jsonb_build_object('device_id', e.device_id, 'owner_user_id', e.owner_user_id,
                               'folder_id', e.folder_id);
   END IF;
   RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE = '42501';
 END IF;
 IF e.expires_at <= clock_timestamp() THEN
   RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE = '42501';
 END IF;
 PERFORM 1 FROM public.cloud_workbenches
  WHERE id = e.workbench_id AND user_id = e.owner_user_id AND owner_deleted_at IS NULL FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE = '42501'; END IF;

 device := public.host_device_register(e.owner_user_id, p_key, p_name, 'linux');
 folder := public.host_folder_register(e.owner_user_id, device, p_folder, p_folder_name,
                                       ARRAY['folder.read', 'folder.write']);
 UPDATE public.host_folders SET
   capabilities = ARRAY['folder.read', 'folder.write', 'folder.shell', 'folder.git', 'folder.agent'],
   revision = revision + 1, updated_at = clock_timestamp()
 WHERE id = folder;
 UPDATE public.host_enrollments SET
   used_at = clock_timestamp(), public_key = p_key, device_id = device, folder_id = folder
 WHERE id = e.id;
 UPDATE public.cloud_workbenches SET host_device_id = device WHERE id = e.workbench_id;
 RETURN jsonb_build_object('device_id', device, 'owner_user_id', e.owner_user_id,
                           'folder_id', folder);
END $$;

REVOKE ALL ON FUNCTION
  public.host_enrollment_issue(uuid, uuid, text, integer),
  public.host_device_enroll(text, bytea, text, uuid, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.host_enrollment_issue(uuid, uuid, text, integer),
  public.host_device_enroll(text, bytea, text, uuid, text)
TO service_role;

COMMIT;
