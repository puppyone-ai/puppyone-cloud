-- Additive: per-user isolated Personal BYO Agent Workbenches on Tier 2 (fly_host_export).
-- See docs/architecture/19-cloud-workspace-and-agent-topology.md.
--
-- 1. Adds cloud_workbenches.workbench_kind ('project_host' | 'personal_agent' | 'external_agent')
--    and backfills existing external Agent workbenches cleanly.
-- 2. Enforces one active personal_agent workbench per (project_id, user_id), strictly
--    owned by user_id (_cloud_workbench_user_admitted rejects all other members, even admins).
-- 3. Relaxes cloud_workbenches_internet_internal_only so personal_agent VMs may open
--    controlled outbound public HTTPS (while fly-egress.mjs keeps fc00::/7 and root-only
--    NFS/SSH ports 2049/2222/2223 sealed).
-- 4. Adds cloud_workbench_personal_agent(p_user, p_project) to lazily resolve/create
--    the caller's Personal Agent VM bound to the Project Host VM (host_workbench_id).
-- 5. Adds cloud_workbench_personal_agent_get(p_user, p_project) for zero-allocation status reads,
--    plus offboarding lookup helpers for Project and Organization member removal.
-- 6. Extends cloud_workbench_connection_acquire_in_session so personal_agent VMs can
--    acquire fenced task connections identically to default and external Agent VMs.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.cloud_workbenches
    ADD COLUMN workbench_kind text NOT NULL DEFAULT 'project_host'
    CHECK (workbench_kind IN ('project_host', 'personal_agent', 'external_agent'));

UPDATE public.cloud_workbenches
SET workbench_kind = 'external_agent'
WHERE agent_registration_id IS NOT NULL
  AND workbench_kind <> 'external_agent';

CREATE OR REPLACE FUNCTION public._cloud_workbenches_sync_kind()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF NEW.agent_registration_id IS NOT NULL AND NEW.workbench_kind = 'project_host' THEN
        NEW.workbench_kind := 'external_agent';
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cloud_workbenches_sync_kind ON public.cloud_workbenches;
CREATE TRIGGER cloud_workbenches_sync_kind
    BEFORE INSERT OR UPDATE ON public.cloud_workbenches
    FOR EACH ROW
    EXECUTE FUNCTION public._cloud_workbenches_sync_kind();

ALTER TABLE public.cloud_workbenches
    ADD CONSTRAINT cloud_workbenches_kind_consistency CHECK (
        (workbench_kind = 'external_agent' AND agent_registration_id IS NOT NULL AND NOT is_default)
        OR (workbench_kind = 'personal_agent' AND agent_registration_id IS NULL AND NOT is_default)
        OR (workbench_kind = 'project_host' AND agent_registration_id IS NULL)
    );

CREATE UNIQUE INDEX cloud_workbenches_personal_agent_active
    ON public.cloud_workbenches(project_id, user_id)
    WHERE workbench_kind = 'personal_agent' AND owner_deleted_at IS NULL;

ALTER TABLE public.cloud_workbenches
    DROP CONSTRAINT IF EXISTS cloud_workbenches_internet_internal_only;

ALTER TABLE public.cloud_workbenches
    ADD CONSTRAINT cloud_workbenches_internet_internal_only
    CHECK (NOT internet_access OR is_default OR workbench_kind = 'personal_agent');

-- Zero-allocation status lookup for the caller's own Personal Agent VM in a Project.
CREATE OR REPLACE FUNCTION public.cloud_workbench_personal_agent_get(
    p_user uuid,
    p_project text
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    w public.cloud_workbenches;
BEGIN
    IF p_user IS NULL OR p_project IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.resolve_project_role(p_project, p_user) r
        WHERE r.effective_role IN ('admin', 'editor')
    ) THEN
        RAISE EXCEPTION 'workbench_unavailable' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO w
    FROM public.cloud_workbenches
    WHERE project_id = p_project
      AND user_id = p_user
      AND workbench_kind = 'personal_agent'
      AND owner_deleted_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN to_jsonb(w);
