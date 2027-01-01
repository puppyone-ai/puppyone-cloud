-- Standalone populated-upgrade fixture. Run only in a disposable PostgreSQL database.
CREATE TABLE public.cloud_workbenches (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL DEFAULT gen_random_uuid(), project_id text NOT NULL DEFAULT 'fixture',
 is_default boolean NOT NULL DEFAULT true, workbench_kind text NOT NULL DEFAULT 'project_host',
 host_workbench_id uuid, owner_deleted_at timestamptz, version bigint NOT NULL DEFAULT 0,
 operation_id uuid, host_device_id uuid, binding jsonb NOT NULL DEFAULT '{}', resource jsonb,
 state text NOT NULL DEFAULT 'retired'
);
INSERT INTO public.cloud_workbenches(state,binding) VALUES ('running','{"provider":"sprites_v2"}');
\ir ../migrations/20261231010000_expand_computer_deployments.sql
DO $$
DECLARE
 machine uuid;
 isolated uuid;
 b jsonb := '{"provider":"sprites_v2","api_version":"v2","deployment":"sprites_v2_single",
   "deployment_version":1,"topology":"single_host","workspace_link":"none"}';
BEGIN
 IF EXISTS (SELECT FROM public.cloud_workbenches WHERE sandbox_deployment IS NOT NULL) THEN
   RAISE EXCEPTION 'old row reinterpreted';
 END IF;
 BEGIN
  UPDATE public.cloud_workbenches SET sandbox_deployment='sprites_v2_single';
  RAISE EXCEPTION 'mutated existing row';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO public.cloud_workbenches DEFAULT VALUES RETURNING id INTO machine;
 UPDATE public.cloud_workbenches SET sandbox_deployment='sprites_v2_single' WHERE id=machine;
 UPDATE public.cloud_workbenches SET binding=b,state='running' WHERE id=machine;
 BEGIN
  INSERT INTO public.cloud_workbenches(host_workbench_id) VALUES (machine);
  RAISE EXCEPTION 'allocated extra VM';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE public.cloud_workbenches SET binding=b-'deployment' WHERE id=machine;
  RAISE EXCEPTION 'old writer erased pin';
 EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE public.cloud_workbenches SET binding='{}',state='retired' WHERE id=machine;
 IF (SELECT sandbox_deployment FROM public.cloud_workbenches WHERE id=machine)
     IS DISTINCT FROM 'sprites_v2_single' THEN RAISE EXCEPTION 'lost pin'; END IF;
 UPDATE public.cloud_workbenches SET binding=b,state='allocating' WHERE id=machine;
 BEGIN
   UPDATE public.cloud_workbenches SET user_id=gen_random_uuid() WHERE id=machine;
   RAISE EXCEPTION 'transferred private desktop';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO public.cloud_workbenches(sandbox_deployment) VALUES ('sprites_v2_isolated') RETURNING id INTO isolated;
 b := b || '{"deployment":"sprites_v2_isolated","topology":"host_and_agents","workspace_link":"provider_service"}';
 INSERT INTO public.cloud_workbenches(host_workbench_id,is_default,workbench_kind,binding)
   VALUES (isolated,false,'personal_agent',b);
 BEGIN
   INSERT INTO public.cloud_workbenches(project_id,host_workbench_id,is_default,workbench_kind,binding)
     VALUES ('another-project',isolated,false,'personal_agent',b);
   RAISE EXCEPTION 'child on foreign project';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
   INSERT INTO public.cloud_workbenches(host_workbench_id,is_default,workbench_kind,binding)
     VALUES (isolated,false,'personal_agent',b-'deployment_version');
   RAISE EXCEPTION 'missing child deployment version';
 EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
