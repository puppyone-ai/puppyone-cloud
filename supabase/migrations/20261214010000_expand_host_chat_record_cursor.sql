-- Keep the signed-device full-session RPC unchanged. The owner history endpoint
-- needs only the suffix of the (device_id, session_id, sequence) primary key.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE FUNCTION public.host_chat_record_events_after(
  p_owner uuid, p_device uuid, p_session_id text, p_workspace_root text, p_after bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE session_json jsonb;
BEGIN
 IF p_after IS NULL OR p_after < 0 THEN
   RAISE EXCEPTION 'invalid_cursor' USING ERRCODE = '22023';
 END IF;
 -- Authorize the active owner, workspace and non-deleted session in the same
 -- snapshot as the range scan. Do not aggregate the transcript here.
 session_json := public.host_chat_record_session_get(
     p_owner, p_device, p_session_id, p_workspace_root, false);
 IF session_json IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object(
   'session', session_json,
   'events', coalesce((
     SELECT jsonb_agg(to_jsonb(e) - 'device_id' - 'session_id' ORDER BY e.sequence)
     FROM public.host_chat_record_events e
     WHERE e.device_id = p_device AND e.session_id = p_session_id AND e.sequence > p_after
   ), '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.host_chat_record_events_after(uuid,uuid,text,text,bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.host_chat_record_events_after(uuid,uuid,text,text,bigint)
  TO service_role;
COMMIT;
