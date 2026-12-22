-- Preserve a manual chat name when an older Host replays the session or
-- appends a batch of events. Only an explicit custom patch can rename it.
-- Keep the ownership checks and grants on the two existing functions.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE OR REPLACE FUNCTION public.host_chat_record_session_put(p_owner uuid, p_device uuid, p_session jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 IF p_session IS NULL OR jsonb_typeof(p_session) <> 'object' OR coalesce(p_session->>'id', '') = '' THEN
   RAISE EXCEPTION 'host_invalid_chat_record' USING ERRCODE = '22023';
 END IF;
 INSERT INTO public.host_chat_record_sessions AS s (
   device_id, id, owner_user_id, workspace_root, provider_id, provider_session_id, title,
   title_source, model, selection, sandboxed, source_scope_id, last_state, last_sequence,
   created_at, updated_at, archived_at, deleted_at)
 VALUES (
   p_device, p_session->>'id', p_owner, p_session->>'workspace_root', p_session->>'provider_id',
   p_session->>'provider_session_id', coalesce(p_session->>'title', ''),
   p_session->>'title_source', p_session->>'model',
   CASE WHEN jsonb_typeof(p_session->'selection') = 'object' THEN p_session->'selection'
        ELSE '{}'::jsonb END,
   coalesce((p_session->>'sandboxed')::boolean, false), p_session->>'source_scope_id',
   p_session->>'last_state', greatest(coalesce((p_session->>'last_sequence')::bigint, 0), 0),
   p_session->>'created_at', p_session->>'updated_at', p_session->>'archived_at',
   p_session->>'deleted_at')
 ON CONFLICT (device_id, id) DO UPDATE SET
   provider_session_id = coalesce(EXCLUDED.provider_session_id, s.provider_session_id),
   title = CASE WHEN s.title_source = 'custom' OR EXCLUDED.title = ''
                THEN s.title ELSE EXCLUDED.title END,
   title_source = CASE WHEN s.title_source = 'custom' OR EXCLUDED.title = ''
                       THEN s.title_source ELSE EXCLUDED.title_source END,
   model = coalesce(EXCLUDED.model, s.model),
   selection = EXCLUDED.selection,
   sandboxed = s.sandboxed OR EXCLUDED.sandboxed,
   source_scope_id = coalesce(EXCLUDED.source_scope_id, s.source_scope_id),
   last_state = EXCLUDED.last_state,
   updated_at = CASE WHEN EXCLUDED.updated_at > s.updated_at THEN EXCLUDED.updated_at
                     ELSE s.updated_at END
 RETURNING to_jsonb(s) - 'device_id' - 'owner_user_id' INTO result;
 RETURN result;
END $$;

-- Applies a patch: an absent key leaves its column alone, null clears a column
-- that may be empty, sandboxed is only raised. NULL when there is no such session.
CREATE OR REPLACE FUNCTION public.host_chat_record_session_patch(
  p_owner uuid, p_device uuid, p_session_id text, p_patch jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
   p_patch := '{}'::jsonb;
 END IF;
 UPDATE public.host_chat_record_sessions AS s SET
   provider_session_id = CASE WHEN p_patch ? 'provider_session_id'
                              THEN p_patch->>'provider_session_id' ELSE s.provider_session_id END,
   title = CASE WHEN btrim(coalesce(p_patch->>'title', '')) <> ''
                     AND (s.title_source <> 'custom' OR p_patch->>'title_source' = 'custom')
                THEN p_patch->>'title' ELSE s.title END,
   title_source = CASE WHEN btrim(coalesce(p_patch->>'title', '')) <> ''
                            AND (s.title_source <> 'custom' OR p_patch->>'title_source' = 'custom')
                       THEN coalesce(p_patch->>'title_source', s.title_source) ELSE s.title_source END,
   model = CASE WHEN p_patch ? 'model' THEN p_patch->>'model' ELSE s.model END,
   selection = CASE WHEN p_patch ? 'selection'
                    THEN CASE WHEN jsonb_typeof(p_patch->'selection') = 'object'
                              THEN p_patch->'selection' ELSE '{}'::jsonb END
                    ELSE s.selection END,
   sandboxed = s.sandboxed OR coalesce((p_patch->>'sandboxed')::boolean, false),
   source_scope_id = CASE WHEN p_patch ? 'source_scope_id'
                          THEN p_patch->>'source_scope_id' ELSE s.source_scope_id END,
   last_state = CASE WHEN p_patch ? 'last_state'
                     THEN coalesce(p_patch->>'last_state', s.last_state) ELSE s.last_state END,
   updated_at = CASE WHEN p_patch ? 'updated_at'
                     THEN coalesce(p_patch->>'updated_at', s.updated_at) ELSE s.updated_at END,
   archived_at = CASE WHEN p_patch ? 'archived_at' THEN p_patch->>'archived_at' ELSE s.archived_at END,
   deleted_at = CASE WHEN p_patch ? 'deleted_at' THEN p_patch->>'deleted_at' ELSE s.deleted_at END
 WHERE s.device_id = p_device AND s.id = p_session_id
 RETURNING to_jsonb(s) - 'device_id' - 'owner_user_id' INTO result;
 RETURN result;
END $$;

COMMIT;
