-- Channel 1 run IDs are opaque. Expand beside legacy UUIDs; no table rewrite,
-- no change to either RPC signature. Retain UUIDs for the non-Slack sync join.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.chat_app_inbox ADD COLUMN host_run_id text;
ALTER TABLE public.chat_app_threads ADD COLUMN archived boolean NOT NULL DEFAULT false;
ALTER TABLE public.chat_app_replies ADD COLUMN host_run_id text,
  DROP CONSTRAINT chat_app_replies_check,
  ADD CONSTRAINT chat_app_replies_has_source CHECK (
    run_id IS NOT NULL OR host_run_id IS NOT NULL OR notice_code IS NOT NULL);
CREATE UNIQUE INDEX chat_app_replies_host_run_id ON public.chat_app_replies(host_run_id)
  WHERE host_run_id IS NOT NULL;
CREATE INDEX chat_app_inbox_slack_pending ON public.chat_app_inbox
  (connection_id, external_chat_id, external_thread_key, created_at, id)
  WHERE platform = 'slack' AND kind = 'question' AND state = 'pending';

-- Never widen an existing owner-only grant. Retire public asking before
-- removing the settings control that was used to restrict it.
UPDATE public.chat_app_conversations SET who_can_ask = 'members', updated_at = clock_timestamp()
WHERE platform = 'slack' AND who_can_ask = 'anyone' AND state IN ('active','asking');

-- Stop old writers as well as new ones. Never turn a queued ADE answer into a
-- Slack answer during cutover. Revoke any outstanding lease on such rows.
UPDATE public.chat_app_threads t SET synced = false
FROM public.chat_app_conversations c WHERE c.id = t.conversation_id AND c.platform = 'slack' AND t.synced;
UPDATE public.chat_app_replies r SET state = 'abandoned', finished_at = clock_timestamp(),
  lease_owner = NULL, lease_expires_at = NULL, fence = fence + 1
FROM public.chat_app_conversations c WHERE c.id = r.conversation_id AND c.platform = 'slack'
  AND r.state IN ('pending','active') AND r.run_id IS NOT NULL
  AND (r.inbox_id IS NULL OR r.payload->>'origin' = 'ade');

CREATE OR REPLACE FUNCTION public._chat_app_conversation_json(c public.chat_app_conversations)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'project_id', c.project_id, 'platform', c.platform, 'connection_id', c.connection_id,
    'chat_kind', c.chat_kind, 'display_name', c.display_name, 'knock_hint', c.knock_hint,
    'state', c.state, 'enabled', c.enabled, 'owner_user_id', c.owner_user_id,
    'owner_name', (SELECT coalesce(nullif(p.display_name, ''), p.email) FROM public.profiles p
                   WHERE p.user_id = c.owner_user_id),
    'owner_known', c.owner_external_id IS NOT NULL,
    'who_can_ask', c.who_can_ask, 'daily_limit_units', c.daily_limit_units, 'locale', c.locale,
    'stopped_reason', c.stopped_reason, 'used_today_units', public._chat_app_used_today(c.id),
    'working', EXISTS (SELECT 1 FROM public.chat_app_replies r
                       WHERE r.conversation_id = c.id AND r.state = 'active' AND (r.run_id IS NOT NULL OR r.host_run_id IS NOT NULL)),
    'last_activity_at', (SELECT max(t.last_activity_at) FROM public.chat_app_threads t
                         WHERE t.conversation_id = c.id),
    'workspace_name', (SELECT x.display_name FROM public.chat_app_connections x WHERE x.id = c.connection_id),
    'granted_scopes', coalesce(
      (SELECT to_jsonb(x.granted_scopes) FROM public.chat_app_connections x WHERE x.id = c.connection_id),
      '[]'::jsonb
    ),
    -- The space ran out of Agent hours on this chat's latest question (banner).
    'no_hours', coalesce((SELECT q.outcome = 'refused:runtime_credit_unavailable'
                          FROM public.chat_app_inbox q
                          WHERE q.conversation_id = c.id AND q.kind = 'question' AND q.state = 'done'
                          ORDER BY q.created_at DESC LIMIT 1), false),
    'created_at', c.created_at)
