-- Chat records of a cloud computer's Agents (ADR-026: the record lives where the
-- Agent runs). A headless PuppyOne Host on a cloud computer keeps here what a
-- user's own computer keeps in its chats.sqlite, through the hosts module's
-- device-signed chat-records API. Named host_chat_record_* because
-- public.chat_sessions already holds the Cloud Agent's runs.
--
-- The semantics mirror the desktop's local store: create is an upsert that keeps
-- what it knew, sandboxed is only ever raised, events are append-only with
-- idempotent replays, and timestamps are the client's text (compared as text,
-- byte order) so a record reads back exactly as it was written.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_chat_record_sessions (
 device_id uuid NOT NULL REFERENCES public.host_devices(id) ON DELETE CASCADE,
 id text COLLATE "C" NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 workspace_root text NOT NULL CHECK (length(workspace_root) <= 4096),
 provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 120),
 provider_session_id text CHECK (length(provider_session_id) <= 512),
 title text NOT NULL CHECK (length(title) <= 1000),
 title_source text NOT NULL CHECK (length(title_source) <= 64),
 model text CHECK (length(model) <= 200),
 selection jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(selection) = 'object'),
 sandboxed boolean NOT NULL DEFAULT false,
 source_scope_id text CHECK (length(source_scope_id) <= 200),
 last_state text NOT NULL CHECK (length(last_state) <= 64),
 last_sequence bigint NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
 created_at text COLLATE "C" NOT NULL CHECK (length(created_at) <= 64),
 updated_at text COLLATE "C" NOT NULL CHECK (length(updated_at) <= 64),
 archived_at text COLLATE "C" CHECK (length(archived_at) <= 64),
 deleted_at text COLLATE "C" CHECK (length(deleted_at) <= 64),
 PRIMARY KEY (device_id, id)
);
CREATE INDEX host_chat_record_sessions_recent
 ON public.host_chat_record_sessions(device_id, updated_at DESC, id DESC);
CREATE INDEX host_chat_record_sessions_provider
 ON public.host_chat_record_sessions(device_id, provider_id, provider_session_id)
 WHERE provider_session_id IS NOT NULL;
CREATE INDEX host_chat_record_sessions_owner ON public.host_chat_record_sessions(owner_user_id);

CREATE TABLE public.host_chat_record_events (
 device_id uuid NOT NULL,
 session_id text COLLATE "C" NOT NULL,
 sequence bigint NOT NULL CHECK (sequence >= 1),
 schema_version integer NOT NULL DEFAULT 1,
 kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 200),
 turn_id text CHECK (length(turn_id) <= 200),
 item_id text CHECK (length(item_id) <= 200),
 emitted_at text COLLATE "C" NOT NULL CHECK (length(emitted_at) <= 64),
 envelope jsonb NOT NULL,
 PRIMARY KEY (device_id, session_id, sequence),
 FOREIGN KEY (device_id, session_id)
   REFERENCES public.host_chat_record_sessions(device_id, id) ON DELETE CASCADE
);

ALTER TABLE public.host_chat_record_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.host_chat_record_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_chat_record_sessions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.host_chat_record_events FROM PUBLIC, anon, authenticated, service_role;

-- Every command first proves the device is the owner's and still active. The API
-- has already checked the device signature; this keeps the database closed even
-- to a caller that skipped it.

