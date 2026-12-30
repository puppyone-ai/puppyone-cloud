-- The existing connection RPC accepts project editors. On a combined machine
-- a terminal is private, even when the same editor may update workspace files.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE FUNCTION public.cloud_workbench_guard_private_execution() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    -- The connection RPC already holds the machine row lock. Its deployment
    -- and owner cannot change once pinned. Keep lease release and revoke open.
    IF NOT EXISTS (
        SELECT 1 FROM public.cloud_workbenches w
        WHERE w.id = NEW.workbench_id
          AND (w.sandbox_deployment IS DISTINCT FROM 'sprites_v2_single'
               OR (w.user_id = NEW.user_id AND w.project_id = NEW.project_id
                   AND w.generation = NEW.generation AND w.owner_deleted_at IS NULL
                   AND w.state = 'running'))
    ) THEN
        RAISE EXCEPTION 'workspace_connection_denied' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.cloud_workbench_guard_private_execution() FROM PUBLIC;

CREATE TRIGGER guard_private_execution BEFORE INSERT OR UPDATE OF
    workbench_id, user_id, project_id, generation ON public.cloud_workbench_connections
    FOR EACH ROW EXECUTE FUNCTION public.cloud_workbench_guard_private_execution();
CREATE TRIGGER guard_private_execution BEFORE INSERT OR UPDATE OF
    workbench_id, user_id, project_id, generation ON public.workspace_ssh_grants
    FOR EACH ROW EXECUTE FUNCTION public.cloud_workbench_guard_private_execution();
COMMIT;
