-- Machine identity is host_devices.id. Only a verified re-pair may replace
-- its credential. No old devices, names, or grants are consolidated here.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_retired_keys (
 public_key bytea PRIMARY KEY CHECK (octet_length(public_key)=32),
 device_id uuid NOT NULL REFERENCES public.host_devices(id) ON DELETE CASCADE,
 successor bytea NOT NULL CHECK (octet_length(successor)=32),
 retired_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX host_retired_keys_device ON public.host_retired_keys(device_id);
ALTER TABLE public.host_retired_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_retired_keys FROM PUBLIC,anon,authenticated,service_role;

-- Cover legacy registrations and enrollment as well as new refreshes.
CREATE FUNCTION public.reject_retired_host_key() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(encode(NEW.public_key,'hex'),72344));
 IF EXISTS (SELECT 1 FROM public.host_retired_keys WHERE public_key=NEW.public_key) THEN
   RAISE EXCEPTION 'host_key_unavailable' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.reject_retired_host_key() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER host_key_not_retired BEFORE INSERT OR UPDATE OF public_key ON public.host_devices
 FOR EACH ROW EXECUTE FUNCTION public.reject_retired_host_key();

-- The API verifies both Ed25519 signatures over this exact transition.
-- Lock the keys in deterministic order and compare again under the row lock.
CREATE FUNCTION public.host_device_refresh(p_owner uuid,p_device uuid,p_previous bytea,
 p_key bytea,p_name text,p_platform text,p_session uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE d public.host_devices;
BEGIN
 IF p_key IS NULL OR octet_length(p_key)<>32 OR p_previous IS NULL OR octet_length(p_previous)<>32
    OR p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 120
    OR p_platform IS NULL OR p_platform NOT IN ('darwin','win32','linux') THEN
   RAISE EXCEPTION 'host_invalid_device' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(encode(least(p_previous,p_key),'hex'),72344));
 PERFORM pg_advisory_xact_lock(hashtextextended(encode(greatest(p_previous,p_key),'hex'),72344));
 SELECT * INTO d FROM public.host_devices
 WHERE id=p_device AND owner_user_id=p_owner AND state='active' FOR UPDATE;
 IF NOT FOUND OR EXISTS (SELECT 1 FROM public.host_enrollments WHERE device_id=p_device)
    OR EXISTS (SELECT 1 FROM public.cloud_workbenches WHERE host_device_id=p_device) THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501';
 END IF;
 PERFORM public.host_session_admit(p_owner,p_session);
 IF d.public_key<>p_previous THEN
   -- A reply can be lost after commit. Replaying that transition cannot
   -- change metadata, bind another session or evict a newer connection.
   IF d.public_key=p_key AND EXISTS (SELECT 1 FROM public.host_retired_keys
       WHERE device_id=p_device AND public_key=p_previous AND successor=p_key) THEN
     RETURN p_device;
   END IF;
   RAISE EXCEPTION 'host_key_changed' USING ERRCODE='42501';
 END IF;
 IF p_previous<>p_key THEN
   INSERT INTO public.host_retired_keys(public_key,device_id,successor)
     VALUES(p_previous,p_device,p_key);
   DELETE FROM public.host_connection_challenges WHERE device_id=p_device;
   DELETE FROM public.host_connections WHERE device_id=p_device;
 END IF;
 UPDATE public.host_devices SET public_key=p_key, display_name=p_name, platform=p_platform,
     revision=revision+1, updated_at=clock_timestamp()
 WHERE id=p_device AND (public_key<>p_key OR display_name<>p_name OR platform<>p_platform);
 PERFORM public.host_caller_bind(p_owner,p_device,p_session);
 RETURN p_device;
END $$;
REVOKE ALL ON FUNCTION public.host_device_refresh(uuid,uuid,bytea,bytea,text,text,uuid)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_device_refresh(uuid,uuid,bytea,bytea,text,text,uuid) TO service_role;

-- After a rotation, a proof consumed just before the swap cannot race back
-- in. The device row lock serializes opening a lease with key replacement.
CREATE OR REPLACE FUNCTION public.host_connection_open(p_device uuid,p_epoch uuid,p_gateway text,p_lease_seconds integer,
  p_protocol integer,p_boot_id uuid,p_app_version text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE device public.host_devices; connection public.host_connections;
BEGIN
 IF p_epoch IS NULL OR p_gateway IS NULL OR length(btrim(p_gateway)) NOT BETWEEN 1 AND 120
   OR p_lease_seconds NOT BETWEEN 10 AND 120 OR p_protocol IS NULL OR p_protocol NOT BETWEEN 1 AND 100
   OR p_boot_id IS NULL OR p_app_version IS NULL OR p_app_version !~ '^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$' THEN
   RAISE EXCEPTION 'host_invalid_connection' USING ERRCODE='22023';
 END IF;
 SELECT * INTO device FROM public.host_devices WHERE id=p_device FOR UPDATE;
 IF NOT FOUND OR device.state<>'active' THEN
   RAISE EXCEPTION 'host_unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS (SELECT 1 FROM public.host_retired_keys WHERE device_id=p_device)
    AND NOT EXISTS (SELECT 1 FROM public.host_connection_challenges WHERE device_id=p_device
        AND epoch=p_epoch AND used_at IS NOT NULL AND expires_at>clock_timestamp()) THEN
   RAISE EXCEPTION 'host_key_changed' USING ERRCODE='42501';
 END IF;
 INSERT INTO public.host_connections(device_id,epoch,gateway_instance,lease_until,protocol,boot_id,app_version)
 VALUES(p_device,p_epoch,p_gateway,clock_timestamp()+make_interval(secs=>p_lease_seconds),
   p_protocol,p_boot_id,p_app_version)
 ON CONFLICT (device_id) DO UPDATE SET epoch=EXCLUDED.epoch,
   gateway_instance=EXCLUDED.gateway_instance,lease_until=EXCLUDED.lease_until,
   connected_at=clock_timestamp(),renewed_at=clock_timestamp(),
   protocol=EXCLUDED.protocol,boot_id=EXCLUDED.boot_id,app_version=EXCLUDED.app_version
 RETURNING * INTO connection;
 UPDATE public.host_devices SET last_seen_at=connection.connected_at WHERE id=p_device;
 RETURN jsonb_build_object('epoch',connection.epoch,'lease_until',connection.lease_until);
END $$;

-- Only a live relay route is advertised. Epoch and boot ID are diagnostics,
-- never admission tokens. Evaluate the lease once across the entire snapshot.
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
     'capabilities',f.capabilities,'state',f.state,'revision',f.revision) ORDER BY f.created_at,f.id)
     FROM public.host_folders f WHERE f.device_id=d.id AND f.state<>'removed'),'[]'::jsonb))
   ORDER BY d.created_at,d.id),'[]'::jsonb)
 FROM public.host_devices d LEFT JOIN public.host_connections c ON c.device_id=d.id
 WHERE d.owner_user_id=p_owner AND d.state<>'revoked'
$$;

COMMIT;
