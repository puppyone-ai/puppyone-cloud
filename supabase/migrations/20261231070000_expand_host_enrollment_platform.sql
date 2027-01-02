-- A cloud computer's Host registers with the system its computer runs. Only that
-- value changes; the grants on the function stay as they are.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE OR REPLACE FUNCTION public.host_device_enroll(
 p_code_hash text, p_key bytea, p_name text, p_folder uuid, p_folder_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
 e public.host_enrollments;
 device uuid;
 folder uuid;
 system text;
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
 SELECT CASE binding->>'platform' WHEN 'windows' THEN 'win32' ELSE 'linux' END INTO system
  FROM public.cloud_workbenches
  WHERE id = e.workbench_id AND user_id = e.owner_user_id AND owner_deleted_at IS NULL FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'host_enrollment_denied' USING ERRCODE = '42501'; END IF;

 device := public.host_device_register(e.owner_user_id, p_key, p_name, system);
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

COMMIT;