-- Creates a session, or merges into the one already there as the local store does.
CREATE FUNCTION public.host_chat_record_session_put(p_owner uuid, p_device uuid, p_session jsonb)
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
   title = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE s.title END,
   title_source = EXCLUDED.title_source,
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
CREATE FUNCTION public.host_chat_record_session_patch(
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
   title = CASE WHEN p_patch ? 'title' THEN coalesce(p_patch->>'title', s.title) ELSE s.title END,
   title_source = CASE WHEN p_patch ? 'title_source'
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

-- Appends events from p_start. Events already there must be the same (a retry);
-- a different event at a taken number, or a gap, is a conflict (PT409). Returns
-- {last_sequence}, or NULL when there is no such session.
CREATE FUNCTION public.host_chat_record_events_append(
  p_owner uuid, p_device uuid, p_session_id text, p_start bigint, p_events jsonb, p_patch jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
 current_last bigint;
 new_last bigint;
 latest text;
 stamp text;
 event jsonb;
 ordinal bigint;
 seq bigint;
 existing public.host_chat_record_events;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 IF p_start IS NULL OR p_start < 1 OR p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
   RAISE EXCEPTION 'host_invalid_chat_record' USING ERRCODE = '22023';
 END IF;
 SELECT last_sequence INTO current_last FROM public.host_chat_record_sessions
 WHERE device_id = p_device AND id = p_session_id FOR UPDATE;
 IF NOT FOUND THEN
   RETURN NULL;
 END IF;
 new_last := current_last;
 IF jsonb_array_length(p_events) > 0 THEN
   IF p_start > current_last + 1 THEN
     RAISE EXCEPTION 'host_chat_record_gap: expected %, got %', current_last + 1, p_start
       USING ERRCODE = 'PT409';
   END IF;
   FOR event, ordinal IN SELECT value, ordinality FROM jsonb_array_elements(p_events) WITH ORDINALITY LOOP
     seq := p_start + ordinal - 1;
     IF seq <= current_last THEN
       SELECT * INTO existing FROM public.host_chat_record_events
       WHERE device_id = p_device AND session_id = p_session_id AND sequence = seq;
       IF NOT FOUND
          OR existing.kind IS DISTINCT FROM event->>'kind'
          OR existing.turn_id IS DISTINCT FROM event->>'turn_id'
          OR existing.item_id IS DISTINCT FROM event->>'item_id'
          OR existing.envelope IS DISTINCT FROM event->'envelope' THEN
         RAISE EXCEPTION 'host_chat_record_conflict at %', seq USING ERRCODE = 'PT409';
       END IF;
       CONTINUE;
     END IF;
     INSERT INTO public.host_chat_record_events (
       device_id, session_id, sequence, schema_version, kind, turn_id, item_id, emitted_at, envelope)
     VALUES (
       p_device, p_session_id, seq, coalesce((event->>'schema_version')::integer, 1),
       event->>'kind', event->>'turn_id', event->>'item_id', event->>'emitted_at',
       coalesce(event->'envelope', 'null'::jsonb));
     new_last := seq;
     latest := event->>'emitted_at';
   END LOOP;
 END IF;
 IF new_last <> current_last THEN
   stamp := coalesce(p_patch->>'updated_at', latest);
   UPDATE public.host_chat_record_sessions SET
     last_sequence = new_last,
     updated_at = CASE WHEN updated_at < stamp THEN stamp ELSE updated_at END
   WHERE device_id = p_device AND id = p_session_id;
 END IF;
 IF p_patch IS NOT NULL AND jsonb_typeof(p_patch) = 'object' THEN
   PERFORM public.host_chat_record_session_patch(p_owner, p_device, p_session_id, p_patch);
 END IF;
 RETURN jsonb_build_object('last_sequence', new_last);
END $$;

-- One session that is not deleted (and in p_workspace_root when given), with its
-- events in order when p_with_events: {session, events}. NULL when there is none.
CREATE FUNCTION public.host_chat_record_session_get(
  p_owner uuid, p_device uuid, p_session_id text, p_workspace_root text, p_with_events boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE row_json jsonb;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 SELECT to_jsonb(s) - 'device_id' - 'owner_user_id' INTO row_json
 FROM public.host_chat_record_sessions s
 WHERE s.device_id = p_device AND s.id = p_session_id AND s.deleted_at IS NULL
   AND (coalesce(p_workspace_root, '') = '' OR s.workspace_root = p_workspace_root);
 IF row_json IS NULL OR NOT coalesce(p_with_events, false) THEN
   RETURN row_json;
 END IF;
 RETURN jsonb_build_object(
   'session', row_json,
   'events', coalesce((
     SELECT jsonb_agg(to_jsonb(e) - 'device_id' - 'session_id' ORDER BY e.sequence)
     FROM public.host_chat_record_events e
     WHERE e.device_id = p_device AND e.session_id = p_session_id), '[]'::jsonb));
END $$;

-- The device's sessions, newest first, as the local store lists them.
CREATE FUNCTION public.host_chat_record_sessions_list(
  p_owner uuid, p_device uuid, p_workspace_root text, p_provider_id text,
  p_include_archived boolean, p_include_deleted boolean, p_limit integer, p_offset integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 RETURN coalesce((
   SELECT jsonb_agg(page.row_json ORDER BY page.updated_at DESC, page.id DESC)
   FROM (
     SELECT to_jsonb(s) - 'device_id' - 'owner_user_id' AS row_json, s.updated_at, s.id
     FROM public.host_chat_record_sessions s
     WHERE s.device_id = p_device
       AND (coalesce(p_include_deleted, false) OR s.deleted_at IS NULL)
       AND (coalesce(p_include_archived, false) OR s.archived_at IS NULL)
       AND (coalesce(p_workspace_root, '') = '' OR s.workspace_root = p_workspace_root)
       AND (p_provider_id IS NULL OR s.provider_id = p_provider_id)
     ORDER BY s.updated_at DESC, s.id DESC
     LIMIT p_limit OFFSET greatest(coalesce(p_offset, 0), 0)
   ) page), '[]'::jsonb);
END $$;

-- The session a provider's own session id belongs to (not deleted), or NULL.
CREATE FUNCTION public.host_chat_record_provider_session(
  p_owner uuid, p_device uuid, p_provider_id text, p_provider_session_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE result jsonb;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 SELECT to_jsonb(s) - 'device_id' - 'owner_user_id' INTO result
 FROM public.host_chat_record_sessions s
 WHERE s.device_id = p_device AND s.provider_id = p_provider_id
   AND s.provider_session_id = p_provider_session_id AND s.deleted_at IS NULL
 ORDER BY s.updated_at DESC
 LIMIT 1;
 RETURN result;
END $$;

-- Marks a session archived or deleted at p_at; false when there is no such session.
CREATE FUNCTION public.host_chat_record_session_mark(
  p_owner uuid, p_device uuid, p_session_id text, p_column text, p_at text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 IF p_column NOT IN ('archived_at', 'deleted_at') OR p_at IS NULL THEN
   RAISE EXCEPTION 'host_invalid_chat_record' USING ERRCODE = '22023';
 END IF;
 UPDATE public.host_chat_record_sessions SET
   archived_at = CASE WHEN p_column = 'archived_at' THEN p_at ELSE archived_at END,
   deleted_at = CASE WHEN p_column = 'deleted_at' THEN p_at ELSE deleted_at END
 WHERE device_id = p_device AND id = p_session_id;
 RETURN FOUND;
END $$;

-- Removes a session and its events for good.
CREATE FUNCTION public.host_chat_record_session_purge(p_owner uuid, p_device uuid, p_session_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.host_devices
                WHERE id = p_device AND owner_user_id = p_owner AND state = 'active') THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE = '42501';
 END IF;
 DELETE FROM public.host_chat_record_sessions WHERE device_id = p_device AND id = p_session_id;
 RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION
  public.host_chat_record_session_put(uuid, uuid, jsonb),
  public.host_chat_record_session_patch(uuid, uuid, text, jsonb),
  public.host_chat_record_events_append(uuid, uuid, text, bigint, jsonb, jsonb),
  public.host_chat_record_session_get(uuid, uuid, text, text, boolean),
  public.host_chat_record_sessions_list(uuid, uuid, text, text, boolean, boolean, integer, integer),
  public.host_chat_record_provider_session(uuid, uuid, text, text),
  public.host_chat_record_session_mark(uuid, uuid, text, text, text),
  public.host_chat_record_session_purge(uuid, uuid, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.host_chat_record_session_put(uuid, uuid, jsonb),
  public.host_chat_record_session_patch(uuid, uuid, text, jsonb),
  public.host_chat_record_events_append(uuid, uuid, text, bigint, jsonb, jsonb),
  public.host_chat_record_session_get(uuid, uuid, text, text, boolean),
  public.host_chat_record_sessions_list(uuid, uuid, text, text, boolean, boolean, integer, integer),
  public.host_chat_record_provider_session(uuid, uuid, text, text),
  public.host_chat_record_session_mark(uuid, uuid, text, text, text),
  public.host_chat_record_session_purge(uuid, uuid, text)
TO service_role;

-- A computer's records are its owner's alone (ADR-025 decision D): removing the
-- computer deletes them with it (events follow their session), in the same
-- transaction that revokes the device. Its ACL is kept (service_role only).
CREATE OR REPLACE FUNCTION public.host_device_revoke(p_owner uuid,p_device uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 UPDATE public.host_devices SET state='revoked',revision=revision+1,updated_at=clock_timestamp()
 WHERE id=p_device AND owner_user_id=p_owner AND state<>'revoked';
 IF NOT FOUND THEN RETURN false; END IF;
 DELETE FROM public.host_connections WHERE device_id=p_device;
 DELETE FROM public.host_chat_record_sessions WHERE device_id=p_device;
 RETURN true;
END $$;

COMMIT;
