-- Additive: task-level visibility toggling (owner lock/unlock after creation)
-- and explicit task ownership takeover on project-shared Cloud sessions.
-- 1. Enriches _agent_run_enrich with session_owner_user_id and session_owner_name
--    so clients always know the current task owner alongside each run's sender.
-- 2. Adds agent_run_session_visibility(p_user, p_session, p_visibility): only the
--    current session owner may lock ('private') or unlock ('project').
-- 3. Adds agent_run_session_takeover(p_user, p_session): any authorized project
--    admin/editor may take over a 'project'-visible task, transferring
--    chat_sessions.user_id to themselves and requesting stop on any active run.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE OR REPLACE FUNCTION public._agent_run_enrich(r public.agent_runs)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT to_jsonb(r) || jsonb_build_object(
        'sender_name', (
            SELECT coalesce(nullif(p.display_name, ''), p.email)
            FROM public.profiles p
            WHERE p.user_id = r.user_id
        ),
        'sender_avatar_url', (
            SELECT p.avatar_url
            FROM public.profiles p
            WHERE p.user_id = r.user_id
        ),
        'session_visibility', coalesce(
            (SELECT s.visibility FROM public.chat_sessions s WHERE s.id = r.session_id),
            'private'
        ),
        'session_owner_user_id', (
            SELECT s.user_id FROM public.chat_sessions s WHERE s.id = r.session_id
        ),
        'session_owner_name', (
            SELECT coalesce(nullif(p.display_name, ''), p.email)
            FROM public.chat_sessions s
            JOIN public.profiles p ON p.user_id = s.user_id
            WHERE s.id = r.session_id
        )
    )
$$;

REVOKE ALL ON FUNCTION public._agent_run_enrich(public.agent_runs)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.agent_run_session_visibility(
    p_user uuid,
    p_session text,
    p_visibility text
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    s public.chat_sessions%ROWTYPE;
    a public.access_surfaces%ROWTYPE;
    owner_display text;
BEGIN
    IF p_visibility NOT IN ('private', 'project') THEN
        RAISE EXCEPTION 'agent_session_visibility_invalid' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO s
    FROM public.chat_sessions
    WHERE id = p_session AND mode = 'cloud_pi'
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT * INTO a
    FROM public.access_surfaces
    WHERE id = s.agent_id AND kind = 'agent';
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF s.user_id <> p_user THEN
        RAISE EXCEPTION 'agent_session_not_owner' USING ERRCODE = '42501';
    END IF;
    IF p_visibility = 'project' AND NOT EXISTS (
        SELECT 1 FROM public.resolve_project_role(a.project_id, p_user) r
        WHERE r.effective_role IN ('admin', 'editor')
    ) THEN
        RAISE EXCEPTION 'agent_session_mismatch' USING ERRCODE = '42501';
    END IF;
    IF s.visibility IS DISTINCT FROM p_visibility THEN
        UPDATE public.chat_sessions
        SET visibility = p_visibility, updated_at = clock_timestamp()
        WHERE id = p_session
        RETURNING * INTO s;
    END IF;
    SELECT coalesce(nullif(p.display_name, ''), p.email) INTO owner_display
    FROM public.profiles p
    WHERE p.user_id = s.user_id;
    RETURN jsonb_build_object(
        'facts', public.authorization_project_facts(a.project_id, p_user),
        'surface', to_jsonb(a),
        'session', jsonb_build_object(
            'id', s.id,
            'agent_id', s.agent_id,
            'title', s.title,
            'mode', s.mode,
            'visibility', s.visibility,
            'owner_user_id', s.user_id,
            'owner_name', owner_display,
            'created_at', s.created_at,
            'updated_at', s.updated_at
        )
    );
END $$;

CREATE OR REPLACE FUNCTION public.agent_run_session_takeover(
    p_user uuid,
    p_session text
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    s public.chat_sessions%ROWTYPE;
    a public.access_surfaces%ROWTYPE;
    active_run public.agent_runs%ROWTYPE;
    prev_owner_id uuid;
    prev_owner_name text;
    new_owner_name text;
BEGIN
    SELECT * INTO s
    FROM public.chat_sessions
    WHERE id = p_session AND mode = 'cloud_pi'
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT * INTO a
    FROM public.access_surfaces
    WHERE id = s.agent_id AND kind = 'agent';
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF s.user_id <> p_user AND NOT (
        s.visibility = 'project'
        AND public._chat_session_user_admitted(s, p_user, a.project_id, true)
    ) THEN
        RAISE EXCEPTION 'agent_session_mismatch' USING ERRCODE = '42501';
    END IF;
    prev_owner_id := s.user_id;
    SELECT coalesce(nullif(p.display_name, ''), p.email) INTO prev_owner_name
    FROM public.profiles p
    WHERE p.user_id = prev_owner_id;
    IF s.user_id IS DISTINCT FROM p_user THEN
        -- Request stop on any in-flight run owned by the previous owner so
        -- the new owner can immediately continue without hitting busy conflicts.
        FOR active_run IN
            SELECT * FROM public.agent_runs
            WHERE session_id = p_session
              AND state IN ('queued', 'running', 'waiting_approval', 'publishing')
              AND NOT stop_requested
            FOR UPDATE
        LOOP
            UPDATE public.agent_runs SET stop_requested = true WHERE id = active_run.id;
            PERFORM public.agent_run_event(
                active_run.id,
                'stop_requested',
                jsonb_build_object('by_user_id', p_user, 'reason', 'takeover')
            );
        END LOOP;
        UPDATE public.chat_sessions
        SET user_id = p_user, updated_at = clock_timestamp()
        WHERE id = p_session
        RETURNING * INTO s;
    END IF;
    SELECT coalesce(nullif(p.display_name, ''), p.email) INTO new_owner_name
    FROM public.profiles p
    WHERE p.user_id = s.user_id;
    RETURN jsonb_build_object(
        'facts', public.authorization_project_facts(a.project_id, p_user),
        'surface', to_jsonb(a),
        'previous_owner_user_id', prev_owner_id,
        'previous_owner_name', prev_owner_name,
        'session', jsonb_build_object(
            'id', s.id,
            'agent_id', s.agent_id,
            'title', s.title,
            'mode', s.mode,
            'visibility', s.visibility,
            'owner_user_id', s.user_id,
            'owner_name', new_owner_name,
            'created_at', s.created_at,
            'updated_at', s.updated_at
        )
    );
END $$;

DO $$ DECLARE f record; BEGIN
    FOR f IN
        SELECT oid::regprocedure AS signature
        FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'agent_run_%'
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.signature);
    END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