$$;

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

  -- The latest 200 sessions are for display, not a reliable privacy check.
  IF p_action = 'is_slack_session' THEN
    RETURN jsonb_build_object('slack', EXISTS (
      SELECT FROM public.chat_app_threads t2
      JOIN public.chat_app_conversations c2 ON c2.id = t2.conversation_id
      WHERE c2.project_id = project AND c2.platform = 'slack'
        AND t2.agent_session_id = p_payload->>'session_id'
    ));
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
              'active', (NOT t2.archived AND c2.state = 'active' AND c2.enabled AND c2.stopped_reason IS NULL),
              'can_approve_in_chat', (
                c2.platform = 'slack' AND NOT t2.archived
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
            AND (p_payload->>'session_id' IS NULL OR t2.agent_session_id = p_payload->>'session_id')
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
              'run_id', coalesce(q.host_run_id, q.run_id::text),
              'session_id', t2.agent_session_id,
              'platform', q.platform,
              'asker_label', q.asker_label,
              'chat_name', c2.display_name
            ) AS item
          FROM public.chat_app_inbox q
          JOIN public.chat_app_conversations c2 ON c2.id = q.conversation_id
          JOIN public.chat_app_threads t2 ON t2.id = q.thread_id
          WHERE c2.project_id = project
            AND (q.host_run_id IS NOT NULL OR q.run_id IS NOT NULL)
            AND t2.agent_session_id IS NOT NULL
            AND (p_payload->>'session_id' IS NULL OR t2.agent_session_id = p_payload->>'session_id')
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
    IF c.platform = 'slack' AND (p_payload->>'synced')::boolean THEN
      RAISE EXCEPTION 'chat_app_denied' USING ERRCODE = '42501';
    END IF;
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
       OR coalesce(p_payload->>'who_can_ask', 'members') <> 'members'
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
      IF c.platform = 'slack' OR p_payload->>'who_can_ask' NOT IN ('owner','members','anyone')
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
      coalesce((SELECT jsonb_agg(coalesce(r.host_run_id, r.run_id::text)) FROM public.chat_app_replies r
                WHERE r.conversation_id = c.id AND r.state = 'active' AND (r.host_run_id IS NOT NULL OR r.run_id IS NOT NULL)), '[]'));
  ELSE
    RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
  END IF;
  RETURN public._chat_app_conversation_json(c);
