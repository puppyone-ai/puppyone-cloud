-- Access-only installations are callers, never SSH targets or Host leases.
-- Keep legacy device/session pairs intact: upgrading must not undo a removal.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_clients (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 public_key bytea NOT NULL UNIQUE CHECK (octet_length(public_key)=32),
 platform text NOT NULL CHECK (platform IN ('ios','android','darwin','win32','linux')),
 display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 120),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 revoked_at timestamptz
);
CREATE INDEX host_clients_owner ON public.host_clients(owner_user_id);
CREATE TABLE public.host_client_sessions (
 client_id uuid NOT NULL REFERENCES public.host_clients(id) ON DELETE CASCADE,
 session_id uuid NOT NULL,
 PRIMARY KEY(client_id,session_id)
);
CREATE INDEX host_client_sessions_by_login ON public.host_client_sessions(session_id);
ALTER TABLE public.host_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.host_client_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_clients,public.host_client_sessions FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.host_session_retired(p_owner uuid,p_session uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT p_session IS NOT NULL AND (
   EXISTS (SELECT 1 FROM public.host_device_sessions s JOIN public.host_devices d ON d.id=s.device_id
           WHERE s.owner_user_id=p_owner AND s.session_id=p_session AND d.state='revoked')
   OR EXISTS (SELECT 1 FROM public.host_client_sessions s JOIN public.host_clients c ON c.id=s.client_id
              WHERE c.owner_user_id=p_owner AND s.session_id=p_session AND c.revoked_at IS NOT NULL))
$$;

-- The service checks proof of possession before either creating or binding a client.
CREATE FUNCTION public.host_client_bind(p_owner uuid,p_client uuid,p_session uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 PERFORM 1 FROM public.host_clients WHERE id=p_client AND owner_user_id=p_owner AND revoked_at IS NULL FOR UPDATE;
 IF NOT FOUND OR p_session IS NULL THEN RAISE EXCEPTION 'client_unavailable' USING ERRCODE='42501'; END IF;
 PERFORM public.host_session_admit(p_owner,p_session);
 INSERT INTO public.host_client_sessions(client_id,session_id) VALUES (p_client,p_session) ON CONFLICT DO NOTHING;
 RETURN true;
END $$;

CREATE FUNCTION public.host_client_register(p_owner uuid,p_key bytea,p_name text,p_platform text,p_session uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result uuid;
BEGIN
 IF p_session IS NULL OR p_key IS NULL OR octet_length(p_key)<>32 OR length(btrim(p_name)) NOT BETWEEN 1 AND 120 THEN
   RAISE EXCEPTION 'invalid_client' USING ERRCODE='22023';
 END IF;
 PERFORM public.host_session_admit(p_owner,p_session);
 PERFORM pg_advisory_xact_lock(hashtextextended(encode(p_key,'hex'),72344));
 SELECT id INTO result FROM public.host_clients WHERE public_key=p_key AND owner_user_id=p_owner AND revoked_at IS NULL;
 IF NOT FOUND THEN
   IF EXISTS(SELECT 1 FROM public.host_clients WHERE public_key=p_key)
      OR EXISTS(SELECT 1 FROM public.host_devices WHERE public_key=p_key OR identity_public_key=p_key) THEN
     RAISE EXCEPTION 'client_unavailable' USING ERRCODE='42501';
   END IF;
   PERFORM pg_advisory_xact_lock(hashtextextended(p_owner::text,72346));
   IF (SELECT count(*) FROM public.host_clients WHERE owner_user_id=p_owner AND revoked_at IS NULL)>=32 THEN
     RAISE EXCEPTION 'client_limit' USING ERRCODE='22023';
   END IF;
   INSERT INTO public.host_clients(owner_user_id,public_key,display_name,platform)
   VALUES(p_owner,p_key,btrim(p_name),p_platform) RETURNING id INTO result;
 END IF;
 PERFORM public.host_client_bind(p_owner,result,p_session);
 RETURN result;
END $$;

CREATE FUNCTION public.host_client_key(p_owner uuid,p_client uuid,p_session uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
 PERFORM public.host_session_admit(p_owner,p_session);
 SELECT jsonb_build_object('public_key',encode(public_key,'hex')) INTO result FROM public.host_clients
 WHERE owner_user_id=p_owner AND id=p_client AND revoked_at IS NULL;
 IF NOT FOUND OR p_session IS NULL THEN RAISE EXCEPTION 'client_unavailable' USING ERRCODE='42501'; END IF;
 RETURN result;
END $$;

CREATE FUNCTION public.host_client_catalog(p_owner uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('client_id',id,'name',display_name,'platform',platform,
   'created_at',created_at) ORDER BY created_at,id),'[]'::jsonb)
 FROM public.host_clients WHERE owner_user_id=p_owner AND revoked_at IS NULL
$$;

CREATE FUNCTION public.host_client_revoke(p_owner uuid,p_client uuid,p_session uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF p_session IS NULL THEN RAISE EXCEPTION 'invalid_client' USING ERRCODE='22023'; END IF;
 PERFORM public.host_session_admit(p_owner,p_session);
 UPDATE public.host_clients SET revoked_at=clock_timestamp()
 WHERE id=p_client AND owner_user_id=p_owner AND revoked_at IS NULL;
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.host_client_register(uuid,bytea,text,text,uuid),
 public.host_client_bind(uuid,uuid,uuid), public.host_client_key(uuid,uuid,uuid),
 public.host_client_catalog(uuid), public.host_client_revoke(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_client_register(uuid,bytea,text,text,uuid),
 public.host_client_bind(uuid,uuid,uuid), public.host_client_key(uuid,uuid,uuid),
 public.host_client_catalog(uuid), public.host_client_revoke(uuid,uuid,uuid) TO service_role;
COMMIT;
