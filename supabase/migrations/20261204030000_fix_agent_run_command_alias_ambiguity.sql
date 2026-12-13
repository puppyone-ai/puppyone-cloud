-- Additive fix: resolve PL/pgSQL variable vs table-alias ambiguity ("r") in
-- agent_run_command and agent_run_command_context introduced in
-- 20261202010000_expand_shared_project_chat.sql.
-- Existing function signatures and security boundaries are unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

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
    SELECT ar.* INTO r
    FROM public.agent_runs ar
    JOIN public.chat_sessions cs ON cs.id = ar.session_id
    WHERE ar.id = p_run
      AND (ar.user_id = p_user OR public._chat_session_user_admitted(cs, p_user, ar.project_id, true))
    FOR UPDATE OF ar;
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
    SELECT ar.* INTO r
    FROM public.agent_runs ar
    JOIN public.chat_sessions cs ON cs.id = ar.session_id
    WHERE ar.id = p_run
      AND (ar.user_id = p_user OR public._chat_session_user_admitted(cs, p_user, ar.project_id, true))
    FOR UPDATE OF ar;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'agent_run_not_found' USING ERRCODE = '42501';
    END IF;
    PERFORM public.authorization_assert_revision(r.project_id, p_revision);
    IF p_command = 'approve' AND r.policy->'revision' IS DISTINCT FROM p_revision THEN
        RAISE EXCEPTION 'agent_context_changed' USING ERRCODE = 'P0001';
    END IF;
    RETURN public.agent_run_command(p_run, p_user, p_command, p_call, p_decision, p_allow);
END $$;

REVOKE ALL ON FUNCTION public.agent_run_command(uuid, uuid, text, text, uuid, boolean)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_run_command(uuid, uuid, text, text, uuid, boolean)
    TO service_role;

REVOKE ALL ON FUNCTION public.agent_run_command_context(uuid, uuid, text, jsonb, text, uuid, boolean)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_run_command_context(uuid, uuid, text, jsonb, text, uuid, boolean)
    TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
