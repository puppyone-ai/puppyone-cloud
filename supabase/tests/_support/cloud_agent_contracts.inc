-- Read-only hosted check: verify the Agent control plane before starting workers.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
DO $$
DECLARE relation text; signature text; role_name text; object record;
BEGIN
    FOREACH relation IN ARRAY ARRAY['agent_runs','agent_run_executions','agent_run_events','agent_run_tools','agent_session_workspaces'] LOOP
        IF to_regclass('public.' || relation) IS NULL THEN
            RAISE EXCEPTION 'CLOUD_AGENT_SCHEMA_MISSING: %', relation;
        END IF;
        IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.' || relation)) THEN
            RAISE EXCEPTION 'CLOUD_AGENT_RLS_MISSING: %', relation;
        END IF;
        FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
            IF has_table_privilege(role_name,'public.' || relation,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
                RAISE EXCEPTION 'CLOUD_AGENT_CLIENT_ACCESS: % %', role_name, relation;
            END IF;
        END LOOP;
        IF NOT has_table_privilege('service_role','public.' || relation,'SELECT,INSERT,UPDATE,DELETE') THEN
            RAISE EXCEPTION 'CLOUD_AGENT_BACKEND_ACCESS_MISSING: %', relation;
        END IF;
    END LOOP;
    FOREACH relation IN ARRAY ARRAY['cloud_workbenches','cloud_workbench_tasks','cloud_workbench_connections'] LOOP
        IF to_regclass('public.' || relation) IS NULL THEN
            RAISE EXCEPTION 'CLOUD_AGENT_SCHEMA_MISSING: %', relation;
        END IF;
        IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.' || relation)) THEN
            RAISE EXCEPTION 'CLOUD_AGENT_RLS_MISSING: %', relation;
        END IF;
        FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
            IF has_table_privilege(role_name,'public.' || relation,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR (role_name<>'service_role' AND has_table_privilege(role_name,'public.' || relation,'SELECT')) THEN
                RAISE EXCEPTION 'CLOUD_AGENT_CLIENT_ACCESS: % %', role_name, relation;
            END IF;
        END LOOP;
        IF NOT has_table_privilege('service_role','public.' || relation,'SELECT') THEN
            RAISE EXCEPTION 'CLOUD_AGENT_BACKEND_ACCESS_MISSING: %', relation;
        END IF;
    END LOOP;
    FOREACH signature IN ARRAY ARRAY[
        'public.cloud_workbench_connection_acquire(uuid,uuid,uuid,uuid,text,jsonb)',
        'public.cloud_workbench_connection_update(uuid,uuid,text)',
        'public.workspace_ssh_grant_consume(uuid)',
        'public.cloud_workbench_context(uuid,text)',
        'public.cloud_workbench_finish_open(uuid,uuid,bigint,uuid,bigint,jsonb,jsonb)',
        'public.cloud_workbench_begin_open(uuid,uuid,uuid,text,jsonb,timestamptz)',
        'public.cloud_workbench_default(uuid,text,jsonb)',
        'public.cloud_workbench_automation(uuid,text,uuid,jsonb)',
        'public.cloud_workbench_activity(uuid,uuid,uuid,text,jsonb,boolean)',
        'public.cloud_workbench_maintenance(integer)',
        'public.cloud_workbench_acquire(uuid,uuid,text,jsonb)',
        'public.cloud_workbench_transition(uuid,uuid,bigint,uuid,text,jsonb)',
        'public.cloud_workbench_update_binding(uuid,uuid,bigint,jsonb,jsonb,uuid)',
        'public.cloud_workbench_reconcile_claim(uuid,uuid,bigint)',
        'public.cloud_workbench_suspend(uuid,uuid,bigint)',
        'public.cloud_workbench_reclaim_claim(uuid,uuid,bigint)',
        'public.cloud_workbench_disk_lost(uuid,uuid,bigint,uuid)',
        'public.cloud_workbench_save_outcome(uuid,uuid,text,text,text)',
        'public.cloud_workbench_backup_claim(uuid,uuid,integer,integer)',
        'public.cloud_workbench_record_sync(uuid,uuid,text)',
        'public.cloud_workbench_idle_claim(uuid,uuid,bigint,text)',
        'public.cloud_workbench_task_acquire(uuid,uuid,bigint,uuid)',
        'public.cloud_workbench_task_released(uuid,uuid,bigint,uuid,uuid)',
        'public.agent_run_claim_workbench_execution(text)',
        'public.agent_run_submit(uuid,text,text,text,uuid,text,text,jsonb,integer)',
        'public.agent_run_claim(text,integer)',
        'public.agent_run_dispatch(jsonb,boolean)',
        'public.agent_run_release(uuid,uuid,bigint,text)',
        'public.cloud_workbench_request_open_in_pool(uuid,uuid,text,jsonb,jsonb,text)',
        'public.cloud_workbench_set_sandbox_settings(uuid,uuid,text,jsonb,jsonb)',
        'public.cloud_workbench_pending_in_pool(text,text,integer)',
        'public.cloud_workbench_maintenance_in_pool(text,text,integer)',
        'public.agent_run_workspace_due_in_pool(text,integer)',
        'public.agent_run_builtin(text,text,uuid,jsonb)',
        'public.agent_run_publication_fence(uuid,uuid,bigint,text)',
        'public.agent_run_start_execution(uuid,uuid,bigint,jsonb,text,jsonb)',
        'public.agent_run_begin_model(uuid,uuid,bigint,uuid,jsonb,integer)',
        'public.agent_run_begin_tool(uuid,uuid,bigint,text,text,jsonb,jsonb,boolean)',
        'public.agent_run_complete_tool(uuid,uuid,bigint,text,text,jsonb,jsonb,jsonb)',
        'public.agent_run_settle_model(uuid,uuid,bigint,jsonb)',
        'public.agent_run_finish(uuid,uuid,bigint,text,text,jsonb,jsonb,boolean)',
        'public.agent_run_workspace_acquire(uuid,uuid,bigint,jsonb)',
        'public.agent_run_workspace_transition(uuid,uuid,bigint,uuid,bigint,text,jsonb)',
        'public.agent_run_workspace_due(integer)',
        'public.agent_run_workspace_retired(text,uuid,uuid)',
        'public.agent_run_workspace_recovered(uuid,uuid,bigint)',
        'public.get_version_publication_context(text,text,uuid)',
        'public.seal_version_capacity_batch(text,text,uuid,jsonb,text,jsonb)',
        'public.get_version_object_proofs(text,text,uuid,jsonb,text)',
        'public.register_version_object_proofs(text,text,uuid,jsonb)',
        'public.invalidate_version_object_proofs(text,jsonb)',
        'public._version_assert_current_repository_actor(text,text,text,boolean)',
        'public._version_assert_write_lease(text,uuid,text)'
    ] LOOP
        IF to_regprocedure(signature) IS NULL THEN
            RAISE EXCEPTION 'CLOUD_AGENT_FUNCTION_MISSING: %', signature;
        END IF;
        IF has_function_privilege('anon',signature,'EXECUTE')
            OR has_function_privilege('authenticated',signature,'EXECUTE')
            OR (left(signature,8)<>'public._'
                AND NOT has_function_privilege('service_role',signature,'EXECUTE')) THEN
            RAISE EXCEPTION 'CLOUD_AGENT_RPC_ACCESS_INVALID: %', signature;
        END IF;
    END LOOP;
    FOR object IN SELECT oid, proname FROM pg_proc
        WHERE pronamespace='public'::regnamespace AND proname LIKE 'agent_run_%' LOOP
        IF has_function_privilege('anon',object.oid,'EXECUTE')
            OR has_function_privilege('authenticated',object.oid,'EXECUTE')
            OR NOT has_function_privilege('service_role',object.oid,'EXECUTE') THEN
            RAISE EXCEPTION 'CLOUD_AGENT_RPC_ACCESS_INVALID: %', object.proname;
        END IF;
    END LOOP;
    IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled<>'D'
        AND (tgrelid,tgname) IN (
            ('public.cloud_workbenches'::regclass,'cloud_workbench_connection_resource_guard'),
            ('public.cloud_workbench_connections'::regclass,'cloud_workbench_connection_delete_guard'),
            ('public.cloud_workbenches'::regclass,'cloud_workbench_occupancy_guard'),
            ('public.cloud_workbenches'::regclass,'cloud_workbench_delete_guard'),
            ('public.agent_runs'::regclass,'cloud_workbench_run_binding'),
            ('public.agent_runs'::regclass,'cloud_workbench_target_ref_guard'),
            ('public.cloud_workbench_tasks'::regclass,'cloud_workbench_task_delete_guard'),
            ('public.agent_runs'::regclass,'cloud_workbench_run_delete_guard'),
            ('public.agent_runs'::regclass,'agent_run_delete_guard'),
            ('public.version_ref_transactions'::regclass,'agent_run_native_receipt'),
            ('public.agent_session_workspaces'::regclass,'agent_workspace_delete_guard'),
            ('public.chat_sessions'::regclass,'agent_workspace_session_deleted'),
            ('public.projects'::regclass,'agent_workspace_project_deleted'),
            ('public.projects'::regclass,'agent_workspace_project_deleting'),
            ('public.version_ref_transactions'::regclass,'version_publish_object_proofs'),
            ('public.version_ref_transactions'::regclass,'version_transaction_incremental_fence'),
            ('public.version_publication_receipts'::regclass,'version_receipt_incremental_fence')
        )) <> 17 THEN
        RAISE EXCEPTION 'CLOUD_AGENT_PUBLICATION_GUARD_MISSING';
    END IF;
    IF to_regclass('public.workspace_ssh_grants') IS NULL
      OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.workspace_ssh_grants'::regclass)
      OR has_table_privilege('anon','public.workspace_ssh_grants','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('authenticated','public.workspace_ssh_grants','SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'WORKSPACE_SSH_GRANTS_ACCESS_INVALID';
    END IF;
    -- Proof facts are written only by the checked commands, including for the
    -- backend role. Missing confinement must fail before new workers activate.
    FOREACH relation IN ARRAY ARRAY['version_object_proofs','version_object_proof_edges'] LOOP
        IF to_regclass('public.' || relation) IS NULL THEN
            RAISE EXCEPTION 'CLOUD_AGENT_SCHEMA_MISSING: %', relation;
        END IF;
        IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.' || relation)) THEN
            RAISE EXCEPTION 'CLOUD_AGENT_RLS_MISSING: %', relation;
        END IF;
        FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
            IF has_table_privilege(role_name,'public.' || relation,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
                RAISE EXCEPTION 'CLOUD_AGENT_PROOF_DIRECT_ACCESS: % %', role_name, relation;
            END IF;
        END LOOP;
    END LOOP;
END $$;
ROLLBACK;