END $$;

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
  submitted_id text;
  legacy_id uuid;
  host_id text;
  is_slack boolean;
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
        AND th.agent_session_id IS NOT NULL AND NOT th.archived AND NOT th.muted) THEN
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

  ELSIF p_action = 'renew_lease' THEN
    -- An expired or superseded fence must never be brought back to life.
    IF p_payload->>'kind' = 'inbox' THEN
      UPDATE public.chat_app_inbox SET lease_expires_at = clock_timestamp() + lease
      WHERE id = (p_payload->>'id')::uuid AND lease_owner = p_worker
        AND fence = (p_payload->>'fence')::bigint AND lease_expires_at > clock_timestamp();
    ELSIF p_payload->>'kind' = 'reply' THEN
      -- A snapshot can take longer than a channel removal or owner change.
      -- Revalidate the route under this lease just before external I/O.
      UPDATE public.chat_app_replies a SET lease_expires_at = clock_timestamp() + lease
      WHERE a.id = (p_payload->>'id')::uuid AND a.lease_owner = p_worker
        AND a.fence = (p_payload->>'fence')::bigint AND a.lease_expires_at > clock_timestamp()
        AND (NOT (p_payload ? 'slack_run_id') OR EXISTS (
          SELECT FROM public.chat_app_inbox q
          JOIN public.chat_app_conversations ac ON ac.id = q.conversation_id
          JOIN public.chat_app_threads th ON th.id = q.thread_id AND th.conversation_id = ac.id
          JOIN public.chat_app_connections ax ON ax.id = ac.connection_id AND ax.status = 'active'
          WHERE q.id = a.inbox_id AND ac.id = a.conversation_id AND th.id = a.thread_id
            AND a.state = 'active' AND a.payload->>'origin' IS DISTINCT FROM 'ade'
            AND q.kind = 'question' AND q.platform = 'slack' AND ac.platform = 'slack'
            AND ac.enabled AND ac.state = 'active' AND ac.stopped_reason IS NULL
            AND ac.owner_user_id::text = p_payload->>'owner_user_id'
            AND ac.connection_id = q.connection_id AND ac.external_chat_id = q.external_chat_id
            AND NOT th.archived AND th.agent_session_id = p_payload->>'session_id'
            AND coalesce(q.host_run_id, q.run_id::text) = p_payload->>'slack_run_id'
            AND coalesce(a.host_run_id, a.run_id::text) = p_payload->>'slack_run_id'
        ));
    ELSE
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'chat_app_stale_fence' USING ERRCODE = '55000'; END IF;
    RETURN '{}'::jsonb;

  ELSIF p_action = 'claim_inbox' THEN
    SELECT * INTO i FROM public.chat_app_inbox q
    WHERE q.state IN ('pending','waiting')
      AND (q.lease_expires_at IS NULL OR q.lease_expires_at <= clock_timestamp())
      -- Two workers must not create competing sessions before the first
      -- Slack question obtains its thread_id. Control presses bypass this.
      AND (q.platform <> 'slack' OR q.kind <> 'question' OR NOT EXISTS (
        SELECT 1 FROM public.chat_app_inbox e WHERE e.platform = 'slack' AND e.kind = 'question'
          AND e.state = 'pending' AND e.connection_id = q.connection_id
          AND e.external_chat_id = q.external_chat_id AND e.external_thread_key = q.external_thread_key
          AND (e.created_at, e.id) < (q.created_at, q.id)))
      AND (q.thread_id IS NULL OR (
        NOT EXISTS (SELECT 1 FROM public.chat_app_replies a WHERE a.thread_id = q.thread_id
                    AND a.state = 'active' AND (a.host_run_id IS NOT NULL OR a.run_id IS NOT NULL))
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
      WHERE conversation_id = c.id AND NOT archived AND external_thread_key = p_payload->>'external_thread_key';
      IF NOT FOUND THEN
        -- A reply to one of our messages continues that message's thread.
        SELECT th.* INTO t FROM public.chat_app_threads th
        JOIN public.chat_app_replies rp ON rp.thread_id = th.id
        WHERE th.conversation_id = c.id AND NOT th.archived AND rp.external_message_id = p_payload->>'external_thread_key'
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
                        AND a.state = 'active' AND (a.host_run_id IS NOT NULL OR a.run_id IS NOT NULL)),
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
    SELECT platform = 'slack' INTO is_slack FROM public.chat_app_conversations
      WHERE id = (p_payload->>'conversation_id')::uuid;
    INSERT INTO public.chat_app_threads (conversation_id, external_thread_key, synced)
    VALUES ((p_payload->>'conversation_id')::uuid, p_payload->>'external_thread_key', NOT is_slack)
    ON CONFLICT (conversation_id, external_thread_key) DO UPDATE SET last_activity_at = clock_timestamp()
    RETURNING * INTO t;
    -- Never reassign old inbox receipts to a different Host session. Rotation
    -- retires the route, not the provenance or the private-context guard.
    IF is_slack AND t.agent_session_id IS NOT NULL AND
       (coalesce((p_payload->>'reset_session')::boolean, false) OR
        t.agent_session_id <> p_payload->>'agent_session_id') THEN
      UPDATE public.chat_app_threads SET archived = true, external_thread_key = 'archived:' || id::text
      WHERE id = t.id;
      INSERT INTO public.chat_app_threads (conversation_id, external_thread_key, synced)
      VALUES (t.conversation_id, p_payload->>'external_thread_key', false) RETURNING * INTO t;
    END IF;
    IF p_payload->>'agent_session_id' IS NOT NULL
       OR coalesce((p_payload->>'reset_session')::boolean, false) THEN
      -- /new, or idle too long: the next question starts a new Agent session.
      UPDATE public.chat_app_threads SET
        agent_session_id = p_payload->>'agent_session_id',
        synced = CASE WHEN is_slack THEN false WHEN coalesce((p_payload->>'reset_session')::boolean, false) THEN true ELSE synced END,
        muted = CASE WHEN coalesce((p_payload->>'reset_session')::boolean, false) THEN false ELSE muted END,
        synced_at = CASE
          WHEN agent_session_id IS DISTINCT FROM (p_payload->>'agent_session_id')
            OR coalesce((p_payload->>'reset_session')::boolean, false)
          THEN clock_timestamp()
          ELSE synced_at
        END
      WHERE id = t.id RETURNING * INTO t;
    END IF;
    IF NOT is_slack AND p_payload ? 'synced' THEN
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
                      AND a.state = 'active' AND (a.host_run_id IS NOT NULL OR a.run_id IS NOT NULL)));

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
      WHERE c2.platform <> 'slack' AND th.synced = true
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
    RETURN jsonb_build_object('id', r.id, 'run_id', coalesce(r.host_run_id, r.run_id::text), 'state', r.state,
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
    IF NOT FOUND OR i.fence IS DISTINCT FROM (p_payload->>'fence')::bigint
       OR i.lease_owner IS DISTINCT FROM p_worker OR i.lease_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'chat_app_stale_fence' USING ERRCODE = '55000';
    END IF;
    IF p_payload->>'state' NOT IN ('done','waiting') THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    submitted_id := coalesce(p_payload->>'run_id', p_payload->'reply'->>'run_id');
    IF submitted_id IS DISTINCT FROM (p_payload->'reply'->>'run_id') OR submitted_id = '' THEN
      RAISE EXCEPTION 'chat_app_invalid_request' USING ERRCODE = '22023';
    END IF;
    IF submitted_id ~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' THEN
      legacy_id := submitted_id::uuid;
    ELSE
      host_id := submitted_id;
    END IF;
    -- Bind a newly created Host session under the SAME fence as the receipt.
    IF submitted_id IS NOT NULL AND p_payload->>'agent_session_id' IS NOT NULL THEN
      UPDATE public.chat_app_threads SET agent_session_id = p_payload->>'agent_session_id',
        synced_at = clock_timestamp()
      WHERE id = (p_payload->>'thread_id')::uuid AND conversation_id = (p_payload->>'conversation_id')::uuid
        AND NOT archived AND (agent_session_id IS NULL OR agent_session_id = p_payload->>'agent_session_id');
      IF NOT FOUND THEN RAISE EXCEPTION 'chat_app_stale_fence' USING ERRCODE = '55000'; END IF;
    END IF;
    UPDATE public.chat_app_inbox SET state = p_payload->>'state', outcome = p_payload->>'outcome',
      conversation_id = coalesce((p_payload->>'conversation_id')::uuid, conversation_id),
      thread_id = coalesce((p_payload->>'thread_id')::uuid, thread_id),
      request_id = coalesce((p_payload->>'request_id')::uuid, request_id),
      run_id = legacy_id, host_run_id = host_id,
      asker_label = coalesce(left(nullif(btrim(p_payload->>'asker_label'), ''), 200), asker_label),
      finished_at = CASE WHEN p_payload->>'state' = 'done' THEN clock_timestamp() END,
      lease_owner = NULL, lease_expires_at = NULL
    WHERE id = i.id RETURNING * INTO i;
    IF p_payload ? 'reply' AND i.conversation_id IS NOT NULL THEN
      -- The inbox loop has already said a notice; a Run reply is followed from now
      -- on. A queued question's "next" message becomes its working message.
      INSERT INTO public.chat_app_replies (conversation_id, thread_id, inbox_id, run_id, host_run_id, notice_code, payload, state)
      VALUES (i.conversation_id, i.thread_id, i.id, legacy_id, host_id,
              p_payload->'reply'->>'notice_code', coalesce(p_payload->'reply'->'payload', '{}'),
              CASE WHEN p_payload->'reply'->>'run_id' IS NULL THEN 'done' ELSE 'active' END)
      ON CONFLICT (inbox_id) WHERE inbox_id IS NOT NULL DO UPDATE SET
        run_id = EXCLUDED.run_id, host_run_id = EXCLUDED.host_run_id, notice_code = EXCLUDED.notice_code,
        payload = public.chat_app_replies.payload || EXCLUDED.payload,
        state = EXCLUDED.state, thread_id = EXCLUDED.thread_id,
        rendered_digest = NULL, next_attempt_at = NULL
      RETURNING * INTO r;
    END IF;
    RETURN jsonb_build_object('inbox', to_jsonb(i) || jsonb_build_object('run_id', submitted_id),
      'reply', CASE WHEN r.id IS NOT NULL THEN to_jsonb(r) || jsonb_build_object('run_id', submitted_id) END);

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
    RETURN jsonb_build_object('reply', to_jsonb(r) || jsonb_build_object('run_id', coalesce(r.host_run_id, r.run_id::text)),
      'conversation', to_jsonb(c) || jsonb_build_object(
        'owner_name', (SELECT coalesce(nullif(p.display_name, ''), p.email) FROM public.profiles p
                       WHERE p.user_id = c.owner_user_id),
        'project_name', (SELECT pr.name FROM public.projects pr WHERE pr.id = c.project_id),
        -- Whether people can continue a thread without a mention (Slack history scopes).
        'granted_scopes', (SELECT to_jsonb(k.granted_scopes) FROM public.chat_app_connections k
                           WHERE k.id = c.connection_id),
        'workspace_name', (SELECT display_name FROM public.chat_app_connections WHERE id = c.connection_id)),
      'thread', (SELECT to_jsonb(th) FROM public.chat_app_threads th WHERE th.id = r.thread_id),
      'inbox', (SELECT to_jsonb(q) - 'payload' || jsonb_build_object(
                  'run_id', coalesce(q.host_run_id, q.run_id::text), 'message_id', q.payload->'message_id',
                  'guest_query_id', q.payload->'guest_query_id', 'response_url', q.payload->'response_url',
                  'req_id', q.payload->'req_id')
                FROM public.chat_app_inbox q WHERE q.id = r.inbox_id));

  ELSIF p_action = 'save_reply' THEN
    SELECT * INTO r FROM public.chat_app_replies WHERE id = (p_payload->>'id')::uuid FOR UPDATE;
    IF NOT FOUND OR r.fence IS DISTINCT FROM (p_payload->>'fence')::bigint
       OR r.lease_owner IS DISTINCT FROM p_worker OR r.lease_expires_at <= clock_timestamp() THEN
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
    -- Host runs aren't legacy agent_runs. A fenced, live observation (also
    -- waiting for approval) counts as activity on that exact computer. No
    -- immortal occupant if the gateway crashes; never wake a paused machine.
    IF r.state = 'active' AND r.host_run_id IS NOT NULL AND r.inbox_id IS NOT NULL
       AND r.payload->'host_run'->>'device_id' IS NOT NULL THEN
      UPDATE public.cloud_workbenches w SET last_activity_at = clock_timestamp()
      FROM public.chat_app_conversations ac
      WHERE ac.id = r.conversation_id AND ac.platform = 'slack' AND ac.state = 'active'
        AND ac.enabled AND ac.stopped_reason IS NULL AND w.user_id = ac.owner_user_id
        AND w.project_id = ac.project_id AND w.workbench_kind = 'personal_agent'
        AND w.host_device_id::text = r.payload->'host_run'->>'device_id'
        AND w.state = 'running' AND w.owner_deleted_at IS NULL
        AND w.last_activity_at < clock_timestamp() - interval '15 seconds';
    END IF;
    RETURN to_jsonb(r) || jsonb_build_object('run_id', coalesce(r.host_run_id, r.run_id::text));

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
    WHERE conversation_id = c.id AND state = 'pending' AND run_id IS NULL AND host_run_id IS NULL;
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

REVOKE ALL ON FUNCTION public.chat_app_command(text, uuid, jsonb),
  public.chat_app_gateway_command(text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.chat_app_command(text, uuid, jsonb),
  public.chat_app_gateway_command(text, text, jsonb) TO service_role;
COMMIT;
