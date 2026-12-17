-- Pause describes an inbound listener. It never retires its outbound caller key.
-- Keep the last reported intent separate from a live lease and the device ACL.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.host_devices ADD COLUMN inbound_paused boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.host_device_set_paused(p_owner uuid,p_device uuid,p_paused boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 UPDATE public.host_devices SET inbound_paused=p_paused,updated_at=clock_timestamp()
 WHERE id=p_device AND owner_user_id=p_owner AND state='active'
   AND NOT EXISTS (SELECT 1 FROM public.cloud_workbenches WHERE host_device_id=p_device);
 IF NOT FOUND THEN RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501'; END IF;
 RETURN p_paused;
END $$;

-- Old DELETE callers also get non-destructive revocation. Retain the session
-- bindings to retire every associated login. Data retention is a separate policy.
CREATE OR REPLACE FUNCTION public.host_device_revoke(p_owner uuid,p_device uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 UPDATE public.host_devices SET state='revoked',revision=revision+1,updated_at=clock_timestamp()
 WHERE id=p_device AND owner_user_id=p_owner AND state<>'revoked';
 IF NOT FOUND THEN RETURN false; END IF;
 DELETE FROM public.host_connections WHERE device_id=p_device;
 RETURN true;
END $$;

-- A distinct RPC makes a new API against an unmigrated database fail closed.
CREATE FUNCTION public.host_device_revoke_access(p_owner uuid,p_device uuid,p_caller uuid,p_session uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 PERFORM 1 FROM public.host_devices WHERE owner_user_id=p_owner AND id IN (p_device,p_caller)
   ORDER BY id FOR UPDATE;
 PERFORM public.host_session_admit(p_owner,p_session);
 IF p_caller=p_device OR NOT EXISTS (SELECT 1 FROM public.host_devices
     WHERE id=p_caller AND owner_user_id=p_owner AND state='active')
   OR EXISTS (SELECT 1 FROM public.host_device_sessions
     WHERE owner_user_id=p_owner AND device_id=p_device AND session_id=p_session)
   OR EXISTS (SELECT 1 FROM public.cloud_workbenches WHERE host_device_id IN (p_device,p_caller))
 THEN RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501'; END IF;
 RETURN public.host_device_revoke(p_owner,p_device);
END $$;
REVOKE ALL ON FUNCTION public.host_device_revoke_access(uuid,uuid,uuid,uuid),
 public.host_device_set_paused(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_device_revoke_access(uuid,uuid,uuid,uuid),
 public.host_device_set_paused(uuid,uuid,boolean) TO service_role;

-- A working listener wins over stale intent after a crash or an older client resumes.
CREATE OR REPLACE FUNCTION public.host_device_catalog(p_owner uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',d.id,'name',d.display_name,
   'platform',d.platform,'state',CASE WHEN d.inbound_paused AND d.state='active'
      AND NOT coalesce(c.lease_until>statement_timestamp(),false) THEN 'paused' ELSE d.state END,
   'inbound_paused',d.inbound_paused,'revision',d.revision,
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
