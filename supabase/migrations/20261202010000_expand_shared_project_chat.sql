-- Additive: project-shared group chat sessions on top of existing
-- chat_sessions, agent_runs, and shared default cloud_workbenches.
-- 1. Adds chat_sessions.visibility ('private' | 'project', default 'private')
--    and optional chat_messages.sender_user_id. No new tables required.
-- 2. Private sessions remain strictly bound to chat_sessions.user_id.
-- 3. Project-visible ('project') sessions admit authorized Project members:
--    - any Project role (admin/editor/viewer) may read history, runs, and SSE
--      events;
--    - admin/editor may submit prompts, stop/take over an active run, and
--      approve/reject pending tool calls.
-- 4. Existing RPC signatures remain unchanged for rolling-upgrade safety;
--    new shared sessions pass policy->>'session_visibility' = 'project'.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.chat_sessions
    ADD COLUMN visibility text NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'project'));

ALTER TABLE public.chat_messages
    ADD COLUMN sender_user_id uuid;

CREATE INDEX idx_chat_sessions_agent_visibility_updated
    ON public.chat_sessions (agent_id, visibility, updated_at DESC, id)
    WHERE mode = 'cloud_pi';

-- Internal helper: private sessions admit only their owner; project-shared
-- sessions admit authorized Project members (admin/editor for writes/control,
-- any Project role for reads).
CREATE FUNCTION public._chat_session_user_admitted(
    s public.chat_sessions,
    p_user uuid,
    p_project text,
    p_require_write boolean DEFAULT false
)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF s.id IS NULL OR p_user IS NULL OR p_project IS NULL THEN
        RETURN false;
    END IF;
    IF s.visibility = 'project' THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.access_surfaces a
            WHERE a.id = s.agent_id
              AND a.project_id = p_project
              AND a.kind = 'agent'
        ) THEN
            RETURN false;
        END IF;
        RETURN EXISTS (
            SELECT 1 FROM public.resolve_project_role(p_project, p_user) r
            WHERE NOT coalesce(p_require_write, false)
               OR r.effective_role IN ('admin', 'editor')
        );
    END IF;
    RETURN s.user_id = p_user;
END $$;

REVOKE ALL ON FUNCTION public._chat_session_user_admitted(public.chat_sessions, uuid, text, boolean)
    FROM PUBLIC, anon, authenticated, service_role;

-- Internal helper: attach speaker display metadata and session visibility to a
-- serialized agent_runs row without altering stored prompt text.
CREATE FUNCTION public._agent_run_enrich(r public.agent_runs)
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
        )
    )
$$;

REVOKE ALL ON FUNCTION public._agent_run_enrich(public.agent_runs)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.agent_run_submit(
    p_user uuid,
    p_project text,
    p_agent text,
    p_session text,
    p_request uuid,
    p_digest text,
    p_prompt text,
    p_policy jsonb,
    p_timeout integer
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    r public.agent_runs%ROWTYPE;
    s public.chat_sessions%ROWTYPE;
    sid text;
    req_visibility text;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('agent-submit:' || p_user || ':' || p_project || ':' || p_request, 0));
    SELECT * INTO r FROM public.agent_runs
    WHERE user_id = p_user AND project_id = p_project AND request_id = p_request;
    IF FOUND THEN
        IF r.input_sha256 <> p_digest THEN
            RAISE EXCEPTION 'agent_request_conflict' USING ERRCODE = '22023';
        END IF;
        RETURN public._agent_run_enrich(r);
    END IF;
    IF p_timeout NOT BETWEEN 1 AND 86400 THEN
        RAISE EXCEPTION 'agent_timeout_invalid';
    END IF;
    req_visibility := coalesce(nullif(p_policy->>'session_visibility', ''), 'private');
    IF req_visibility NOT IN ('private', 'project') THEN
        RAISE EXCEPTION 'agent_session_visibility_invalid' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM public.access_surfaces
    WHERE id = p_agent AND project_id = p_project AND kind = 'agent' AND status = 'active';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'agent_unavailable';
    END IF;
    IF p_session IS NULL THEN
        IF req_visibility = 'project' AND NOT EXISTS (
            SELECT 1 FROM public.resolve_project_role(p_project, p_user) role_row
            WHERE role_row.effective_role IN ('admin', 'editor')
        ) THEN
            RAISE EXCEPTION 'agent_session_mismatch' USING ERRCODE = '42501';
        END IF;
        INSERT INTO public.chat_sessions(user_id, agent_id, title, mode, visibility)
        VALUES (p_user, p_agent, left(p_prompt, 80), 'cloud_pi', req_visibility)
        RETURNING id INTO sid;
    ELSE
        SELECT * INTO s FROM public.chat_sessions WHERE id = p_session FOR UPDATE;
        IF NOT FOUND
            OR NOT public._chat_session_user_admitted(s, p_user, p_project, true)
            OR s.agent_id IS DISTINCT FROM p_agent
            OR s.mode <> 'cloud_pi' THEN
            RAISE EXCEPTION 'agent_session_mismatch' USING ERRCODE = '42501';
        END IF;
        sid := s.id;
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.agent_runs
        WHERE session_id = sid AND state IN ('queued', 'running', 'waiting_approval', 'publishing')
    ) THEN
        RAISE EXCEPTION 'agent_session_busy' USING ERRCODE = '55000';
    END IF;
    INSERT INTO public.agent_runs(project_id, agent_id, session_id, user_id, request_id, input_sha256, prompt, policy, deadline)
    VALUES (
        p_project,
        p_agent,
        sid,
        p_user,
        p_request,
        p_digest,
        p_prompt,
        p_policy - 'session_visibility',
        clock_timestamp() + make_interval(secs => p_timeout)
    )
    RETURNING * INTO r;
    INSERT INTO public.chat_messages(session_id, role, content, sender_user_id)
    VALUES (sid, 'user', p_prompt, p_user);
    PERFORM public.agent_run_event(r.id, 'accepted', jsonb_build_object('state', 'queued'));
    SELECT * INTO r FROM public.agent_runs WHERE id = r.id;
    RETURN public._agent_run_enrich(r);
