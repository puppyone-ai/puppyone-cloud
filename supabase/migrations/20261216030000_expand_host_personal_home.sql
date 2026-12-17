-- A personal desktop can propose its own home as an ordinary, revocable
-- folder. Never infer a home from a label, an empty catalog or a login.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.host_folders ADD COLUMN personal_home boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.host_personal_home_register(p_owner uuid, p_device uuid, p_folder uuid,
 p_key bytea, p_initial boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE existing public.host_folders;
 allowed CONSTANT text[] := ARRAY['folder.read','folder.write','folder.agent'];
BEGIN
 IF p_folder IS NULL OR p_initial IS NULL THEN
   RAISE EXCEPTION 'host_invalid_folder' USING ERRCODE='22023';
 END IF;
 -- Serialize with manual folder registration, key rotation and revocation.
 PERFORM 1 FROM public.host_devices WHERE id=p_device AND owner_user_id=p_owner
   AND state='active' AND public_key=p_key FOR UPDATE;
 IF NOT FOUND OR EXISTS (SELECT 1 FROM public.cloud_workbenches WHERE host_device_id=p_device) THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501';
 END IF;
 SELECT * INTO existing FROM public.host_folders WHERE id=p_folder FOR UPDATE;
 IF FOUND THEN
   IF existing.device_id=p_device AND existing.personal_home AND existing.state='active'
     AND existing.capabilities=allowed THEN
     RETURN jsonb_build_object('folder_id',p_folder,'is_home',true);
   END IF;
   RAISE EXCEPTION 'host_folder_conflict' USING ERRCODE='23505';
 END IF;
 -- A disconnected client or a reinstalled registry cannot undo a decision.
 IF p_initial AND EXISTS (SELECT 1 FROM public.host_folders WHERE device_id=p_device) THEN
   RETURN jsonb_build_object('skipped',true);
 END IF;
 IF EXISTS (SELECT 1 FROM public.host_folders WHERE device_id=p_device
            AND personal_home AND state<>'removed') THEN
   RAISE EXCEPTION 'host_folder_conflict' USING ERRCODE='23505';
 END IF;
 IF (SELECT count(*) FROM public.host_folders WHERE device_id=p_device AND state<>'removed')>=64 THEN
   RAISE EXCEPTION 'host_folder_limit' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.host_folders(id,device_id,display_name,capabilities,personal_home)
 VALUES(p_folder,p_device,'Home',allowed,true);
 RETURN jsonb_build_object('folder_id',p_folder,'is_home',true);
END $$;
REVOKE ALL ON FUNCTION public.host_personal_home_register(uuid,uuid,uuid,bytea,boolean)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_personal_home_register(uuid,uuid,uuid,bytea,boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.host_device_catalog(p_owner uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',d.id,'name',d.display_name,
   'platform',d.platform,'state',d.state,'revision',d.revision,
   'online',coalesce(c.lease_until>statement_timestamp(),false),
   'routes',CASE WHEN c.lease_until>statement_timestamp() THEN jsonb_build_array(
      jsonb_build_object('kind','relay','instance_id',c.boot_id,'epoch',c.epoch))
      ELSE '[]'::jsonb END,
   'last_seen_at',greatest(d.last_seen_at,c.renewed_at),
   -- What the online host speaks and runs, so its owner can be told to update it.
   'protocol',CASE WHEN c.lease_until>statement_timestamp() THEN c.protocol END,
   'app_version',CASE WHEN c.lease_until>statement_timestamp() THEN c.app_version END,
   'folders',coalesce((SELECT jsonb_agg(jsonb_build_object('id',f.id,'name',f.display_name,
     'is_home',f.personal_home,'capabilities',f.capabilities,'state',f.state,'revision',f.revision) ORDER BY f.created_at,f.id)
     FROM public.host_folders f WHERE f.device_id=d.id AND f.state<>'removed'),'[]'::jsonb))
   ORDER BY d.created_at,d.id),'[]'::jsonb)
 FROM public.host_devices d LEFT JOIN public.host_connections c ON c.device_id=d.id
 WHERE d.owner_user_id=p_owner AND d.state<>'revoked'
$$;

COMMIT;
