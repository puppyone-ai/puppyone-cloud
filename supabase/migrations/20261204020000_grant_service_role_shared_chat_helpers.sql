-- Additive: grant service_role EXECUTE on the internal shared-chat helper
-- functions invoked by SECURITY INVOKER agent_run_* RPCs (agent_run_submit,
-- agent_run_view, agent_run_execution_view, agent_run_session_view,
-- agent_run_history_view, agent_run_command, agent_run_command_context,
-- agent_run_session_takeover) while keeping PUBLIC, anon, and authenticated
-- strictly revoked.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

REVOKE ALL ON FUNCTION public._chat_session_user_admitted(public.chat_sessions, uuid, text, boolean)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._chat_session_user_admitted(public.chat_sessions, uuid, text, boolean)
    TO service_role;

REVOKE ALL ON FUNCTION public._agent_run_enrich(public.agent_runs)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._agent_run_enrich(public.agent_runs)
    TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
