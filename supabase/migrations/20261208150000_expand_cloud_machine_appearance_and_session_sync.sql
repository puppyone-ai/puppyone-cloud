-- Additive: cross-device Cloud Machine identity & session sync.
--
-- 1. projects.appearance (jsonb): authoritative per-Cloud-Machine visual identity
--    (retro silhouette `shape`, hex `color`, composer `banner`, and extensible
--    future keys) so every device and teammate sees the exact same machine logo
--    and banner.
-- 2. agent_run_project_history_view(p_user, p_project, p_limit): project-scoped
--    hosted `cloud_pi` session history across all visible `kind = 'agent'`
--    surfaces of a project so fresh devices without a cached `agent_id` can
--    discover sessions in one request (eliminating HTTP 422 fallback errors).
-- 3. personal_agent_sessions: strictly user-owned, project-scoped control-plane
--    catalog & transcript store for Personal BYO Agent conversations (Codex,
--    Claude Code, GitHub Copilot, and future CLI providers), with soft-delete
--    tombstones so deletions stay consistent across devices.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

-- ── 1. projects.appearance ───────────────────────────────────────────────────
ALTER TABLE public.projects
    ADD COLUMN IF NOT EXISTS appearance jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'projects_appearance_is_object'
          AND conrelid = 'public.projects'::regclass
    ) THEN
        ALTER TABLE public.projects
            ADD CONSTRAINT projects_appearance_is_object
            CHECK (appearance IS NULL OR jsonb_typeof(appearance) = 'object');
    END IF;
END $$;

-- ── 2. Project-scoped hosted session discovery RPC ───────────────────────────
CREATE OR REPLACE FUNCTION public.agent_run_project_history_view(
    p_user uuid,
    p_project text,
    p_limit integer DEFAULT 50
)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT jsonb_build_object(
        'facts', public.authorization_project_facts(p_project, p_user),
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
                JOIN public.access_surfaces a
                  ON a.id = cs.agent_id
                 AND a.project_id = p_project
                 AND a.kind = 'agent'
                WHERE cs.mode = 'cloud_pi'
                  AND (
                      coalesce(a.config->>'visibility', 'org') <> 'private'
                      OR a.created_by = p_user
                  )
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
$$;

REVOKE ALL ON FUNCTION public.agent_run_project_history_view(uuid, text, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_run_project_history_view(uuid, text, integer)
    TO service_role;

-- ── 3. Cloud-synced Personal BYO Agent sessions ──────────────────────────────
CREATE TABLE IF NOT EXISTS public.personal_agent_sessions (
    project_id text NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    session_id text NOT NULL,
    cli text NOT NULL,
    runtime_id text NOT NULL DEFAULT '',
    title text NOT NULL DEFAULT '',
    model text,
    reasoning_effort text,
    provider_sessions jsonb NOT NULL DEFAULT '{}'::jsonb,
    runs jsonb NOT NULL DEFAULT '[]'::jsonb,
    terminal_state text,
    next_seq bigint NOT NULL DEFAULT 1,
    schema_version integer NOT NULL DEFAULT 1,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_at_ms bigint NOT NULL DEFAULT 0,
    deleted_at timestamptz,
    PRIMARY KEY (project_id, user_id, session_id),
    CONSTRAINT personal_agent_sessions_provider_sessions_object
        CHECK (jsonb_typeof(provider_sessions) = 'object'),
    CONSTRAINT personal_agent_sessions_runs_array
        CHECK (jsonb_typeof(runs) = 'array'),
    CONSTRAINT personal_agent_sessions_metadata_object
        CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_personal_agent_sessions_user_project_active
    ON public.personal_agent_sessions (project_id, user_id, updated_at_ms DESC)
    WHERE deleted_at IS NULL;

ALTER TABLE public.personal_agent_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.personal_agent_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.personal_agent_sessions TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