END $$;

-- Lazy-create or return the caller's own Personal BYO Agent VM bound to the Project Host VM.
-- Strictly enforces admin/editor role and binds w.user_id = p_user so no teammate can access it.
CREATE OR REPLACE FUNCTION public.cloud_workbench_personal_agent(
    p_user uuid,
    p_project text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    host_w public.cloud_workbenches;
    w public.cloud_workbenches;
BEGIN
    IF p_user IS NULL OR p_project IS NULL THEN
        RAISE EXCEPTION 'workbench_unavailable' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.projects WHERE id = p_project AND lifecycle_status = 'ready'
    ) OR NOT EXISTS (
        SELECT 1 FROM auth.users WHERE id = p_user
    ) OR NOT EXISTS (
        SELECT 1 FROM public.resolve_project_role(p_project, p_user) r
        WHERE r.effective_role IN ('admin', 'editor')
    ) THEN
        RAISE EXCEPTION 'workbench_unavailable' USING ERRCODE = '42501';
    END IF;

    host_w := public._cloud_workbench_shared_default(p_user, p_project);

    INSERT INTO public.cloud_workbenches(
        user_id,
        project_id,
        name,
        target_ref,
        is_default,
        workbench_kind,
        host_workbench_id,
        collaboration_mode,
        internet_access
    )
    VALUES (
        p_user,
        p_project,
        'Personal Agent',
        'refs/heads/workspace',
        false,
        'personal_agent',
        host_w.id,
        'fly_host_export',
        true
    )
    ON CONFLICT (project_id, user_id)
        WHERE workbench_kind = 'personal_agent' AND owner_deleted_at IS NULL
        DO NOTHING;

    SELECT * INTO w
    FROM public.cloud_workbenches
    WHERE project_id = p_project
      AND user_id = p_user
      AND workbench_kind = 'personal_agent'
      AND owner_deleted_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'workbench_unavailable' USING ERRCODE = '55000';
    END IF;

    IF w.host_workbench_id IS DISTINCT FROM host_w.id
        OR w.collaboration_mode IS DISTINCT FROM 'fly_host_export'
        OR NOT w.internet_access THEN
        UPDATE public.cloud_workbenches
        SET host_workbench_id = host_w.id,
            collaboration_mode = 'fly_host_export',
            internet_access = true,
            updated_at = clock_timestamp()
        WHERE id = w.id
        RETURNING * INTO w;
    END IF;

    RETURN to_jsonb(w);
END $$;

