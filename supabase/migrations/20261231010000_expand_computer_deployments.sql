-- A logical computer retains its placement after retire clears its instance binding.
-- NULL preserves the legacy path. Opt in only freshly created default workbenches.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

ALTER TABLE public.cloud_workbenches ADD COLUMN sandbox_deployment text;
ALTER TABLE public.cloud_workbenches ADD CONSTRAINT cloud_workbenches_deployment_check
 CHECK (sandbox_deployment IS NULL OR sandbox_deployment IN ('sprites_v2_single','sprites_v2_isolated'))
 NOT VALID;

CREATE FUNCTION public.cloud_workbench_guard_deployment() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
 plan text := NEW.sandbox_deployment;
 parent_plan text;
BEGIN
 IF TG_OP = 'UPDATE' AND OLD.sandbox_deployment IS DISTINCT FROM plan THEN
   IF OLD.sandbox_deployment IS NOT NULL OR OLD.state <> 'retired' OR OLD.binding <> '{}'::jsonb
      OR OLD.resource IS NOT NULL OR OLD.version <> 0 OR OLD.owner_deleted_at IS NOT NULL
      OR OLD.host_device_id IS NOT NULL OR OLD.operation_id IS NOT NULL THEN
     RAISE EXCEPTION 'workbench_deployment_locked' USING ERRCODE='23514';
   END IF;
 END IF;
 IF TG_OP = 'UPDATE' AND OLD.sandbox_deployment IS NOT NULL AND
    (OLD.project_id IS DISTINCT FROM NEW.project_id OR OLD.user_id IS DISTINCT FROM NEW.user_id) THEN
   RAISE EXCEPTION 'workbench_deployment_owner_locked' USING ERRCODE='23514';
 END IF;
 IF NEW.host_workbench_id IS NOT NULL THEN
   SELECT sandbox_deployment INTO parent_plan FROM public.cloud_workbenches
    WHERE id=NEW.host_workbench_id AND project_id=NEW.project_id AND is_default
      AND workbench_kind='project_host' FOR SHARE;
   IF NOT FOUND THEN
     RAISE EXCEPTION 'workbench_deployment_invalid_parent' USING ERRCODE='23514';
   END IF;
   IF parent_plan='sprites_v2_single' OR
      (parent_plan IS NOT NULL AND NEW.binding <> '{}'::jsonb
       AND NEW.binding->>'deployment' IS DISTINCT FROM parent_plan) THEN
     RAISE EXCEPTION 'workbench_deployment_incompatible_child' USING ERRCODE='23514';
   END IF;
 END IF;
 IF plan IS NOT NULL THEN
   IF NOT NEW.is_default OR NEW.workbench_kind <> 'project_host' OR NEW.host_workbench_id IS NOT NULL
      OR (plan='sprites_v2_single' AND EXISTS (
          SELECT 1 FROM public.cloud_workbenches WHERE host_workbench_id=NEW.id
            AND owner_deleted_at IS NULL)) THEN
      RAISE EXCEPTION 'workbench_deployment_invalid_host' USING ERRCODE='23514';
   END IF;
 ELSIF parent_plan IS NOT NULL THEN
   plan := parent_plan;
 ELSE
   IF NEW.binding ?| ARRAY['deployment','deployment_version'] THEN
     RAISE EXCEPTION 'workbench_deployment_missing' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END IF;
 IF NEW.binding <> '{}'::jsonb AND (
    NEW.binding->>'deployment' IS DISTINCT FROM plan
    OR NEW.binding->'deployment_version' IS DISTINCT FROM '1'::jsonb
    OR NEW.binding->>'provider' IS DISTINCT FROM 'sprites_v2'
    OR NEW.binding->>'api_version' IS DISTINCT FROM 'v2'
    OR NEW.binding->>'topology' IS DISTINCT FROM
       CASE WHEN plan='sprites_v2_single' THEN 'single_host' ELSE 'host_and_agents' END
    OR NEW.binding->>'workspace_link' IS DISTINCT FROM
       CASE WHEN plan='sprites_v2_single' THEN 'none' ELSE 'provider_service' END
 ) THEN
    RAISE EXCEPTION 'workbench_deployment_binding_mismatch' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.cloud_workbench_guard_deployment() FROM PUBLIC;
CREATE TRIGGER guard_computer_deployment BEFORE INSERT OR UPDATE OF
 sandbox_deployment, binding, host_workbench_id, project_id, user_id, workbench_kind, is_default
 ON public.cloud_workbenches FOR EACH ROW EXECUTE FUNCTION public.cloud_workbench_guard_deployment();
COMMIT;
