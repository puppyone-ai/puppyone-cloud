-- Expand-only: include project_id, agent_session_id, and reply payload in
-- chat_app_gateway_command('reply_info') so a restarted chat_gateway can
-- reconnect to the owner's cloud computer Host for Approve and Stop actions
-- without relying on process-local memory (step 17e).
-- Only chat_app_gateway_command is replaced, from its latest definition
-- (20261208160000); no columns, no triggers, nothing dropped.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE OR REPLACE FUNCTION public.chat_app_gateway_command(p_action text, p_worker text, p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  i public.chat_app_inbox;
  r public.chat_app_replies;
  c public.chat_app_conversations;
  t public.chat_app_threads;
  l public.chat_app_link_codes;
  x public.chat_app_connections;
  lease interval := make_interval(secs => coalesce((p_payload->>'lease_seconds')::integer, 30));
  connection uuid := nullif(p_payload->>'connection_id', '')::uuid;
  platform_name text := p_payload->>'platform';
  sync_result jsonb;
  granted_scopes text[];
  person uuid;
BEGIN
  IF coalesce(p_worker, '') = '' THEN
    RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
  END IF;

  IF p_action = 'receive' THEN
    -- A Slack thread message that does not mention the Agent is kept only in a
    -- thread it already works in, of a chat that is on and not muted there.
    -- Everything else people say to each other is dropped here, never stored.
    IF coalesce((p_payload->'payload'->>'unaddressed')::boolean, false) AND NOT EXISTS (
      SELECT 1 FROM public.chat_app_conversations c2
      JOIN public.chat_app_threads th ON th.conversation_id = c2.id
      WHERE c2.platform = platform_name AND c2.connection_id IS NOT DISTINCT FROM connection
        AND c2.external_chat_id = p_payload->>'external_chat_id' AND c2.state = 'active'
        AND c2.enabled AND c2.stopped_reason IS NULL
        AND th.external_thread_key = p_payload->>'external_thread_key'
        AND th.agent_session_id IS NOT NULL AND NOT th.muted) THEN
      RETURN jsonb_build_object('id', NULL, 'duplicate', false, 'dropped', true);
    END IF;
    INSERT INTO public.chat_app_inbox (platform, connection_id, message_key, external_event_id, via, kind,
      external_chat_id, external_thread_key, asker_external_id, asker_label, payload)
    VALUES (platform_name, connection, p_payload->>'message_key', p_payload->>'external_event_id',
      p_payload->>'via', p_payload->>'kind', p_payload->>'external_chat_id', p_payload->>'external_thread_key',
      p_payload->>'asker_external_id', left(p_payload->>'asker_label', 200), coalesce(p_payload->'payload', '{}'))
    ON CONFLICT (platform, connection_id, message_key) DO NOTHING
    RETURNING * INTO i;
    RETURN jsonb_build_object('id', i.id, 'duplicate', i.id IS NULL, 'dropped', false);

  ELSIF p_action = 'claim_inbox' THEN
    SELECT * INTO i FROM public.chat_app_inbox q
    WHERE q.state IN ('pending','waiting')
      AND (q.lease_expires_at IS NULL OR q.lease_expires_at <= clock_timestamp())
      AND (q.thread_id IS NULL OR (
        NOT EXISTS (SELECT 1 FROM public.chat_app_replies a WHERE a.thread_id = q.thread_id
                    AND a.state = 'active' AND a.run_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM public.chat_app_inbox e WHERE e.thread_id = q.thread_id
                        AND e.state = 'waiting' AND e.created_at < q.created_at)))
    ORDER BY q.created_at
    FOR UPDATE SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE public.chat_app_inbox SET lease_owner = p_worker, lease_expires_at = clock_timestamp() + lease,
      fence = fence + 1, attempts = attempts + 1
    WHERE id = i.id RETURNING * INTO i;
    RETURN to_jsonb(i);

  ELSIF p_action = 'context' THEN
    -- Everything dispatch needs to decide, read in one place.
    SELECT * INTO c FROM public.chat_app_conversations
    WHERE platform = platform_name AND connection_id IS NOT DISTINCT FROM connection
      AND external_chat_id = p_payload->>'external_chat_id' AND state IN ('asking','active');
    IF FOUND THEN c := public._chat_app_check_owner(c); END IF;
    IF c.id IS NOT NULL AND p_payload->>'external_thread_key' IS NOT NULL THEN
      SELECT * INTO t FROM public.chat_app_threads
      WHERE conversation_id = c.id AND external_thread_key = p_payload->>'external_thread_key';
      IF NOT FOUND THEN
        -- A reply to one of our messages continues that message's thread.
        SELECT th.* INTO t FROM public.chat_app_threads th
        JOIN public.chat_app_replies rp ON rp.thread_id = th.id
        WHERE th.conversation_id = c.id AND rp.external_message_id = p_payload->>'external_thread_key'
        LIMIT 1;
      END IF;
    END IF;
    RETURN jsonb_build_object(
      'conversation', CASE WHEN c.id IS NULL THEN NULL ELSE to_jsonb(c) || jsonb_build_object(
        'org_id', c.org_id, 'owner_name', (SELECT coalesce(nullif(p.display_name, ''), p.email)
          FROM public.profiles p WHERE p.user_id = c.owner_user_id),
        'project_name', (SELECT pr.name FROM public.projects pr WHERE pr.id = c.project_id),
        'granted_scopes', (SELECT to_jsonb(k.granted_scopes) FROM public.chat_app_connections k
                           WHERE k.id = c.connection_id),
        'workspace_name', (SELECT display_name FROM public.chat_app_connections WHERE id = c.connection_id)) END,
      -- Who this Slack person is in PuppyOne (a project member may ask), from
      -- the one-day cache; NULL means "not looked up yet".
      'asker_person', CASE WHEN c.id IS NULL OR c.who_can_ask <> 'members' THEN NULL ELSE (
        SELECT jsonb_build_object('user_id', pp.user_id,
          'member', pp.user_id IS NOT NULL AND public._chat_app_can_run(c.project_id, pp.user_id))
        FROM public.chat_app_people pp
        WHERE pp.connection_id = c.connection_id AND pp.external_user_id = p_payload->>'asker_external_id'
          AND pp.checked_at > clock_timestamp() - interval '1 day') END,
      -- Slack may not say who invited it; the installer's next mention within 10 minutes decides.
      'join_without_inviter', EXISTS (SELECT 1 FROM public.chat_app_inbox j
        WHERE j.connection_id IS NOT DISTINCT FROM connection AND j.kind = 'joined'
          AND j.external_chat_id = p_payload->>'external_chat_id' AND j.platform = platform_name
          AND j.outcome = 'inviter_missing' AND j.created_at > clock_timestamp() - interval '10 minutes'),
      'used_today_units', CASE WHEN c.id IS NULL THEN 0 ELSE public._chat_app_used_today(c.id) END,
      -- Paused / limit / "only X can ask" are said to one person once an hour.
      'notified_last_hour', coalesce((SELECT jsonb_agg(DISTINCT q.outcome) FROM public.chat_app_inbox q
        WHERE q.conversation_id = c.id AND q.created_at > clock_timestamp() - interval '1 hour'
          AND q.asker_external_id = p_payload->>'asker_external_id'
          AND q.outcome IN ('paused','limit','only_owner','only_members')), '[]'),
      'asked_last_hour', (SELECT count(*) FROM public.chat_app_inbox q WHERE q.conversation_id = c.id
                          AND q.kind = 'question' AND q.created_at > clock_timestamp() - interval '1 hour'),
      'thread', CASE WHEN t.id IS NULL THEN NULL ELSE to_jsonb(t) || jsonb_build_object(
        'busy', EXISTS (SELECT 1 FROM public.chat_app_replies a WHERE a.thread_id = t.id
                        AND a.state = 'active' AND a.run_id IS NOT NULL),
        'waiting', (SELECT count(*) FROM public.chat_app_inbox w WHERE w.thread_id = t.id
                    AND w.state = 'waiting' AND w.id IS DISTINCT FROM (p_payload->>'inbox_id')::uuid)) END);

  ELSIF p_action = 'knock' THEN
    IF platform_name = 'slack' THEN
      -- A channel invite knocks only when the installer made it while their
      -- wait in PuppyOne is open; anyone else's invite is not matched.
      SELECT * INTO x FROM public.chat_app_connections WHERE id = connection;
      IF NOT FOUND OR x.installer_external_id IS NULL
         OR x.installer_external_id IS DISTINCT FROM p_payload->>'owner_external_id' THEN
        RETURN jsonb_build_object('knocked', false, 'reason', 'not_installer');
      END IF;
      SELECT * INTO l FROM public.chat_app_link_codes k
      WHERE k.purpose = 'slack_wait' AND k.connection_id = connection AND k.consumed_at IS NULL
        AND k.failed_at IS NULL AND k.expires_at > clock_timestamp() AND k.user_id = x.created_by
      ORDER BY k.created_at DESC LIMIT 1 FOR UPDATE;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('knocked', false, 'reason', 'no_wait');
      END IF;
    ELSE
      SELECT * INTO l FROM public.chat_app_link_codes
      WHERE code_hash = p_payload->>'code_hash' AND purpose = 'knock' AND platform = platform_name
        AND connection_id IS NOT DISTINCT FROM connection
      FOR UPDATE;
    END IF;
    IF NOT FOUND OR l.consumed_at IS NOT NULL OR l.failed_at IS NOT NULL OR l.expires_at <= clock_timestamp() THEN
      RETURN jsonb_build_object('knocked', false);
    END IF;
    SELECT * INTO c FROM public.chat_app_conversations
    WHERE platform = platform_name AND connection_id IS NOT DISTINCT FROM connection
      AND external_chat_id = p_payload->>'external_chat_id' AND state IN ('asking','active');
    IF FOUND THEN
      RETURN jsonb_build_object('knocked', false, 'reason', 'already_connected');
    END IF;
    -- Whoever brought the chat in with the code owns it there. Nothing else
    -- is recorded about them until a manager lets the chat in.
    INSERT INTO public.chat_app_conversations (project_id, org_id, platform, connection_id, external_chat_id,
      chat_kind, display_name, knock_hint, owner_user_id, owner_external_id, link_id)
    VALUES (l.project_id, (SELECT org_id FROM public.projects WHERE id = l.project_id), platform_name, connection,
      p_payload->>'external_chat_id', p_payload->>'chat_kind',
      left(coalesce(nullif(btrim(p_payload->>'display_name'), ''), 'Chat'), 64),
      p_payload->>'knock_hint', l.user_id, p_payload->>'owner_external_id', l.id)
    RETURNING * INTO c;
    UPDATE public.chat_app_link_codes SET consumed_at = clock_timestamp(), conversation_id = c.id WHERE id = l.id;
    RETURN jsonb_build_object('knocked', true, 'conversation_id', c.id);

  ELSIF p_action = 'person' THEN
    -- A Slack account matched to a PuppyOne account by a confirmed email. The
    -- answer (someone or nobody) is kept for a day; the email is not stored.
    SELECT * INTO c FROM public.chat_app_conversations WHERE id = (p_payload->>'conversation_id')::uuid;
    IF NOT FOUND OR c.connection_id IS NULL OR coalesce(p_payload->>'external_user_id', '') = '' THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    person := (SELECT u.id FROM auth.users u
               WHERE nullif(btrim(p_payload->>'email'), '') IS NOT NULL
                 AND u.email = lower(btrim(p_payload->>'email')) AND u.email_confirmed_at IS NOT NULL
               ORDER BY u.created_at LIMIT 1);
    INSERT INTO public.chat_app_people (connection_id, external_user_id, user_id, checked_at)
    VALUES (c.connection_id, p_payload->>'external_user_id', person, clock_timestamp())
    ON CONFLICT (connection_id, external_user_id) DO UPDATE SET user_id = EXCLUDED.user_id,
      checked_at = EXCLUDED.checked_at;
    RETURN jsonb_build_object('user_id', person,
      'member', person IS NOT NULL AND public._chat_app_can_run(c.project_id, person));

  ELSIF p_action = 'thread' THEN
    INSERT INTO public.chat_app_threads (conversation_id, external_thread_key)
    VALUES ((p_payload->>'conversation_id')::uuid, p_payload->>'external_thread_key')
    ON CONFLICT (conversation_id, external_thread_key) DO UPDATE SET last_activity_at = clock_timestamp()
    RETURNING * INTO t;
    IF p_payload->>'agent_session_id' IS NOT NULL
       OR coalesce((p_payload->>'reset_session')::boolean, false) THEN
      -- /new, or idle too long: the next question starts a new Agent session.
      UPDATE public.chat_app_threads SET
        agent_session_id = p_payload->>'agent_session_id',
        synced = CASE WHEN coalesce((p_payload->>'reset_session')::boolean, false) THEN true ELSE synced END,
        muted = CASE WHEN coalesce((p_payload->>'reset_session')::boolean, false) THEN false ELSE muted END,
        synced_at = CASE
          WHEN agent_session_id IS DISTINCT FROM (p_payload->>'agent_session_id')
            OR coalesce((p_payload->>'reset_session')::boolean, false)
          THEN clock_timestamp()
          ELSE synced_at
        END
      WHERE id = t.id RETURNING * INTO t;
    END IF;
    IF p_payload ? 'synced' THEN
      IF jsonb_typeof(p_payload->'synced') <> 'boolean' THEN
        RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
      END IF;
      UPDATE public.chat_app_threads SET
        synced = (p_payload->>'synced')::boolean,
        synced_at = CASE
          WHEN (p_payload->>'synced')::boolean AND NOT synced THEN clock_timestamp()
          ELSE synced_at
        END
      WHERE id = t.id RETURNING * INTO t;
    END IF;
    IF p_payload ? 'muted' THEN
      IF jsonb_typeof(p_payload->'muted') <> 'boolean' THEN
        RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
      END IF;
      UPDATE public.chat_app_threads SET muted = (p_payload->>'muted')::boolean
      WHERE id = t.id RETURNING * INTO t;
    END IF;
    RETURN to_jsonb(t) || jsonb_build_object(
      'busy', EXISTS (SELECT 1 FROM public.chat_app_replies a WHERE a.thread_id = t.id
                      AND a.state = 'active' AND a.run_id IS NOT NULL));

  ELSIF p_action = 'sync_runs' THEN
    -- Discover new ADE-originated Runs on synced threads without triggers on agent_runs.
    WITH inserted AS (
      INSERT INTO public.chat_app_replies (conversation_id, thread_id, run_id, payload, state)
      SELECT
        c2.id,
        th.id,
        ar.id,
        jsonb_build_object('origin', 'ade'),
        'active'
      FROM public.chat_app_threads th
      JOIN public.chat_app_conversations c2 ON c2.id = th.conversation_id
      JOIN public.agent_runs ar
        ON ar.session_id = th.agent_session_id
       AND ar.project_id = c2.project_id
      WHERE th.synced = true
        AND th.agent_session_id IS NOT NULL
        AND c2.state = 'active'
        AND c2.enabled = true
        AND c2.stopped_reason IS NULL
        AND ar.created_at >= greatest(th.synced_at, clock_timestamp() - interval '7 days')
        AND NOT EXISTS (
          SELECT 1 FROM public.chat_app_replies rep WHERE rep.run_id = ar.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.chat_app_inbox q
          WHERE q.run_id = ar.id OR q.request_id = ar.request_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.chat_app_inbox q
          WHERE q.platform = c2.platform
            AND q.connection_id IS NOT DISTINCT FROM c2.connection_id
            AND q.external_chat_id = c2.external_chat_id
            AND q.state IN ('pending', 'waiting')
            AND q.lease_expires_at > clock_timestamp()
        )
      ORDER BY ar.created_at ASC
      LIMIT coalesce((p_payload->>'limit')::integer, 20)
      ON CONFLICT (run_id) WHERE run_id IS NOT NULL DO NOTHING
      RETURNING run_id
    )
    SELECT jsonb_build_object(
      'synced', (SELECT count(*) FROM inserted),
      'run_ids', coalesce((SELECT jsonb_agg(run_id) FROM inserted), '[]')
    ) INTO sync_result;
    RETURN sync_result;

  ELSIF p_action = 'reply_info' THEN
    -- Who may press Stop on this reply: the asker or the chat's owner.
    SELECT * INTO r FROM public.chat_app_replies WHERE id = (p_payload->>'id')::uuid;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO c FROM public.chat_app_conversations WHERE id = r.conversation_id;
    RETURN jsonb_build_object('id', r.id, 'run_id', r.run_id, 'state', r.state,
      'conversation_id', c.id, 'project_id', c.project_id,
      'agent_session_id', (SELECT th.agent_session_id FROM public.chat_app_threads th WHERE th.id = r.thread_id),
      'payload', r.payload,
      'owner_user_id', c.owner_user_id, 'owner_external_id', c.owner_external_id,
      'locale', c.locale,
      'owner_name', (SELECT coalesce(nullif(p.display_name, ''), p.email) FROM public.profiles p
                     WHERE p.user_id = c.owner_user_id),
      'asker_external_id', (SELECT q.asker_external_id FROM public.chat_app_inbox q WHERE q.id = r.inbox_id),
      'asker_label', (SELECT q.asker_label FROM public.chat_app_inbox q WHERE q.id = r.inbox_id));

  ELSIF p_action = 'finish_inbox' THEN
    SELECT * INTO i FROM public.chat_app_inbox WHERE id = (p_payload->>'id')::uuid FOR UPDATE;
    IF NOT FOUND OR i.fence <> (p_payload->>'fence')::bigint OR i.lease_owner IS DISTINCT FROM p_worker THEN
      RAISE EXCEPTION 'chat_app_stale_fence' USING ERRCODE = '55000';
    END IF;
    IF p_payload->>'state' NOT IN ('done','waiting') THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    UPDATE public.chat_app_inbox SET state = p_payload->>'state', outcome = p_payload->>'outcome',
      conversation_id = coalesce((p_payload->>'conversation_id')::uuid, conversation_id),
      thread_id = coalesce((p_payload->>'thread_id')::uuid, thread_id),
      request_id = coalesce((p_payload->>'request_id')::uuid, request_id),
      run_id = coalesce((p_payload->>'run_id')::uuid, run_id),
      asker_label = coalesce(left(nullif(btrim(p_payload->>'asker_label'), ''), 200), asker_label),
      finished_at = CASE WHEN p_payload->>'state' = 'done' THEN clock_timestamp() END,
      lease_owner = NULL, lease_expires_at = NULL
    WHERE id = i.id RETURNING * INTO i;
    IF p_payload ? 'reply' AND i.conversation_id IS NOT NULL THEN
      -- The inbox loop has already said a notice; a Run reply is followed from now
      -- on. A queued question's "next" message becomes its working message.
      INSERT INTO public.chat_app_replies (conversation_id, thread_id, inbox_id, run_id, notice_code, payload, state)
      VALUES (i.conversation_id, i.thread_id, i.id, (p_payload->'reply'->>'run_id')::uuid,
              p_payload->'reply'->>'notice_code', coalesce(p_payload->'reply'->'payload', '{}'),
              CASE WHEN p_payload->'reply'->>'run_id' IS NULL THEN 'done' ELSE 'active' END)
      ON CONFLICT (inbox_id) WHERE inbox_id IS NOT NULL DO UPDATE SET
        run_id = EXCLUDED.run_id, notice_code = EXCLUDED.notice_code,
        payload = public.chat_app_replies.payload || EXCLUDED.payload,
        state = EXCLUDED.state, thread_id = EXCLUDED.thread_id,
        rendered_digest = NULL, next_attempt_at = NULL
      RETURNING * INTO r;
    END IF;
    RETURN jsonb_build_object('inbox', to_jsonb(i), 'reply', to_jsonb(r));

  ELSIF p_action = 'claim_reply' THEN
    -- A WeCom message can only go out through the socket of the lease holder.
    SELECT a.* INTO r FROM public.chat_app_replies a
    JOIN public.chat_app_conversations ac ON ac.id = a.conversation_id
    LEFT JOIN public.chat_app_connections ax ON ax.id = ac.connection_id
    WHERE a.state IN ('pending','active')
      AND (a.next_attempt_at IS NULL OR a.next_attempt_at <= clock_timestamp())
      AND (a.lease_expires_at IS NULL OR a.lease_expires_at <= clock_timestamp())
      AND (ac.platform <> 'wecom' OR (ax.lease_owner = p_worker AND ax.lease_expires_at > clock_timestamp()))
    ORDER BY a.next_attempt_at NULLS FIRST, a.created_at
    FOR UPDATE OF a SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE public.chat_app_replies SET lease_owner = p_worker, lease_expires_at = clock_timestamp() + lease,
      fence = fence + 1 WHERE id = r.id RETURNING * INTO r;
    SELECT * INTO c FROM public.chat_app_conversations WHERE id = r.conversation_id;
    RETURN jsonb_build_object('reply', to_jsonb(r),
      'conversation', to_jsonb(c) || jsonb_build_object(
        'owner_name', (SELECT coalesce(nullif(p.display_name, ''), p.email) FROM public.profiles p
                       WHERE p.user_id = c.owner_user_id),
        'project_name', (SELECT pr.name FROM public.projects pr WHERE pr.id = c.project_id),
        -- Whether people can continue a thread without a mention (Slack history scopes).
        'granted_scopes', (SELECT to_jsonb(k.granted_scopes) FROM public.chat_app_connections k
                           WHERE k.id = c.connection_id),
        'workspace_name', (SELECT display_name FROM public.chat_app_connections WHERE id = c.connection_id)),
      'thread', (SELECT to_jsonb(th) FROM public.chat_app_threads th WHERE th.id = r.thread_id),
      'inbox', (SELECT to_jsonb(q) - 'payload' || jsonb_build_object('message_id', q.payload->'message_id',
                  'guest_query_id', q.payload->'guest_query_id', 'response_url', q.payload->'response_url',
                  'req_id', q.payload->'req_id')
                FROM public.chat_app_inbox q WHERE q.id = r.inbox_id));

  ELSIF p_action = 'save_reply' THEN
    SELECT * INTO r FROM public.chat_app_replies WHERE id = (p_payload->>'id')::uuid FOR UPDATE;
    IF NOT FOUND OR r.fence <> (p_payload->>'fence')::bigint OR r.lease_owner IS DISTINCT FROM p_worker THEN
      RAISE EXCEPTION 'chat_app_stale_fence' USING ERRCODE = '55000';
    END IF;
    IF p_payload ? 'state' AND p_payload->>'state' NOT IN ('pending','active','done','abandoned') THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    UPDATE public.chat_app_replies SET
      external_message_id = CASE WHEN p_payload ? 'external_message_id' THEN p_payload->>'external_message_id'
                                 ELSE external_message_id END,
      inline_message_id = coalesce(p_payload->>'inline_message_id', inline_message_id),
      stream_id = CASE WHEN p_payload ? 'stream_id' THEN p_payload->>'stream_id' ELSE stream_id END,
      stream_started_at = CASE WHEN p_payload ? 'stream_started_at'
                               THEN (p_payload->>'stream_started_at')::timestamptz ELSE stream_started_at END,
      rendered_digest = coalesce(p_payload->>'rendered_digest', rendered_digest),
      done_notice_sent = coalesce((p_payload->>'done_notice_sent')::boolean, done_notice_sent),
      units = coalesce((p_payload->>'units')::integer, units),
      attempts = coalesce((p_payload->>'attempts')::integer, attempts),
      payload = payload || coalesce(p_payload->'payload', '{}'),
      next_attempt_at = CASE WHEN p_payload ? 'next_attempt_at' THEN (p_payload->>'next_attempt_at')::timestamptz
                             ELSE next_attempt_at END,
      state = coalesce(p_payload->>'state', state),
      finished_at = CASE WHEN p_payload->>'state' IN ('done','abandoned') THEN clock_timestamp() ELSE finished_at END,
      lease_owner = CASE WHEN coalesce((p_payload->>'release')::boolean, false) THEN NULL ELSE lease_owner END,
      lease_expires_at = CASE WHEN coalesce((p_payload->>'release')::boolean, false) THEN NULL
                              ELSE clock_timestamp() + lease END
    WHERE id = r.id RETURNING * INTO r;
    IF r.thread_id IS NOT NULL THEN
      UPDATE public.chat_app_threads SET last_activity_at = clock_timestamp() WHERE id = r.thread_id;
    END IF;
    RETURN to_jsonb(r);

  ELSIF p_action = 'release' THEN
    IF p_payload->>'kind' = 'inbox' THEN
      UPDATE public.chat_app_inbox SET lease_owner = NULL, lease_expires_at = NULL
      WHERE id = (p_payload->>'id')::uuid AND lease_owner = p_worker AND fence = (p_payload->>'fence')::bigint;
    ELSIF p_payload->>'kind' = 'reply' THEN
      UPDATE public.chat_app_replies SET lease_owner = NULL, lease_expires_at = NULL
      WHERE id = (p_payload->>'id')::uuid AND lease_owner = p_worker AND fence = (p_payload->>'fence')::bigint;
    ELSIF p_payload->>'kind' = 'connection' THEN
      UPDATE public.chat_app_connections SET lease_owner = NULL, lease_expires_at = NULL
      WHERE id = (p_payload->>'id')::uuid AND lease_owner = p_worker AND fence = (p_payload->>'fence')::bigint;
    ELSE
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('released', FOUND);

  ELSIF p_action = 'claim_connection' THEN
    -- One WeCom bot has one long connection: whoever holds the lease.
    SELECT * INTO x FROM public.chat_app_connections k
    WHERE k.platform = 'wecom' AND k.status IN ('pending','active') AND k.secret IS NOT NULL
      AND (k.lease_expires_at IS NULL OR k.lease_expires_at <= clock_timestamp())
    ORDER BY k.updated_at FOR UPDATE SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE public.chat_app_connections SET lease_owner = p_worker, lease_expires_at = clock_timestamp() + lease,
      fence = fence + 1 WHERE id = x.id RETURNING * INTO x;
    RETURN jsonb_build_object('id', x.id, 'external_id', x.external_id, 'secret', x.secret,
      'status', x.status, 'fence', x.fence);

  ELSIF p_action IN ('heartbeat','mark_connection') THEN
    SELECT * INTO x FROM public.chat_app_connections WHERE id = (p_payload->>'id')::uuid FOR UPDATE;
    IF NOT FOUND OR x.fence <> (p_payload->>'fence')::bigint OR x.lease_owner IS DISTINCT FROM p_worker THEN
      RAISE EXCEPTION 'chat_app_stale_fence' USING ERRCODE = '55000';
    END IF;
    IF p_action = 'heartbeat' THEN
      UPDATE public.chat_app_connections SET lease_expires_at = clock_timestamp() + lease WHERE id = x.id;
      RETURN jsonb_build_object('id', x.id, 'status', x.status);
    END IF;
    IF p_payload->>'status' NOT IN ('active','failed','displaced') THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    UPDATE public.chat_app_connections SET status = p_payload->>'status', updated_at = clock_timestamp(),
      lease_owner = CASE WHEN p_payload->>'status' = 'active' THEN lease_owner END,
      lease_expires_at = CASE WHEN p_payload->>'status' = 'active' THEN lease_expires_at END
    WHERE id = x.id RETURNING * INTO x;
    RETURN jsonb_build_object('id', x.id, 'status', x.status);

  ELSIF p_action = 'connection' THEN
    -- Resolve a platform account to our row (Slack team, WeCom bot); secret
    -- only for the process that is about to call the platform.
    SELECT * INTO x FROM public.chat_app_connections
    WHERE (p_payload ? 'id' AND id = (p_payload->>'id')::uuid)
       OR (platform = platform_name AND external_id = p_payload->>'external_id');
    IF NOT FOUND THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('id', x.id, 'platform', x.platform, 'external_id', x.external_id,
      'org_id', x.org_id, 'display_name', x.display_name, 'status', x.status,
      'secret', CASE WHEN coalesce((p_payload->>'with_secret')::boolean, false) THEN x.secret END);

  ELSIF p_action = 'install_slack' THEN
    SELECT * INTO l FROM public.chat_app_link_codes
    WHERE code_hash = p_payload->>'code_hash' AND purpose = 'slack_install' FOR UPDATE;
    IF NOT FOUND OR l.consumed_at IS NOT NULL OR l.failed_at IS NOT NULL OR l.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'chat_app_link_expired' USING ERRCODE = '55000';
    END IF;
    SELECT * INTO x FROM public.chat_app_connections
    WHERE platform = 'slack' AND external_id = p_payload->>'external_id' FOR UPDATE;
    IF FOUND AND x.status <> 'revoked'
       AND x.org_id <> (SELECT org_id FROM public.projects WHERE id = l.project_id) THEN
      -- Commit the failure reason onto the link instead of rolling back, so
      -- Desktop stops waiting on its next poll and shows the same reason.
      UPDATE public.chat_app_link_codes
      SET failure = 'taken',
          failed_at = clock_timestamp(),
          failure_team = left(coalesce(nullif(btrim(p_payload->>'display_name'), ''), 'Slack'), 200)
      WHERE id = l.id RETURNING * INTO l;
      RETURN jsonb_build_object('failed', 'taken', 'team', l.failure_team);
    END IF;
    granted_scopes := CASE
      WHEN jsonb_typeof(p_payload->'scopes') = 'array' THEN coalesce(
        ARRAY(
          SELECT DISTINCT btrim(s)
          FROM jsonb_array_elements_text(p_payload->'scopes') AS s
          WHERE btrim(s) <> ''
          ORDER BY 1
        ),
        '{}'::text[]
      )
      ELSE '{}'::text[]
    END;
    -- Whoever installs (or installs again) becomes the person whose channel
    -- invites are matched: Slack's OAuth names their account.
    INSERT INTO public.chat_app_connections (org_id, platform, external_id, display_name, secret, status,
      created_by, installer_external_id, granted_scopes)
    VALUES ((SELECT org_id FROM public.projects WHERE id = l.project_id), 'slack', p_payload->>'external_id',
            left(coalesce(nullif(p_payload->>'display_name', ''), 'Slack'), 200), p_payload->>'secret', 'active',
            l.user_id, nullif(p_payload->>'installer_external_id', ''), granted_scopes)
    ON CONFLICT (platform, external_id) DO UPDATE SET org_id = EXCLUDED.org_id, secret = EXCLUDED.secret,
      display_name = EXCLUDED.display_name, status = 'active', created_by = EXCLUDED.created_by,
      installer_external_id = EXCLUDED.installer_external_id, granted_scopes = EXCLUDED.granted_scopes,
      updated_at = clock_timestamp()
    RETURNING * INTO x;
    UPDATE public.chat_app_link_codes SET consumed_at = clock_timestamp(), connection_id = x.id WHERE id = l.id;
    RETURN jsonb_build_object('id', x.id, 'display_name', x.display_name, 'project_id', l.project_id,
      'granted_scopes', to_jsonb(x.granted_scopes));

  ELSIF p_action = 'slack_install_failed' THEN
    IF coalesce(p_payload->>'code_hash', '') !~ '^[0-9a-f]{64}$'
       OR coalesce(p_payload->>'failure', '') NOT IN ('taken','cancelled','expired','slack_error') THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO l FROM public.chat_app_link_codes
    WHERE code_hash = p_payload->>'code_hash' AND purpose = 'slack_install' FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('recorded', false);
    END IF;
    -- Record only while the link is still open; repeat calls are idempotent.
    IF l.consumed_at IS NULL AND l.failed_at IS NULL AND l.expires_at > clock_timestamp() THEN
      UPDATE public.chat_app_link_codes
      SET failure = p_payload->>'failure',
          failed_at = clock_timestamp(),
          failure_team = left(nullif(btrim(coalesce(p_payload->>'team', '')), ''), 200)
      WHERE id = l.id RETURNING * INTO l;
      RETURN jsonb_build_object('recorded', true, 'failure', l.failure, 'team', l.failure_team);
    END IF;
    RETURN jsonb_build_object('recorded', false, 'failure', l.failure, 'team', l.failure_team);

  ELSIF p_action = 'revoke_connection' THEN
    UPDATE public.chat_app_connections SET status = 'revoked', secret = NULL, lease_owner = NULL,
      lease_expires_at = NULL, granted_scopes = '{}'::text[], updated_at = clock_timestamp()
    WHERE platform = platform_name AND external_id = p_payload->>'external_id'
    RETURNING * INTO x;
    IF NOT FOUND THEN RETURN jsonb_build_object('revoked', false); END IF;
    PERFORM public._chat_app_stop_connection(x.id, false);
    RETURN jsonb_build_object('revoked', true, 'id', x.id);

  ELSIF p_action = 'removed_there' THEN
    SELECT * INTO c FROM public.chat_app_conversations
    WHERE platform = platform_name AND connection_id IS NOT DISTINCT FROM connection
      AND external_chat_id = p_payload->>'external_chat_id' AND state IN ('asking','active') FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('marked', false); END IF;
    IF c.state = 'asking' THEN
      UPDATE public.chat_app_conversations SET state = 'removed', updated_at = clock_timestamp() WHERE id = c.id;
    ELSE
      UPDATE public.chat_app_conversations SET stopped_reason = 'removed_there', updated_at = clock_timestamp()
      WHERE id = c.id;
    END IF;
    UPDATE public.chat_app_replies SET state = 'abandoned', finished_at = clock_timestamp()
    WHERE conversation_id = c.id AND state = 'pending' AND run_id IS NULL;
    RETURN jsonb_build_object('marked', true, 'conversation_id', c.id);

  ELSIF p_action = 'scrub' THEN
    -- Question text is kept in Agent history; the inbox copy goes after 7 days.
    UPDATE public.chat_app_inbox SET payload = payload - 'text'
    WHERE state = 'done' AND finished_at < clock_timestamp() - interval '7 days' AND payload ? 'text';
    -- Finished rows go after 30 days (a daily limit reads only today's replies),
    -- spent codes after a day.
    DELETE FROM public.chat_app_replies
    WHERE state IN ('done','abandoned') AND finished_at < clock_timestamp() - interval '30 days';
    DELETE FROM public.chat_app_inbox
    WHERE state = 'done' AND finished_at < clock_timestamp() - interval '30 days';
    DELETE FROM public.chat_app_link_codes WHERE expires_at < clock_timestamp() - interval '1 day';
    DELETE FROM public.chat_app_people WHERE checked_at < clock_timestamp() - interval '1 day';
    RETURN jsonb_build_object('scrubbed', true);
  END IF;
  RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
END $$;

REVOKE ALL ON FUNCTION public.chat_app_gateway_command(text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.chat_app_gateway_command(text, text, jsonb) TO service_role;

COMMIT;
