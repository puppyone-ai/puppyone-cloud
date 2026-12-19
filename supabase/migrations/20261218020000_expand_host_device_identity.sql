-- A Device outlives its account registration. Existing foreign keys remain
-- registration-scoped, so rejoining cannot revive retired sessions or grants.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.host_devices
 ADD COLUMN stable_device_id uuid,
 ADD COLUMN identity_public_key bytea,
 ADD CONSTRAINT host_identity_pair CHECK (
   (stable_device_id IS NULL AND identity_public_key IS NULL) OR
   (stable_device_id IS NOT NULL AND identity_public_key IS NOT NULL
    AND octet_length(identity_public_key)=32 AND stable_device_id<>'00000000-0000-0000-0000-000000000000'));
CREATE UNIQUE INDEX host_one_live_registration
 ON public.host_devices(owner_user_id,coalesce(stable_device_id,id)) WHERE state<>'revoked';

-- The service verifies both Ed25519 proofs over the same message. Pin the
-- continuity key in the account even across revocation. Never merge by label.
CREATE FUNCTION public.host_device_register_identity(p_owner uuid,p_key bytea,p_name text,
 p_platform text,p_session uuid,p_identity uuid,p_identity_key bytea)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE registration uuid;
BEGIN
 IF p_identity IS NULL OR p_identity='00000000-0000-0000-0000-000000000000'
    OR p_identity_key IS NULL OR octet_length(p_identity_key)<>32 OR p_key=p_identity_key THEN
   RAISE EXCEPTION 'host_invalid_identity' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_owner::text||p_identity::text,72345));
 registration := public.host_device_register_session(p_owner,p_key,p_name,p_platform,p_session);
 PERFORM 1 FROM public.host_devices WHERE id=registration AND owner_user_id=p_owner
   AND public_key=p_key AND state='active'
   AND (stable_device_id IS NULL OR (stable_device_id=p_identity AND identity_public_key=p_identity_key))
   FOR UPDATE;
 IF NOT FOUND OR EXISTS (SELECT 1 FROM public.cloud_workbenches WHERE host_device_id=registration)
    OR EXISTS (SELECT 1 FROM public.host_devices WHERE owner_user_id=p_owner
        AND id<>registration AND (id=p_identity OR
          (stable_device_id=p_identity AND (state<>'revoked' OR identity_public_key<>p_identity_key))))
 THEN RAISE EXCEPTION 'host_identity_conflict' USING ERRCODE='23505'; END IF;
 UPDATE public.host_devices SET stable_device_id=p_identity,identity_public_key=p_identity_key
 WHERE id=registration AND stable_device_id IS NULL;
 RETURN registration;
END $$;
REVOKE ALL ON FUNCTION public.host_device_register_identity(uuid,bytea,text,text,uuid,uuid,bytea)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_device_register_identity(uuid,bytea,text,text,uuid,uuid,bytea)
 TO service_role;

CREATE OR REPLACE FUNCTION public.host_device_catalog(p_owner uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',d.id,'name',d.display_name,
   -- id remains the registration address for legacy clients. The VM has
   -- its own project route even when the backing Host is reprovisioned.
   'registration_id',d.id,
   'device_id',coalesce((SELECT 'vm:'||w.project_id FROM public.cloud_workbenches w
       WHERE w.host_device_id=d.id AND w.user_id=p_owner LIMIT 1),
       d.stable_device_id::text,d.id::text),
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
