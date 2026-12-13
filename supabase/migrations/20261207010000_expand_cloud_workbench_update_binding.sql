-- Additive: fenced SECURITY DEFINER RPC for persisting in-place compute/profile upgrades.
--
-- `public.cloud_workbenches` intentionally revokes direct table UPDATE from `service_role`
-- (20261013040000_expand_cloud_workbench_ownership.sql) so every mutation goes through a
-- checked SQL command. `WorkbenchRepository.update_binding_and_resource` previously issued
-- a direct PostgREST `PATCH cloud_workbenches`, which failed with SQLSTATE 42501
-- (`permission denied for table cloud_workbenches`) on real Supabase deployments after
-- `replace_compute` had already replaced the Fly machine, leaving DB and Fly split-brained.
--
-- This migration adds `public.cloud_workbench_update_binding` which validates identity,
-- optimistic `version`, active `operation_id` fence (when `resuming`), provider stability,
-- and persistent `volume_id` preservation before updating `binding` and `resource` atomically.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE OR REPLACE FUNCTION public.cloud_workbench_update_binding(
    p_workbench uuid,
    p_generation uuid,
    p_version bigint,
    p_binding jsonb,
    p_resource jsonb,
    p_operation uuid DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    w public.cloud_workbenches;
BEGIN
    SELECT * INTO w FROM public.cloud_workbenches WHERE id = p_workbench FOR UPDATE;
    IF NOT FOUND OR w.owner_deleted_at IS NOT NULL OR w.generation IS DISTINCT FROM p_generation THEN
        RAISE EXCEPTION 'workbench_transition_invalid';
    END IF;
    IF w.state NOT IN ('running', 'paused', 'resuming') THEN
        RAISE EXCEPTION 'workbench_transition_invalid';
    END IF;
    IF w.version IS DISTINCT FROM p_version THEN
        RAISE EXCEPTION 'workbench_version_conflict';
    END IF;
    IF w.state = 'resuming' AND (
        p_operation IS NULL
        OR w.operation_id IS DISTINCT FROM p_operation
        OR w.operation_until IS NULL
        OR w.operation_until <= clock_timestamp()
    ) THEN
        RAISE EXCEPTION 'workbench_fenced' USING ERRCODE = '55000';
    END IF;
    IF p_binding IS NULL
        OR jsonb_typeof(p_binding) IS DISTINCT FROM 'object'
        OR length(coalesce(p_binding->>'provider', '')) = 0
        OR p_binding->>'provider' IS DISTINCT FROM w.binding->>'provider' THEN
        RAISE EXCEPTION 'workbench_binding_mismatch';
    END IF;
    IF p_resource IS NULL
        OR jsonb_typeof(p_resource) IS DISTINCT FROM 'object'
        OR p_resource->>'workbench_id' IS DISTINCT FROM w.id::text
        OR p_resource->>'workbench_generation' IS DISTINCT FROM w.generation::text
        OR p_resource->>'provider' IS DISTINCT FROM p_binding->>'provider'
        OR length(coalesce(p_resource->>'resource_id', '')) = 0 THEN
        RAISE EXCEPTION 'workbench_resource_mismatch';
    END IF;
    -- An in-place compute replacement must keep the exact same persistent disk.
    IF w.resource IS NOT NULL
        AND length(coalesce(w.resource->>'volume_id', '')) > 0
        AND p_resource->>'volume_id' IS DISTINCT FROM w.resource->>'volume_id' THEN
        RAISE EXCEPTION 'workbench_resource_mismatch';
    END IF;

    -- Keep `compute_epoch` unchanged: compute_epoch is owned by `cloud_workbench_acquire`
    -- and keys the active billing meter session (`meter_id`). Stale host connections are
    -- already fenced by `w.binding IS DISTINCT FROM c.binding` and bumped `version`.
    UPDATE public.cloud_workbenches
    SET binding = p_binding,
        resource = p_resource,
        version = w.version + 1,
        updated_at = clock_timestamp()
    WHERE id = w.id
    RETURNING * INTO w;

    RETURN to_jsonb(w);
END $$;

REVOKE ALL ON FUNCTION public.cloud_workbench_update_binding(uuid, uuid, bigint, jsonb, jsonb, uuid)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.cloud_workbench_update_binding(uuid, uuid, bigint, jsonb, jsonb, uuid)
TO service_role;

COMMIT;
