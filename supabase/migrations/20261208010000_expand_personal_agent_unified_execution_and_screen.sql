-- Additive: unify all interactive Agent Harnesses and per-user Cloud Computer
-- Screen inside each member's Personal Agent VM while keeping the Project Host
-- VM strictly a thin storage / Live Files / NFSv4.1 export / Git backup host.
--
-- 1. `cloud_workbench_attach_run`: allows per-sender `personal_agent` routing
--    within `visibility = 'project'` shared chats (Alice's turns attach to
--    Alice's Personal Agent VM, Bob's turns attach to Bob's Personal Agent VM,
--    both sharing `/workspace/repo` from the Project Host VM) without lifting
--    single-workbench isolation for private sessions or cross-project calls.
-- 2. `cloud_workbench_task_acquire`: propagates `last_activity_at` and
--    `unpublished_changes = true` from a mounted `personal_agent` (or Tier 2
--    `external_agent`) VM to its parent Project Host VM (`host_workbench_id`)
--    so the Host VM never idles out or misses automatic Git backup during
--    Cloud Pi / SharedTasks execution.
-- 3. `cloud_workbench_activity`: propagates `last_activity_at` (and
--    `unpublished_changes` on writes) to the parent Project Host VM so active
--    Screen viewers and BYO CLI keepalives keep the mounted NFS Host VM awake.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE OR REPLACE FUNCTION public.cloud_workbench_activity(
    p_workbench uuid,
    p_generation uuid,
    p_user uuid,
    p_project text,
    p_revision jsonb,
    p_write boolean DEFAULT false
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    w public.cloud_workbenches;
BEGIN
    PERFORM public.authorization_assert_revision(p_project, p_revision);
    SELECT * INTO w FROM public.cloud_workbenches WHERE id = p_workbench FOR UPDATE;
    IF NOT FOUND OR NOT public._cloud_workbench_user_admitted(w, p_user, p_project, coalesce(p_write, false))
        OR w.generation IS DISTINCT FROM p_generation THEN
        RAISE EXCEPTION 'workbench_unavailable' USING ERRCODE = '42501';
    END IF;
    IF w.state <> 'running' THEN
        RAISE EXCEPTION 'workbench_not_running' USING ERRCODE = '55000';
    END IF;
    UPDATE public.cloud_workbenches
    SET last_activity_at = clock_timestamp(),
        unpublished_changes = unpublished_changes OR coalesce(p_write, false)
    WHERE id = w.id
    RETURNING * INTO w;
    IF w.host_workbench_id IS NOT NULL THEN
        UPDATE public.cloud_workbenches
        SET last_activity_at = clock_timestamp(),
            unpublished_changes = unpublished_changes OR coalesce(p_write, false),
            updated_at = clock_timestamp()
        WHERE id = w.host_workbench_id
          AND owner_deleted_at IS NULL;
    END IF;
    RETURN to_jsonb(w);
END $$;

CREATE OR REPLACE FUNCTION public.cloud_workbench_attach_run() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    selected uuid := (NEW.policy->>'workbench_id')::uuid;
    session_workbench uuid;
    session_visibility text;
    w public.cloud_workbenches;
    prev_w public.cloud_workbenches;
BEGIN
    SELECT workbench_id, visibility
    INTO session_workbench, session_visibility
    FROM public.chat_sessions
    WHERE id = NEW.session_id
    FOR UPDATE;
    IF selected IS NULL THEN
        IF session_workbench IS NOT NULL OR NEW.workbench_id IS NOT NULL THEN
            RAISE EXCEPTION 'agent_workbench_required';
        END IF;
        RETURN NEW;
    END IF;
    IF session_workbench IS NULL AND EXISTS (SELECT 1 FROM public.agent_runs WHERE session_id = NEW.session_id) THEN
        RAISE EXCEPTION 'agent_workbench_session_mismatch';
    END IF;
    SELECT * INTO w FROM public.cloud_workbenches WHERE id = selected FOR UPDATE;
    IF NOT FOUND OR NOT public._cloud_workbench_user_admitted(w, NEW.user_id, NEW.project_id, true) THEN
        RAISE EXCEPTION 'workbench_unavailable' USING ERRCODE = '42501';
    END IF;
    IF session_workbench IS NOT NULL AND session_workbench <> selected THEN
        SELECT * INTO prev_w FROM public.cloud_workbenches WHERE id = session_workbench;
        IF NOT (
            session_visibility = 'project'
            AND w.workbench_kind = 'personal_agent'
            AND prev_w.id IS NOT NULL
            AND prev_w.project_id = w.project_id
            AND (
                prev_w.workbench_kind = 'personal_agent'
                OR (prev_w.is_default AND prev_w.agent_registration_id IS NULL)
            )
        ) THEN
            RAISE EXCEPTION 'agent_workbench_session_mismatch';
        END IF;
    END IF;
    IF session_workbench IS NULL THEN
        UPDATE public.chat_sessions SET workbench_id = selected WHERE id = NEW.session_id;
    END IF;
    NEW.workbench_id := selected;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.cloud_workbench_task_acquire(
    p_run uuid,
    p_execution uuid,
    p_fence bigint,
    p_generation uuid
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    r public.agent_runs;
    w public.cloud_workbenches;
    t public.cloud_workbench_tasks;
    status jsonb;
    resource_value jsonb;
    uid integer;
BEGIN
    IF p_run IS NULL OR p_execution IS NULL OR p_fence IS NULL OR p_generation IS NULL THEN
        RAISE EXCEPTION 'workbench_task_binding_mismatch';
    END IF;
    r := public.agent_run_assert(p_run, p_execution, p_fence);
    status := public.agent_run_guard(p_run, p_execution, p_fence);
    IF status->>'code' IS NOT NULL THEN
        RAISE EXCEPTION 'workbench_task_admission_denied';
    END IF;
    SELECT * INTO w FROM public.cloud_workbenches WHERE id = r.workbench_id FOR UPDATE;
    IF NOT FOUND OR w.generation IS DISTINCT FROM p_generation
        OR NOT public._cloud_workbench_user_admitted(w, r.user_id, r.project_id, true) THEN
        RAISE EXCEPTION 'workbench_task_binding_mismatch';
    END IF;
    IF w.state <> 'running' OR w.resource IS NULL OR coalesce(w.resource->>'allocation_pending', 'true') <> 'false' THEN
        RAISE EXCEPTION 'workbench_not_running';
    END IF;
    SELECT * INTO t FROM public.cloud_workbench_tasks WHERE execution_id = p_execution;
    IF FOUND THEN
        IF t.run_id <> p_run OR t.fence <> p_fence OR t.generation <> p_generation OR t.workbench_id <> w.id THEN
            RAISE EXCEPTION 'workbench_task_binding_mismatch';
        END IF;
        IF t.state <> 'active' THEN
            RAISE EXCEPTION 'workbench_task_already_released';
        END IF;
        RETURN to_jsonb(t);
    END IF;
    IF EXISTS (SELECT 1 FROM public.cloud_workbench_tasks WHERE run_id = p_run AND state = 'active') THEN
        RAISE EXCEPTION 'workbench_task_cleanup_required';
    END IF;
    uid := public.cloud_workbench_task_uid(w);
    resource_value := w.resource || jsonb_build_object(
        'task_execution_id', p_execution,
        'task_uid', uid,
        'task_run_id', p_run,
        'task_fence', p_fence
    );
    INSERT INTO public.cloud_workbench_tasks(execution_id, workbench_id, generation, run_id, fence, task_uid, resource)
    VALUES (p_execution, w.id, p_generation, p_run, p_fence, uid, resource_value)
    RETURNING * INTO t;
    UPDATE public.cloud_workbenches
    SET next_task_uid = uid + 1,
        last_activity_at = clock_timestamp(),
        unpublished_changes = true
    WHERE id = w.id;
    IF w.host_workbench_id IS NOT NULL THEN
        UPDATE public.cloud_workbenches
        SET last_activity_at = clock_timestamp(),
            unpublished_changes = true,
            updated_at = clock_timestamp()
        WHERE id = w.host_workbench_id
          AND owner_deleted_at IS NULL;
    END IF;
    UPDATE public.agent_run_executions
    SET resource = resource_value
    WHERE id = p_execution AND run_id = p_run AND fence = p_fence;
    RETURN to_jsonb(t);
END $$;

REVOKE ALL ON FUNCTION
    public.cloud_workbench_activity(uuid, uuid, uuid, text, jsonb, boolean),
    public.cloud_workbench_task_acquire(uuid, uuid, bigint, uuid)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
    public.cloud_workbench_activity(uuid, uuid, uuid, text, jsonb, boolean),
    public.cloud_workbench_task_acquire(uuid, uuid, bigint, uuid)
TO service_role;

COMMIT;
