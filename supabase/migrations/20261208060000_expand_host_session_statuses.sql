-- Additive session status plane + window lease for cross-machine local Agents (Phase 1).
-- Stores ONLY opaque identifiers (device_id, folder_id, session_id), coarse
-- lifecycle state, monotonic (generation, revision), and timestamps. Zero titles,
-- paths, prompts, or conversation content are ever stored here.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_session_statuses (
 device_id uuid NOT NULL REFERENCES public.host_devices(id) ON DELETE CASCADE,
 session_id text NOT NULL CHECK (session_id ~ '^[A-Za-z0-9:._-]{1,128}$'),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 folder_id uuid NOT NULL REFERENCES public.host_folders(id) ON DELETE CASCADE,
 state text NOT NULL CHECK (state IN ('running','needs_approval','needs_answer','finished','failed')),
 generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
 revision bigint NOT NULL CHECK (revision >= 0),
 occurred_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (device_id, session_id)
);
CREATE INDEX host_session_statuses_owner ON public.host_session_statuses(owner_user_id, device_id);

ALTER TABLE public.host_session_statuses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_session_statuses FROM PUBLIC, anon, authenticated, service_role;

-- Tracks whether the PuppyOne desktop Window (which hosts the single Agent runtime)
-- is currently alive on each device, independent of the background Host daemon lease.
CREATE TABLE public.host_window_leases (
 device_id uuid PRIMARY KEY REFERENCES public.host_devices(id) ON DELETE CASCADE,
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 lease_until timestamptz NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE public.host_window_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_window_leases FROM PUBLIC, anon, authenticated, service_role;

-- Reports a single session status transition for one of the owner's active devices.
-- Only applies when no row exists or (p_generation, p_revision) > (existing.generation, existing.revision).
-- State 'closed' removes the row; older/equal versions are ignored.
CREATE FUNCTION public.host_session_status_report(
  p_owner uuid,
  p_device uuid,
  p_folder uuid,
  p_session_id text,
  p_state text,
  p_generation bigint,
  p_revision bigint,
  p_occurred_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
 existing public.host_session_statuses;
BEGIN
 IF p_owner IS NULL OR p_device IS NULL OR p_folder IS NULL
   OR p_session_id IS NULL OR p_session_id !~ '^[A-Za-z0-9:._-]{1,128}$'
   OR p_state IS NULL OR p_state NOT IN ('running','needs_approval','needs_answer','finished','failed','closed')
   OR p_generation IS NULL OR p_generation < 0
   OR p_revision IS NULL OR p_revision < 0
   OR p_occurred_at IS NULL THEN
   RAISE EXCEPTION 'host_invalid_status' USING ERRCODE = '22023';
 END IF;

 IF p_state = 'closed' THEN
   PERFORM 1
   FROM public.host_devices d
   JOIN public.host_folders f ON f.device_id = d.id
   WHERE d.id = p_device
     AND d.owner_user_id = p_owner
     AND d.state <> 'revoked'
     AND f.id = p_folder;
 ELSE
   PERFORM 1
   FROM public.host_devices d
   JOIN public.host_folders f ON f.device_id = d.id
   WHERE d.id = p_device
     AND d.owner_user_id = p_owner
     AND d.state = 'active'
     AND f.id = p_folder
     AND f.state = 'active'
     AND 'folder.agent' = ANY(f.capabilities);
 END IF;
 IF NOT FOUND THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;

 -- Any report coming from a live Window implicitly renews its 30s window lease.
 INSERT INTO public.host_window_leases (device_id, owner_user_id, lease_until, updated_at)
 VALUES (p_device, p_owner, clock_timestamp() + interval '30 seconds', clock_timestamp())
 ON CONFLICT (device_id) DO UPDATE SET
   owner_user_id = EXCLUDED.owner_user_id,
   lease_until = greatest(public.host_window_leases.lease_until, EXCLUDED.lease_until),
   updated_at = clock_timestamp();

 SELECT * INTO existing
 FROM public.host_session_statuses
 WHERE device_id = p_device AND session_id = p_session_id
 FOR UPDATE;

 IF FOUND AND (p_generation, p_revision) <= (existing.generation, existing.revision) THEN
   RETURN jsonb_build_object(
     'applied', false,
     'removed', false,
     'device_id', p_device,
     'folder_id', existing.folder_id,
     'session_id', p_session_id,
     'state', existing.state,
     'generation', existing.generation,
     'revision', existing.revision,
     'occurred_at', existing.occurred_at
   );
 END IF;

 IF p_state = 'closed' THEN
   DELETE FROM public.host_session_statuses
   WHERE device_id = p_device AND session_id = p_session_id;
   RETURN jsonb_build_object(
     'applied', true,
     'removed', true,
     'device_id', p_device,
     'folder_id', p_folder,
     'session_id', p_session_id,
     'state', 'closed',
     'generation', p_generation,
     'revision', p_revision,
     'occurred_at', p_occurred_at
   );
 END IF;

 INSERT INTO public.host_session_statuses (
   device_id, session_id, owner_user_id, folder_id, state, generation, revision, occurred_at, updated_at
 )
 VALUES (
   p_device, p_session_id, p_owner, p_folder, p_state, p_generation, p_revision, p_occurred_at, clock_timestamp()
 )
 ON CONFLICT (device_id, session_id) DO UPDATE SET
   folder_id = EXCLUDED.folder_id,
   state = EXCLUDED.state,
   generation = EXCLUDED.generation,
   revision = EXCLUDED.revision,
   occurred_at = EXCLUDED.occurred_at,
   updated_at = clock_timestamp()
 WHERE (EXCLUDED.generation, EXCLUDED.revision) > (public.host_session_statuses.generation, public.host_session_statuses.revision);

 RETURN jsonb_build_object(
   'applied', true,
   'removed', false,
   'device_id', p_device,
   'folder_id', p_folder,
   'session_id', p_session_id,
   'state', p_state,
   'generation', p_generation,
   'revision', p_revision,
   'occurred_at', p_occurred_at
 );
END $$;

-- Reconciles a snapshot of shared-agent sessions on one active device.
-- Higher (generation, revision) overwrites; older/equal versions are ignored.
-- When p_complete is FALSE, missing sessions are NEVER deleted.
-- When p_complete is TRUE, sessions absent from p_entries are removed.
CREATE FUNCTION public.host_session_status_snapshot(
  p_owner uuid,
  p_device uuid,
  p_entries jsonb,
  p_complete boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
 item jsonb;
 v_folder uuid;
 v_session_id text;
 v_state text;
 v_generation bigint;
 v_revision bigint;
 v_occurred_at timestamptz;
 existing public.host_session_statuses;
 kept_ids text[] := ARRAY[]::text[];
 applied jsonb := '[]'::jsonb;
 removed jsonb := '[]'::jsonb;
 gone record;
BEGIN
 IF p_owner IS NULL OR p_device IS NULL OR p_complete IS NULL
   OR p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array'
   OR jsonb_array_length(p_entries) > 512 THEN
   RAISE EXCEPTION 'host_invalid_status' USING ERRCODE = '22023';
 END IF;

 PERFORM 1
 FROM public.host_devices
 WHERE id = p_device AND owner_user_id = p_owner AND state = 'active'
 FOR UPDATE;
 IF NOT FOUND THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;

 INSERT INTO public.host_window_leases (device_id, owner_user_id, lease_until, updated_at)
 VALUES (p_device, p_owner, clock_timestamp() + interval '30 seconds', clock_timestamp())
 ON CONFLICT (device_id) DO UPDATE SET
   owner_user_id = EXCLUDED.owner_user_id,
   lease_until = greatest(public.host_window_leases.lease_until, EXCLUDED.lease_until),
   updated_at = clock_timestamp();

 FOR item IN SELECT value FROM jsonb_array_elements(p_entries) LOOP
   IF jsonb_typeof(item) <> 'object' THEN
     RAISE EXCEPTION 'host_invalid_status' USING ERRCODE = '22023';
   END IF;
   BEGIN
     v_folder := (item->>'folder_id')::uuid;
     v_generation := coalesce((item->>'generation')::bigint, 0);
     v_revision := (item->>'revision')::bigint;
     v_occurred_at := (item->>'occurred_at')::timestamptz;
   EXCEPTION WHEN OTHERS THEN
     RAISE EXCEPTION 'host_invalid_status' USING ERRCODE = '22023';
   END;
   v_session_id := item->>'session_id';
   v_state := item->>'state';

   IF v_folder IS NULL OR v_generation IS NULL OR v_generation < 0
     OR v_revision IS NULL OR v_revision < 0 OR v_occurred_at IS NULL
     OR v_session_id IS NULL OR v_session_id !~ '^[A-Za-z0-9:._-]{1,128}$'
     OR v_state IS NULL OR v_state NOT IN ('running','needs_approval','needs_answer','finished','failed') THEN
     RAISE EXCEPTION 'host_invalid_status' USING ERRCODE = '22023';
   END IF;

   PERFORM 1
   FROM public.host_folders f
   WHERE f.id = v_folder
     AND f.device_id = p_device
     AND f.state = 'active'
     AND 'folder.agent' = ANY(f.capabilities);
   IF NOT FOUND THEN
     RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
   END IF;

   kept_ids := array_append(kept_ids, v_session_id);

   SELECT * INTO existing
   FROM public.host_session_statuses
   WHERE device_id = p_device AND session_id = v_session_id
   FOR UPDATE;

   IF NOT FOUND OR (v_generation, v_revision) > (existing.generation, existing.revision) THEN
     INSERT INTO public.host_session_statuses (
       device_id, session_id, owner_user_id, folder_id, state, generation, revision, occurred_at, updated_at
     )
     VALUES (
       p_device, v_session_id, p_owner, v_folder, v_state, v_generation, v_revision, v_occurred_at, clock_timestamp()
     )
     ON CONFLICT (device_id, session_id) DO UPDATE SET
       folder_id = EXCLUDED.folder_id,
       state = EXCLUDED.state,
       generation = EXCLUDED.generation,
       revision = EXCLUDED.revision,
       occurred_at = EXCLUDED.occurred_at,
       updated_at = clock_timestamp()
     WHERE (EXCLUDED.generation, EXCLUDED.revision) > (public.host_session_statuses.generation, public.host_session_statuses.revision);

     applied := applied || jsonb_build_array(jsonb_build_object(
       'device_id', p_device,
       'folder_id', v_folder,
       'session_id', v_session_id,
       'state', v_state,
       'generation', v_generation,
       'revision', v_revision,
       'occurred_at', v_occurred_at
     ));
   END IF;
 END LOOP;

 IF p_complete IS TRUE THEN
   FOR gone IN
     DELETE FROM public.host_session_statuses
     WHERE device_id = p_device
       AND owner_user_id = p_owner
       AND NOT (session_id = ANY(kept_ids))
     RETURNING folder_id, session_id, generation, revision
   LOOP
     removed := removed || jsonb_build_array(jsonb_build_object(
       'device_id', p_device,
       'folder_id', gone.folder_id,
       'session_id', gone.session_id,
       'state', 'closed',
       'generation', gone.generation,
       'revision', gone.revision + 1,
       'occurred_at', clock_timestamp()
     ));
   END LOOP;
 END IF;

 RETURN jsonb_build_object(
   'complete', p_complete,
   'applied', applied,
   'removed', removed
 );
END $$;

-- Renews the desktop Window's liveness lease (default 30s).
CREATE FUNCTION public.host_window_lease_renew(
  p_owner uuid,
  p_device uuid,
  p_lease_seconds integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
 v_was_online boolean := false;
 v_host_online boolean := false;
 v_until timestamptz;
BEGIN
 IF p_owner IS NULL OR p_device IS NULL OR p_lease_seconds IS NULL
   OR p_lease_seconds < 5 OR p_lease_seconds > 120 THEN
   RAISE EXCEPTION 'host_invalid_status' USING ERRCODE = '22023';
 END IF;

 PERFORM 1
 FROM public.host_devices
 WHERE id = p_device AND owner_user_id = p_owner AND state = 'active';
 IF NOT FOUND THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;

 SELECT coalesce(lease_until > clock_timestamp(), false) INTO v_was_online
 FROM public.host_window_leases
 WHERE device_id = p_device;

 v_until := clock_timestamp() + make_interval(secs => p_lease_seconds);

 INSERT INTO public.host_window_leases (device_id, owner_user_id, lease_until, updated_at)
 VALUES (p_device, p_owner, v_until, clock_timestamp())
 ON CONFLICT (device_id) DO UPDATE SET
   owner_user_id = EXCLUDED.owner_user_id,
   lease_until = EXCLUDED.lease_until,
   updated_at = clock_timestamp();

 SELECT coalesce(lease_until > clock_timestamp(), false) INTO v_host_online
 FROM public.host_connections
 WHERE device_id = p_device;

 RETURN jsonb_build_object(
   'device_id', p_device,
   'online', coalesce(v_host_online, false),
   'window_online', true,
   'was_online', coalesce(v_was_online, false),
   'lease_until', v_until
 );
END $$;

-- Immediately marks the desktop Window offline on graceful app exit without
-- deleting session status rows (Host daemon may still serve Channel 2 files).
CREATE FUNCTION public.host_window_lease_close(
  p_owner uuid,
  p_device uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
 v_was_online boolean := false;
 v_host_online boolean := false;
BEGIN
 IF p_owner IS NULL OR p_device IS NULL THEN
   RAISE EXCEPTION 'host_invalid_status' USING ERRCODE = '22023';
 END IF;

 PERFORM 1
 FROM public.host_devices
 WHERE id = p_device AND owner_user_id = p_owner AND state <> 'revoked';
 IF NOT FOUND THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;

 SELECT coalesce(lease_until > clock_timestamp(), false) INTO v_was_online
 FROM public.host_window_leases
 WHERE device_id = p_device;

 DELETE FROM public.host_window_leases
 WHERE device_id = p_device AND owner_user_id = p_owner;

 SELECT coalesce(lease_until > clock_timestamp(), false) INTO v_host_online
 FROM public.host_connections
 WHERE device_id = p_device;

 RETURN jsonb_build_object(
   'device_id', p_device,
   'online', coalesce(v_host_online, false),
   'window_online', false,
   'was_online', coalesce(v_was_online, false)
 );
END $$;

-- Lists all non-revoked devices of p_owner with both Host online status and
-- desktop Window online status, plus their shared-agent session statuses.
-- When the Host lease has expired, sessions project as 'unknown'.
-- When the Host is online but the Window lease has expired, sessions project
-- as 'app_not_running'. Neither case ever deletes stored status rows.
CREATE FUNCTION public.host_session_statuses_list(p_owner uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
 SELECT coalesce(
   jsonb_agg(
     jsonb_build_object(
       'id', d.id,
       'name', d.display_name,
       'platform', d.platform,
       'state', d.state,
       'online', coalesce(c.lease_until > clock_timestamp(), false),
       'window_online', coalesce(w.lease_until > clock_timestamp(), false),
       'last_seen_at', greatest(d.last_seen_at, c.renewed_at, w.updated_at),
       'sessions', coalesce(
         (
           SELECT jsonb_agg(
             jsonb_build_object(
               'folder_id', s.folder_id,
               'session_id', s.session_id,
               'state', CASE
                 WHEN NOT coalesce(c.lease_until > clock_timestamp(), false) THEN 'unknown'
                 WHEN NOT coalesce(w.lease_until > clock_timestamp(), false) THEN 'app_not_running'
                 ELSE s.state
               END,
               'generation', s.generation,
               'revision', s.revision,
               'occurred_at', s.occurred_at,
               'updated_at', s.updated_at
             )
             ORDER BY s.occurred_at DESC, s.session_id
           )
           FROM public.host_session_statuses s
           JOIN public.host_folders f ON f.id = s.folder_id
           WHERE s.device_id = d.id
             AND s.owner_user_id = p_owner
             AND f.state = 'active'
             AND 'folder.agent' = ANY(f.capabilities)
         ),
         '[]'::jsonb
       )
     )
     ORDER BY d.created_at, d.id
   ),
   '[]'::jsonb
 )
 FROM public.host_devices d
 LEFT JOIN public.host_connections c ON c.device_id = d.id
 LEFT JOIN public.host_window_leases w ON w.device_id = d.id
 WHERE d.owner_user_id = p_owner AND d.state <> 'revoked'
$$;

REVOKE ALL ON FUNCTION
  public.host_session_status_report(uuid, uuid, uuid, text, text, bigint, bigint, timestamptz),
  public.host_session_status_snapshot(uuid, uuid, jsonb, boolean),
  public.host_window_lease_renew(uuid, uuid, integer),
  public.host_window_lease_close(uuid, uuid),
  public.host_session_statuses_list(uuid)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.host_session_status_report(uuid, uuid, uuid, text, text, bigint, bigint, timestamptz),
  public.host_session_status_snapshot(uuid, uuid, jsonb, boolean),
  public.host_window_lease_renew(uuid, uuid, integer),
  public.host_window_lease_close(uuid, uuid),
  public.host_session_statuses_list(uuid)
TO service_role;

COMMIT;
