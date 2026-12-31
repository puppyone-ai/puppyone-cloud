-- The operating system chosen when a Cloud Computer is created. Absent means Linux.
BEGIN;
ALTER TABLE public.cloud_workbenches
    DROP CONSTRAINT cloud_workbenches_sandbox_settings_shape;
ALTER TABLE public.cloud_workbenches
    ADD CONSTRAINT cloud_workbenches_sandbox_settings_shape CHECK (
        jsonb_typeof(sandbox_settings) = 'object'
        AND sandbox_settings - ARRAY['desktop','screen_stream','platform'] = '{}'::jsonb
        AND coalesce(jsonb_typeof(sandbox_settings->'desktop'),'boolean') = 'boolean'
        AND coalesce(jsonb_typeof(sandbox_settings->'screen_stream'),'boolean') = 'boolean'
        AND coalesce(sandbox_settings->>'platform','linux') IN ('linux','windows')
    );
COMMIT;
