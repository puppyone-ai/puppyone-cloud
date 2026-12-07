-- Removing a computer also retires the sign-in sessions it used.
--
-- A removed computer keeps its account sign-in. Without this, its app would
-- generate a fresh device key and register itself again as a "new" computer
-- on the next request, undoing the removal. Every sign-in session that proves
-- itself as one of the owner's computers is remembered here; once that
-- computer is removed, the same sign-in session can neither register another
-- computer nor act as one. Signing in again (a new session) is the way back.
--
-- Additive only: one new service-only table and five service-only functions.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_device_sessions (
 device_id uuid NOT NULL REFERENCES public.host_devices(id) ON DELETE CASCADE,
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 session_id uuid NOT NULL,
 first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (device_id, session_id)
);
CREATE INDEX host_device_sessions_owner_session ON public.host_device_sessions(owner_user_id, session_id);

ALTER TABLE public.host_device_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_device_sessions FROM PUBLIC, anon, authenticated, service_role;

-- True when p_session has acted as one of p_owner's computers that is now removed.
CREATE FUNCTION public.host_session_retired(p_owner uuid, p_session uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT p_session IS NOT NULL AND EXISTS (
   SELECT 1 FROM public.host_device_sessions s
   JOIN public.host_devices d ON d.id = s.device_id
   WHERE s.owner_user_id = p_owner AND s.session_id = p_session AND d.state = 'revoked')
$$;

-- Refuses a retired sign-in session (PT403): Computer access is closed to a removed
-- computer's sign-in until it signs in again.
CREATE FUNCTION public.host_session_admit(p_owner uuid, p_session uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.host_session_retired(p_owner, p_session) THEN
   RAISE EXCEPTION 'host_session_revoked' USING ERRCODE='PT403';
 END IF;
 RETURN true;
END $$;

-- The calling computer's registered key, if the computer is active and the
-- sign-in session has not been retired. Read-only: the session is bound to the
-- computer only after its signature checks out (host_caller_bind).
CREATE FUNCTION public.host_caller_key(p_owner uuid, p_device uuid, p_session uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF public.host_session_retired(p_owner, p_session) THEN
   RAISE EXCEPTION 'host_session_revoked' USING ERRCODE='PT403';
 END IF;
 SELECT jsonb_build_object('public_key', encode(public_key, 'hex'), 'revision', revision) INTO result
 FROM public.host_devices WHERE id = p_device AND owner_user_id = p_owner AND state = 'active';
 IF result IS NULL THEN RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501'; END IF;
 RETURN result;
END $$;

-- Remembers that p_session has proved itself as p_device (idempotent).
CREATE FUNCTION public.host_caller_bind(p_owner uuid, p_device uuid, p_session uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF p_session IS NULL THEN RETURN false; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501';
 END IF;
 INSERT INTO public.host_device_sessions(device_id, owner_user_id, session_id)
 VALUES (p_device, p_owner, p_session) ON CONFLICT DO NOTHING;
 RETURN true;
END $$;

-- host_device_register, refused for a retired sign-in session, and binding the
-- registering session to the computer it registers.
CREATE FUNCTION public.host_device_register_session(
  p_owner uuid, p_key bytea, p_name text, p_platform text, p_session uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result uuid;
BEGIN
 IF public.host_session_retired(p_owner, p_session) THEN
   RAISE EXCEPTION 'host_session_revoked' USING ERRCODE='PT403';
 END IF;
 result := public.host_device_register(p_owner, p_key, p_name, p_platform);
 IF p_session IS NOT NULL THEN
   INSERT INTO public.host_device_sessions(device_id, owner_user_id, session_id)
   VALUES (result, p_owner, p_session) ON CONFLICT DO NOTHING;
 END IF;
 RETURN result;
END $$;

REVOKE ALL ON FUNCTION
  public.host_session_retired(uuid, uuid),
  public.host_session_admit(uuid, uuid),
  public.host_caller_key(uuid, uuid, uuid),
  public.host_caller_bind(uuid, uuid, uuid),
  public.host_device_register_session(uuid, bytea, text, text, uuid)
FROM PUBLIC, anon, authenticated;

-- Internal helper: only the functions above call it.
REVOKE ALL ON FUNCTION public.host_session_retired(uuid, uuid) FROM service_role;

GRANT EXECUTE ON FUNCTION
  public.host_session_admit(uuid, uuid),
  public.host_caller_key(uuid, uuid, uuid),
  public.host_caller_bind(uuid, uuid, uuid),
  public.host_device_register_session(uuid, bytea, text, text, uuid)
TO service_role;

COMMIT;
