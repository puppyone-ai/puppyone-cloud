-- Inventory only. Run with a trusted, complete administrative read view.
-- No project, user, key, device, host address or binding payload leaves SQL.
-- A zero count is never evidence of provider-side cleanup or client cutover.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';
SET LOCAL row_security = off;
WITH inventory AS (
    SELECT w.*, parent.sandbox_deployment parent_plan, parent.project_id parent_project,
           coalesce(w.sandbox_deployment, parent.sandbox_deployment) plan,
           EXISTS (SELECT FROM public.cloud_workbenches child
                   WHERE child.host_workbench_id = w.id) has_children
    FROM public.cloud_workbenches w
    LEFT JOIN public.cloud_workbenches parent ON parent.id = w.host_workbench_id
)
SELECT jsonb_build_object(
    'total', count(*),
    'new_unbound_defaults', count(*) FILTER (
        WHERE plan IS NULL AND is_default AND workbench_kind = 'project_host'
          AND host_workbench_id IS NULL AND agent_registration_id IS NULL
          AND state = 'retired' AND version = 0 AND owner_deleted_at IS NULL
          AND host_device_id IS NULL AND operation_id IS NULL AND NOT has_children
          AND binding = '{}'::jsonb AND resource IS NULL),
    'single_hosts', count(*) FILTER (WHERE sandbox_deployment = 'sprites_v2_single'),
    'isolated_hosts', count(*) FILTER (WHERE sandbox_deployment = 'sprites_v2_isolated'),
    'unversioned_rows_to_review', count(*) FILTER (
        WHERE plan IS NULL AND (binding <> '{}'::jsonb OR resource IS NOT NULL
              OR host_device_id IS NOT NULL OR version <> 0 OR has_children)),
    'unexpected_children', count(*) FILTER (
        WHERE host_workbench_id IS NOT NULL AND
            (parent_plan = 'sprites_v2_single' OR parent_project IS DISTINCT FROM project_id)),
    'inconsistent_bindings', count(*) FILTER (
        WHERE binding <> '{}'::jsonb AND (
            binding->>'deployment' IS DISTINCT FROM plan OR
            (plan IS NOT NULL AND (
                binding->'deployment_version' IS DISTINCT FROM '1'::jsonb OR
                binding->>'provider' IS DISTINCT FROM 'sprites_v2' OR
                binding->>'topology' IS DISTINCT FROM
                    CASE WHEN plan='sprites_v2_single' THEN 'single_host' ELSE 'host_and_agents' END
            )))),
    'unregistered_single_hosts', count(*) FILTER (
        WHERE plan = 'sprites_v2_single' AND state = 'running' AND host_device_id IS NULL),
    'expired_operations', count(*) FILTER (
        WHERE operation_id IS NOT NULL AND
              (operation_until IS NULL OR operation_until <= now())),
    'pending_cleanup', count(*) FILTER (WHERE state = 'cleanup_pending'),
    'active_connections', (SELECT count(*) FROM public.cloud_workbench_connections WHERE state <> 'released'),
    'live_ssh_grants', (SELECT count(*) FROM public.workspace_ssh_grants
        WHERE revoked_at IS NULL AND used_at IS NULL AND expires_at > now())
) FROM inventory;
COMMIT;