END $$;

CREATE OR REPLACE FUNCTION public.agent_run_execution_view(p_run uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT jsonb_build_object(
        'run', public._agent_run_enrich(r),
        'context', public.agent_run_context(r.user_id, r.project_id, r.agent_id),
        'tools', coalesce((SELECT jsonb_agg(t ORDER BY t.updated_at) FROM public.agent_run_tools t WHERE t.run_id = r.id), '[]'::jsonb),
        'executions', coalesce((SELECT jsonb_agg(e ORDER BY e.fence) FROM public.agent_run_executions e WHERE e.run_id = r.id AND NOT e.cleaned), '[]'::jsonb),
        'previous', (SELECT to_jsonb(p) FROM public.agent_runs p WHERE p.session_id = r.session_id AND p.created_at < r.created_at ORDER BY p.created_at DESC LIMIT 1)
    )
    FROM public.agent_runs r
    WHERE r.id = p_run
$$;

CREATE OR REPLACE FUNCTION public.agent_run_view(p_user uuid, p_run uuid, p_after bigint DEFAULT 0)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT jsonb_build_object(
        'run', public._agent_run_enrich(r),
        'facts', public.authorization_project_facts(r.project_id, p_user),
        'surface', to_jsonb(a),
        'revision', public.authorization_revision_token(r.project_id),
        'tools', coalesce((SELECT jsonb_agg(t ORDER BY t.updated_at) FROM public.agent_run_tools t WHERE t.run_id = r.id), '[]'::jsonb),
        'events', coalesce((
            SELECT jsonb_agg(e ORDER BY e.sequence) FROM (
                SELECT * FROM public.agent_run_events
                WHERE run_id = r.id AND sequence > p_after AND sequence <= r.sequence
                ORDER BY sequence LIMIT 64
            ) e
        ), '[]'::jsonb)
    )
    FROM public.agent_runs r
    JOIN public.access_surfaces a ON a.id = r.agent_id
    JOIN public.chat_sessions s ON s.id = r.session_id
    WHERE r.id = p_run
      AND (r.user_id = p_user OR public._chat_session_user_admitted(s, p_user, r.project_id, false))
$$;

CREATE OR REPLACE FUNCTION public.agent_run_session_view(
    p_user uuid,
    p_session text,
    p_limit integer DEFAULT 50,
    p_before timestamptz DEFAULT NULL
)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
    WITH rows AS (
        SELECT r.*
        FROM public.agent_runs r
        JOIN public.chat_sessions s ON s.id = r.session_id
        WHERE r.session_id = p_session
          AND (r.user_id = p_user OR public._chat_session_user_admitted(s, p_user, r.project_id, false))
          AND (p_before IS NULL OR r.created_at < p_before)
        ORDER BY r.created_at DESC
        LIMIT least(greatest(p_limit, 1), 100)
    ),
    first AS (
        SELECT * FROM rows ORDER BY created_at DESC LIMIT 1
    )
    SELECT jsonb_build_object(
        'runs', (SELECT jsonb_agg(public._agent_run_enrich(r) ORDER BY r.created_at DESC) FROM rows r),
        'facts', public.authorization_project_facts(f.project_id, p_user),
        'surface', to_jsonb(a)
    )
    FROM first f
    JOIN public.access_surfaces a ON a.id = f.agent_id
$$;

CREATE OR REPLACE FUNCTION public.agent_run_history_view(
    p_user uuid,
    p_project text,
    p_agent text,
    p_limit integer DEFAULT 50
)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT jsonb_build_object(
        'facts', public.authorization_project_facts(p_project, p_user),
        'surface', to_jsonb(a),
        'sessions', coalesce((
            SELECT jsonb_agg(s ORDER BY s.updated_at DESC, s.id)
            FROM (
                SELECT
                    cs.id,
                    cs.agent_id,
                    cs.title,
                    cs.mode,
                    cs.visibility,
                    cs.user_id AS owner_user_id,
                    (
                        SELECT coalesce(nullif(p.display_name, ''), p.email)
                        FROM public.profiles p
                        WHERE p.user_id = cs.user_id
                    ) AS owner_name,
                    cs.created_at,
                    cs.updated_at
                FROM public.chat_sessions cs
                WHERE cs.agent_id = p_agent
                  AND cs.mode = 'cloud_pi'
                  AND (
                      cs.user_id = p_user
                      OR (
                          cs.visibility = 'project'
                          AND public._chat_session_user_admitted(cs, p_user, p_project, false)
                      )
                  )
                ORDER BY cs.updated_at DESC, cs.id
                LIMIT least(greatest(p_limit, 1), 200)
            ) s
        ), '[]'::jsonb)
    )
    FROM public.access_surfaces a
    WHERE a.id = p_agent AND a.project_id = p_project AND a.kind = 'agent'
$$;

CREATE OR REPLACE FUNCTION public.agent_run_command(
    p_run uuid,
    p_user uuid,
    p_command text,
    p_call text DEFAULT NULL,
    p_decision uuid DEFAULT NULL,
    p_allow boolean DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    r public.agent_runs%ROWTYPE;
    t public.agent_run_tools%ROWTYPE;
    decision text;
BEGIN
    SELECT r.* INTO r
    FROM public.agent_runs r
    JOIN public.chat_sessions s ON s.id = r.session_id
    WHERE r.id = p_run
      AND (r.user_id = p_user OR public._chat_session_user_admitted(s, p_user, r.project_id, true))
    FOR UPDATE OF r;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'agent_run_not_found' USING ERRCODE = '42501';
    END IF;
    IF p_command = 'stop' THEN
        IF r.state IN ('queued', 'running', 'waiting_approval', 'publishing') AND NOT r.stop_requested THEN
            UPDATE public.agent_runs SET stop_requested = true WHERE id = p_run;
            PERFORM public.agent_run_event(p_run, 'stop_requested', jsonb_build_object('by_user_id', p_user));
        END IF;
    ELSIF p_command = 'approve' THEN
        IF p_decision IS NULL OR p_allow IS NULL THEN
            RAISE EXCEPTION 'agent_approval_unavailable';
        END IF;
        SELECT * INTO t FROM public.agent_run_tools WHERE run_id = p_run AND call_id = p_call FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'agent_tool_not_found';
        END IF;
        decision := CASE WHEN p_allow THEN 'approved' ELSE 'rejected' END;
        IF t.decision_id IS NOT NULL THEN
            IF t.decision_id <> p_decision OR (t.state = 'rejected') <> NOT p_allow THEN
                RAISE EXCEPTION 'agent_approval_conflict';
            END IF;
        ELSE
            IF t.state <> 'waiting' OR r.stop_requested OR r.state NOT IN ('running', 'waiting_approval') THEN
                RAISE EXCEPTION 'agent_approval_unavailable';
            END IF;
            UPDATE public.agent_run_tools
            SET state = decision, decision_id = p_decision, updated_at = clock_timestamp()
            WHERE run_id = p_run AND call_id = p_call;
            PERFORM public.agent_run_event(p_run, 'approval', jsonb_build_object('call_id', p_call, 'state', decision, 'by_user_id', p_user));
        END IF;
    ELSE
        RAISE EXCEPTION 'agent_command_invalid';
    END IF;
    SELECT * INTO r FROM public.agent_runs WHERE id = p_run;
    RETURN public._agent_run_enrich(r);
END $$;

CREATE OR REPLACE FUNCTION public.agent_run_command_context(
    p_run uuid,
    p_user uuid,
    p_command text,
    p_revision jsonb,
    p_call text DEFAULT NULL,
    p_decision uuid DEFAULT NULL,
    p_allow boolean DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE r public.agent_runs%ROWTYPE;
BEGIN
    SELECT r.* INTO r
    FROM public.agent_runs r
    JOIN public.chat_sessions s ON s.id = r.session_id
    WHERE r.id = p_run
      AND (r.user_id = p_user OR public._chat_session_user_admitted(s, p_user, r.project_id, true))
    FOR UPDATE OF r;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'agent_run_not_found' USING ERRCODE = '42501';
    END IF;
    PERFORM public.authorization_assert_revision(r.project_id, p_revision);
    IF p_command = 'approve' AND r.policy->'revision' IS DISTINCT FROM p_revision THEN
        RAISE EXCEPTION 'agent_context_changed' USING ERRCODE = 'P0001';
    END IF;
    RETURN public.agent_run_command(p_run, p_user, p_command, p_call, p_decision, p_allow);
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