-- Offboarding lookup: list active Personal Agent VMs for one removed Project member.
CREATE OR REPLACE FUNCTION public.cloud_workbench_personal_agents_for_member(
    p_project text,
    p_user uuid
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT coalesce(jsonb_agg(to_jsonb(w)), '[]'::jsonb)
    FROM public.cloud_workbenches w
    WHERE w.project_id = p_project
      AND w.user_id = p_user
      AND w.workbench_kind = 'personal_agent'
      AND w.owner_deleted_at IS NULL
$$;

-- Offboarding lookup: list active Personal Agent VMs across an Organization for one removed member.
CREATE OR REPLACE FUNCTION public.cloud_workbench_personal_agents_for_org_member(
    p_org text,
    p_user uuid
)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT coalesce(jsonb_agg(to_jsonb(w)), '[]'::jsonb)
    FROM public.cloud_workbenches w
    JOIN public.projects p ON p.id = w.project_id
    WHERE p.org_id = p_org
      AND w.user_id = p_user
      AND w.workbench_kind = 'personal_agent'
      AND w.owner_deleted_at IS NULL
$$;

-- Extend connection acquisition guard to admit personal_agent workbenches
-- (strictly owner-only via _cloud_workbench_user_admitted).
CREATE OR REPLACE FUNCTION public.cloud_workbench_connection_acquire_in_session(
    p_id uuid,
    p_session uuid,
    p_workbench uuid,
    p_generation uuid,
    p_user uuid,
    p_project text,
    p_revision jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    w public.cloud_workbenches;
    c public.cloud_workbench_connections;
    uid integer;
BEGIN
    PERFORM public.authorization_assert_revision(p_project, p_revision);
    PERFORM pg_advisory_xact_lock(hashtextextended('cloud_workbench_connection_user:' || p_user::text, 0));
    SELECT * INTO w FROM public.cloud_workbenches WHERE id = p_workbench FOR UPDATE;
    IF NOT FOUND OR w.generation IS DISTINCT FROM p_generation
        OR NOT public._cloud_workbench_user_admitted(w, p_user, p_project, true)
        OR NOT (w.is_default OR w.agent_registration_id IS NOT NULL OR w.workbench_kind = 'personal_agent')
        OR w.state <> 'running' OR w.resource IS NULL OR coalesce(w.resource->>'allocation_pending', 'true') <> 'false' THEN
        RAISE EXCEPTION 'workspace_connection_denied' USING ERRCODE = '42501';
    END IF;
    IF p_id IS NULL OR EXISTS (SELECT 1 FROM public.cloud_workbench_connections WHERE id = p_id) THEN
        RAISE EXCEPTION 'workspace_connection_already_used' USING ERRCODE = '42501';
    END IF;
    IF (SELECT count(*) FROM public.cloud_workbench_connections WHERE workbench_id = w.id AND state <> 'released') >= 10 THEN
        RAISE EXCEPTION 'workspace_connection_limit' USING ERRCODE = '53400', DETAIL = 'workspace';
    END IF;
    IF w.agent_registration_id IS NULL AND (SELECT count(*) FROM public.cloud_workbench_connections x
        JOIN public.cloud_workbenches o ON o.id = x.workbench_id
        WHERE x.user_id = p_user AND x.state <> 'released' AND o.agent_registration_id IS NULL) >= 20 THEN
        RAISE EXCEPTION 'workspace_connection_limit' USING ERRCODE = '53400', DETAIL = 'owner';
    END IF;
    uid := public.cloud_workbench_task_uid(w);
    INSERT INTO public.cloud_workbench_connections(
        id, workbench_id, generation, user_id, project_id, task_uid, resource, binding, compute_epoch, access_session_id
    )
    VALUES (
        p_id, w.id, w.generation, p_user, p_project, uid,
        w.resource || jsonb_build_object('task_execution_id', p_id, 'task_uid', uid),
        w.binding, w.compute_epoch, p_session
    )
    RETURNING * INTO c;
    UPDATE public.cloud_workbenches
    SET next_task_uid = uid + 1, last_activity_at = clock_timestamp(), unpublished_changes = true
    WHERE id = w.id;
    IF w.host_workbench_id IS NOT NULL THEN
        UPDATE public.cloud_workbenches
        SET last_activity_at = clock_timestamp(), unpublished_changes = true, updated_at = clock_timestamp()
        WHERE id = w.host_workbench_id AND owner_deleted_at IS NULL;
    END IF;
    RETURN to_jsonb(c);
END $$;

REVOKE ALL ON FUNCTION
    public.cloud_workbench_personal_agent_get(uuid, text),
    public.cloud_workbench_personal_agent(uuid, text),
    public.cloud_workbench_personal_agents_for_member(text, uuid),
    public.cloud_workbench_personal_agents_for_org_member(text, uuid),
    public.cloud_workbench_connection_acquire_in_session(uuid, uuid, uuid, uuid, uuid, text, jsonb)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
    public.cloud_workbench_personal_agent_get(uuid, text),
    public.cloud_workbench_personal_agent(uuid, text),
    public.cloud_workbench_personal_agents_for_member(text, uuid),
    public.cloud_workbench_personal_agents_for_org_member(text, uuid),
    public.cloud_workbench_connection_acquire_in_session(uuid, uuid, uuid, uuid, uuid, text, jsonb)
TO service_role;

COMMIT;
