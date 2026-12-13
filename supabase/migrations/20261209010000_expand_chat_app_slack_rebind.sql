-- Expand-only: "Add again" works after PuppyOne was removed from a Slack
-- channel. Such a conversation stays active with stopped_reason
-- 'removed_there'; picking the channel again used to return it unchanged, so
-- it kept saying it had paused. Now picking it clears the reason, applies the
-- picked language / who-can-ask and says hello again, and the channel list
-- marks such a channel `removed` so Desktop offers it as pickable.
-- Only chat_app_command is replaced, from its latest definition
-- (20261208160000); no columns, no triggers, nothing dropped.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE OR REPLACE FUNCTION public.chat_app_command(p_action text, p_user uuid, p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  project text := p_payload->>'project_id';
  role text;
  organization text;
  c public.chat_app_conversations;
  t public.chat_app_threads;
  l public.chat_app_link_codes;
  x public.chat_app_connections;
  platform_name text := p_payload->>'platform';
  changed jsonb := '{}';
BEGIN
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user) THEN
    RAISE EXCEPTION 'chat_app_denied' USING ERRCODE = '42501';
  END IF;

  role := public._chat_app_role(project, p_user);
  IF role IS NULL THEN
    RAISE EXCEPTION 'chat_app_denied' USING ERRCODE = '42501';
  END IF;
  organization := (SELECT org_id FROM public.projects WHERE id = project);

  IF p_action = 'list' THEN
    FOR c IN SELECT * FROM public.chat_app_conversations
             WHERE project_id = project AND state = 'active' FOR UPDATE LOOP
      PERFORM public._chat_app_check_owner(c);
    END LOOP;
    RETURN jsonb_build_object(
      'can_manage', role = 'admin',
      'conversations', coalesce((SELECT jsonb_agg(public._chat_app_conversation_json(c2) ORDER BY c2.state, c2.created_at)
        FROM public.chat_app_conversations c2 WHERE c2.project_id = project AND c2.state IN ('asking','active')), '[]'),
      'connections', CASE WHEN role = 'admin' THEN coalesce((SELECT jsonb_agg(public._chat_app_connection_json(x2, p_user)
        ORDER BY x2.created_at) FROM public.chat_app_connections x2
        WHERE x2.org_id = organization AND x2.status <> 'revoked'), '[]') ELSE '[]' END);
  END IF;

  IF p_action = 'list_sessions' THEN
    RETURN jsonb_build_object(
      'can_manage', role = 'admin',
      'sessions', coalesce((
        SELECT jsonb_agg(s.item ORDER BY s.last_activity_at DESC)
        FROM (
          SELECT
            t2.last_activity_at,
            public._chat_app_session_json(t2, c2) || jsonb_build_object(
              'can_approve_in_chat', (
                c2.platform = 'slack'
                AND c2.state = 'active'
                AND c2.enabled
                AND c2.stopped_reason IS NULL
                AND c2.owner_user_id = p_user
                AND c2.owner_external_id IS NOT NULL
              )
            ) AS item
          FROM public.chat_app_threads t2
          JOIN public.chat_app_conversations c2 ON c2.id = t2.conversation_id
          WHERE c2.project_id = project
            AND c2.state IN ('active', 'removed')
            AND t2.agent_session_id IS NOT NULL
          ORDER BY t2.last_activity_at DESC
          LIMIT 200
        ) s
      ), '[]'),
      'runs', coalesce((
        SELECT jsonb_agg(r.item ORDER BY r.created_at DESC)
        FROM (
          SELECT
            q.created_at,
            jsonb_build_object(
              'run_id', q.run_id,
              'session_id', t2.agent_session_id,
              'platform', q.platform,
              'asker_label', q.asker_label,
              'chat_name', c2.display_name
            ) AS item
          FROM public.chat_app_inbox q
          JOIN public.chat_app_conversations c2 ON c2.id = q.conversation_id
          JOIN public.chat_app_threads t2 ON t2.id = q.thread_id
          WHERE c2.project_id = project
            AND q.run_id IS NOT NULL
            AND t2.agent_session_id IS NOT NULL
          ORDER BY q.created_at DESC
          LIMIT 500
        ) r
      ), '[]'));
  END IF;

  IF role <> 'admin' THEN
    RAISE EXCEPTION 'chat_app_denied' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'set_sync' THEN
    IF coalesce(p_payload->>'session_id', '') = ''
       OR jsonb_typeof(p_payload->'synced') <> 'boolean' THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    SELECT t2.* INTO t
    FROM public.chat_app_threads t2
    JOIN public.chat_app_conversations c2 ON c2.id = t2.conversation_id
    WHERE c2.project_id = project
      AND t2.agent_session_id = p_payload->>'session_id'
    ORDER BY t2.last_activity_at DESC
    LIMIT 1
    FOR UPDATE OF t2;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'chat_app_not_found' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO c FROM public.chat_app_conversations WHERE id = t.conversation_id;
    UPDATE public.chat_app_threads SET
      synced = (p_payload->>'synced')::boolean,
      synced_at = CASE
        WHEN (p_payload->>'synced')::boolean AND NOT synced THEN clock_timestamp()
        ELSE synced_at
      END
    WHERE id = t.id
    RETURNING * INTO t;
    RETURN public._chat_app_session_json(t, c) || jsonb_build_object(
      'can_approve_in_chat', (
        c.platform = 'slack'
        AND c.state = 'active'
        AND c.enabled
        AND c.stopped_reason IS NULL
        AND c.owner_user_id = p_user
        AND c.owner_external_id IS NOT NULL
      )
    );
  END IF;

  IF p_action = 'start_link' THEN
    IF platform_name IS NULL OR p_payload->>'purpose' NOT IN ('knock','slack_install','slack_wait')
       OR (p_payload->>'purpose' = 'knock') <> (platform_name IN ('telegram','wecom'))
       OR coalesce(p_payload->>'code_hash', '') !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    IF p_payload->>'purpose' = 'slack_wait' OR platform_name = 'wecom' THEN
      SELECT * INTO x FROM public.chat_app_connections
      WHERE id = (p_payload->>'connection_id')::uuid AND org_id = organization AND platform = platform_name;
      IF NOT FOUND OR x.status <> 'active' THEN
        RAISE EXCEPTION 'chat_app_connection_not_ready' USING ERRCODE = '55000';
      END IF;
      -- Slack invites are matched to the installer, so only they can wait in it.
      IF platform_name = 'slack' AND (x.created_by IS DISTINCT FROM p_user OR x.installer_external_id IS NULL) THEN
        RAISE EXCEPTION 'chat_app_connection_not_ready' USING ERRCODE = '55000';
      END IF;
    END IF;
    -- A new wait replaces the previous open one from the same person and app.
    -- Already-failed links stay failed (not flipped to done).
    UPDATE public.chat_app_link_codes SET consumed_at = clock_timestamp()
    WHERE project_id = project AND user_id = p_user AND platform = platform_name
      AND purpose = p_payload->>'purpose' AND consumed_at IS NULL AND failed_at IS NULL;
    INSERT INTO public.chat_app_link_codes (purpose, code_hash, platform, project_id, user_id, connection_id, expires_at)
    VALUES (p_payload->>'purpose', p_payload->>'code_hash', platform_name, project, p_user, x.id,
            clock_timestamp() + interval '10 minutes')
    RETURNING * INTO l;
    RETURN public._chat_app_link_json(l);
  ELSIF p_action = 'link_status' THEN
    SELECT * INTO l FROM public.chat_app_link_codes
    WHERE id = (p_payload->>'link_id')::uuid AND project_id = project AND user_id = p_user;
    IF NOT FOUND THEN RAISE EXCEPTION 'chat_app_not_found' USING ERRCODE = '42501'; END IF;
    RETURN public._chat_app_link_json(l);
  ELSIF p_action = 'connect' THEN
    IF platform_name <> 'wecom' OR coalesce(p_payload->>'external_id', '') = ''
       OR coalesce(p_payload->>'secret', '') = '' THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO x FROM public.chat_app_connections
    WHERE platform = 'wecom' AND external_id = p_payload->>'external_id' FOR UPDATE;
    -- A bot belongs to the space it works for, or that is checking it now. One
    -- that failed, was displaced or was revoked can be connected elsewhere.
    IF FOUND AND x.org_id <> organization AND (x.status = 'active'
       OR (x.status = 'pending' AND x.updated_at > clock_timestamp() - interval '5 minutes')) THEN
      RAISE EXCEPTION 'chat_app_connection_taken' USING ERRCODE = '55000';
    END IF;
    IF FOUND AND x.org_id <> organization THEN
      -- The other space's chats on this bot end: its messages now come here.
      PERFORM public._chat_app_stop_connection(x.id, true);
    END IF;
    INSERT INTO public.chat_app_connections (org_id, platform, external_id, display_name, secret, status, created_by)
    VALUES (organization, 'wecom', p_payload->>'external_id', coalesce(nullif(p_payload->>'display_name', ''), 'WeCom bot'),
            p_payload->>'secret', 'pending', p_user)
    ON CONFLICT (platform, external_id) DO UPDATE SET org_id = EXCLUDED.org_id, secret = EXCLUDED.secret,
      display_name = EXCLUDED.display_name, status = 'pending', created_by = EXCLUDED.created_by,
      lease_owner = NULL, lease_expires_at = NULL, fence = public.chat_app_connections.fence + 1,
      updated_at = clock_timestamp()
    RETURNING * INTO x;
    RETURN public._chat_app_connection_json(x, p_user);
  ELSIF p_action = 'slack_connection' THEN
    -- One of this space's Slack workspaces, for the API process that lists its
    -- channels and joins one. The token never leaves the server.
    SELECT * INTO x FROM public.chat_app_connections
    WHERE id = (p_payload->>'connection_id')::uuid AND org_id = organization AND platform = 'slack';
    IF NOT FOUND OR x.status <> 'active' OR x.secret IS NULL THEN
      RAISE EXCEPTION 'chat_app_connection_not_ready' USING ERRCODE = '55000';
    END IF;
    RETURN jsonb_build_object('id', x.id, 'external_id', x.external_id, 'display_name', x.display_name,
      'secret', x.secret, 'granted_scopes', to_jsonb(x.granted_scopes),
      -- Who the caller is in that Slack: known directly when they installed it,
      -- else looked up by their confirmed email.
      'installer_external_id', CASE WHEN x.created_by = p_user THEN x.installer_external_id END,
      'email', (SELECT u.email FROM auth.users u WHERE u.id = p_user AND u.email_confirmed_at IS NOT NULL),
      'bound', coalesce((SELECT jsonb_object_agg(c2.external_chat_id, jsonb_build_object(
          'here', c2.project_id = project, 'state', c2.state,
          -- Removed from the channel there: this project may pick it again.
          'removed', c2.stopped_reason IS NOT DISTINCT FROM 'removed_there',
          'conversation_id', CASE WHEN c2.project_id = project THEN c2.id END))
        FROM public.chat_app_conversations c2
        WHERE c2.connection_id = x.id AND c2.state IN ('asking','active')), '{}'));
  ELSIF p_action = 'bind' THEN
    -- Desktop picked a Slack channel. Picking it is the "allow": no code, no
    -- knock, no second click. The picker owns it there.
    IF platform_name IS DISTINCT FROM 'slack'
       OR coalesce(p_payload->>'external_chat_id', '') !~ '^[CG][A-Z0-9]{2,30}$'
       OR coalesce(p_payload->>'who_can_ask', 'members') NOT IN ('owner','members','anyone')
       OR coalesce(p_payload->>'locale', 'en') NOT IN ('en','zh') THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO x FROM public.chat_app_connections
    WHERE id = (p_payload->>'connection_id')::uuid AND org_id = organization AND platform = 'slack';
    IF NOT FOUND OR x.status <> 'active' THEN
      RAISE EXCEPTION 'chat_app_connection_not_ready' USING ERRCODE = '55000';
    END IF;
    SELECT * INTO c FROM public.chat_app_conversations
    WHERE platform = 'slack' AND connection_id = x.id AND external_chat_id = p_payload->>'external_chat_id'
      AND state IN ('asking','active') FOR UPDATE;
    IF FOUND AND c.project_id <> project THEN
      RAISE EXCEPTION 'chat_app_channel_taken' USING ERRCODE = '55000';
    END IF;
    IF FOUND AND c.state = 'active' AND c.stopped_reason IS DISTINCT FROM 'removed_there' THEN
      RETURN public._chat_app_conversation_json(c);  -- picked again: nothing changes
    END IF;
    IF FOUND AND c.state = 'active' THEN
      -- It was removed from the channel there, and the API process has joined
      -- it again: picking it is "Add again", so it answers there once more.
      UPDATE public.chat_app_conversations SET stopped_reason = NULL,
        who_can_ask = coalesce(p_payload->>'who_can_ask', 'members'),
        locale = coalesce(p_payload->>'locale', 'en'),
        display_name = left(coalesce(nullif(btrim(p_payload->>'display_name'), ''), c.display_name), 64),
        updated_at = clock_timestamp()
      WHERE id = c.id RETURNING * INTO c;
    ELSIF FOUND THEN
      -- It already knocked (someone sent /invite): picking it lets it in.
      UPDATE public.chat_app_conversations SET state = 'active', decided_by = p_user,
        decided_at = clock_timestamp(), who_can_ask = coalesce(p_payload->>'who_can_ask', 'members'),
        locale = coalesce(p_payload->>'locale', 'en'), updated_at = clock_timestamp()
      WHERE id = c.id RETURNING * INTO c;
    ELSE
      INSERT INTO public.chat_app_conversations (project_id, org_id, platform, connection_id, external_chat_id,
        chat_kind, display_name, state, owner_user_id, owner_external_id, who_can_ask, locale,
        decided_by, decided_at)
      VALUES (project, organization, 'slack', x.id, p_payload->>'external_chat_id', 'group',
        left(coalesce(nullif(btrim(p_payload->>'display_name'), ''), 'Slack channel'), 64), 'active',
        p_user, nullif(p_payload->>'owner_external_id', ''), coalesce(p_payload->>'who_can_ask', 'members'),
        coalesce(p_payload->>'locale', 'en'), p_user, clock_timestamp())
      RETURNING * INTO c;
    END IF;
    INSERT INTO public.chat_app_replies (conversation_id, notice_code) VALUES (c.id, 'welcome');
    RETURN public._chat_app_conversation_json(c);
  END IF;

  SELECT * INTO c FROM public.chat_app_conversations
  WHERE id = (p_payload->>'conversation_id')::uuid AND project_id = project FOR UPDATE;
  IF NOT FOUND OR c.state IN ('denied','removed') THEN
    RAISE EXCEPTION 'chat_app_not_found' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'decide' THEN
    IF p_payload->>'decision' NOT IN ('allow','deny') THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    IF c.state <> 'asking' THEN RAISE EXCEPTION 'chat_app_conflict' USING ERRCODE = '55000'; END IF;
    UPDATE public.chat_app_conversations SET
      state = CASE p_payload->>'decision' WHEN 'allow' THEN 'active' ELSE 'denied' END,
      decided_by = p_user, decided_at = clock_timestamp(), updated_at = clock_timestamp(),
      -- The language Desktop speaks when the chat is let in is the one the Agent speaks there.
      locale = CASE WHEN p_payload->>'locale' IN ('en','zh') THEN p_payload->>'locale' ELSE locale END
    WHERE id = c.id RETURNING * INTO c;
    IF c.state = 'active' THEN
      INSERT INTO public.chat_app_replies (conversation_id, notice_code) VALUES (c.id, 'welcome');
    END IF;
  ELSIF p_action = 'update' THEN
    IF c.state <> 'active' OR c.stopped_reason IS NOT NULL THEN
      RAISE EXCEPTION 'chat_app_conflict' USING ERRCODE = '55000';
    END IF;
    IF p_payload ? 'enabled' THEN
      IF jsonb_typeof(p_payload->'enabled') <> 'boolean' THEN
        RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023'; END IF;
      c.enabled := (p_payload->>'enabled')::boolean; changed := changed || '{"enabled":true}';
    END IF;
    IF p_payload ? 'who_can_ask' THEN
      -- Members are matched by email, which only Slack tells us.
      IF p_payload->>'who_can_ask' NOT IN ('owner','members','anyone')
         OR (p_payload->>'who_can_ask' = 'members' AND c.platform <> 'slack') THEN
        RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023'; END IF;
      c.who_can_ask := p_payload->>'who_can_ask'; changed := changed || '{"who_can_ask":true}';
    END IF;
    IF p_payload ? 'daily_limit_units' THEN
      IF jsonb_typeof(p_payload->'daily_limit_units') NOT IN ('number','null')
         OR (p_payload->>'daily_limit_units')::integer <= 0 THEN
        RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023'; END IF;
      c.daily_limit_units := (p_payload->>'daily_limit_units')::integer;
      changed := changed || '{"daily_limit_units":true}';
    END IF;
    IF p_payload ? 'display_name' THEN
      IF length(btrim(coalesce(p_payload->>'display_name', ''))) NOT BETWEEN 1 AND 64 THEN
        RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023'; END IF;
      c.display_name := btrim(p_payload->>'display_name'); changed := changed || '{"display_name":true}';
    END IF;
    IF p_payload ? 'locale' THEN
      IF coalesce(p_payload->>'locale', '') NOT IN ('en','zh') THEN
        RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023'; END IF;
      c.locale := p_payload->>'locale'; changed := changed || '{"locale":true}';
    END IF;
    IF changed = '{}' THEN RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023'; END IF;
    UPDATE public.chat_app_conversations SET enabled = c.enabled, who_can_ask = c.who_can_ask,
      daily_limit_units = c.daily_limit_units, display_name = c.display_name, locale = c.locale,
      updated_at = clock_timestamp()
    WHERE id = c.id RETURNING * INTO c;
  ELSIF p_action = 'take_over' THEN
    IF c.state <> 'active' OR c.stopped_reason IS DISTINCT FROM 'owner_left' THEN
      RAISE EXCEPTION 'chat_app_conflict' USING ERRCODE = '55000';
    END IF;
    -- The old owner's chat account must not keep asking as the new owner. The
    -- new owner's own account is known only on Slack, when they installed it.
    UPDATE public.chat_app_conversations SET owner_user_id = p_user, stopped_reason = NULL,
      owner_external_id = (SELECT k.installer_external_id FROM public.chat_app_connections k
        WHERE k.id = c.connection_id AND k.platform = 'slack' AND k.created_by = p_user),
      updated_at = clock_timestamp()
    WHERE id = c.id RETURNING * INTO c;
  ELSIF p_action = 'remove' THEN
    UPDATE public.chat_app_conversations SET state = 'removed', updated_at = clock_timestamp()
    WHERE id = c.id RETURNING * INTO c;
    UPDATE public.chat_app_inbox SET state = 'done', outcome = 'removed', finished_at = clock_timestamp(),
      lease_owner = NULL, lease_expires_at = NULL
    WHERE conversation_id = c.id AND state IN ('pending','waiting');
    IF c.stopped_reason IS DISTINCT FROM 'removed_there' THEN
      INSERT INTO public.chat_app_replies (conversation_id, notice_code) VALUES (c.id, 'removed');
    END IF;
    RETURN public._chat_app_conversation_json(c) || jsonb_build_object('stop_runs',
      coalesce((SELECT jsonb_agg(r.run_id) FROM public.chat_app_replies r
                WHERE r.conversation_id = c.id AND r.state = 'active' AND r.run_id IS NOT NULL), '[]'));
  ELSE
    RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
  END IF;
  RETURN public._chat_app_conversation_json(c);
END $$;

REVOKE ALL ON FUNCTION public.chat_app_command(text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.chat_app_command(text, uuid, jsonb) TO service_role;

COMMIT;
