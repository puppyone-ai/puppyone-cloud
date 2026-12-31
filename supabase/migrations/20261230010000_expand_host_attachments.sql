-- An attachment is addressed under an existing registration. No credentials,
-- local source selectors, transport state or authority are stored here.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_attachments (
 host_device_id uuid NOT NULL REFERENCES public.host_devices(id) ON DELETE CASCADE,
 id uuid NOT NULL CHECK (id <> '00000000-0000-0000-0000-000000000000'),
 kind text NOT NULL CHECK (kind IN ('phone','tablet')),
 adapter text NOT NULL CHECK (adapter IN ('apple_mirroring','adb')),
 display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 80
   AND length(display_name)<=80 AND display_name !~ '[[:cntrl:]]'),
 created_at timestamptz NOT NULL DEFAULT now(),
 removed_at timestamptz,
 PRIMARY KEY(host_device_id,id)
);
-- The system chooses the current iPhone. Other adapters have independent sources.
CREATE UNIQUE INDEX host_attachments_apple_slot ON public.host_attachments(host_device_id)
 WHERE adapter='apple_mirroring' AND removed_at IS NULL;
ALTER TABLE public.host_attachments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.host_attachments FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.host_attachment_apply(p_owner uuid,p_device uuid,p_key bytea,
 p_id uuid,p_kind text,p_adapter text,p_name text,p_action text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE os text;
 existing public.host_attachments;
BEGIN
 SELECT platform INTO os FROM public.host_devices WHERE id=p_device AND owner_user_id=p_owner
   AND state='active' AND public_key=p_key FOR UPDATE;
 IF NOT FOUND OR EXISTS (SELECT 1 FROM public.cloud_workbenches WHERE host_device_id=p_device) THEN
   RAISE EXCEPTION 'host_access_denied' USING ERRCODE='42501';
 END IF;
 IF p_action IS NULL OR p_action NOT IN ('add','remove') OR
    (p_action='add' AND p_adapter='apple_mirroring' AND (os<>'darwin' OR p_kind<>'phone')) THEN
   RAISE EXCEPTION 'invalid_attachment' USING ERRCODE='22023';
 END IF;
 SELECT * INTO existing FROM public.host_attachments WHERE host_device_id=p_device AND id=p_id;
 IF FOUND THEN
   IF (existing.adapter,existing.kind,existing.display_name) IS DISTINCT FROM (p_adapter,p_kind,p_name) THEN
     RAISE EXCEPTION 'attachment_conflict' USING ERRCODE='23505';
   END IF;
   IF p_action='remove' AND existing.removed_at IS NULL THEN
     UPDATE public.host_attachments SET removed_at=now() WHERE host_device_id=p_device AND id=p_id;
   END IF;
 ELSE
   -- A remove may reach us before a delayed add. Retire this ID either way.
   INSERT INTO public.host_attachments(host_device_id,id,kind,adapter,display_name,removed_at)
     VALUES(p_device,p_id,p_kind,p_adapter,p_name,CASE WHEN p_action='remove' THEN now() END);
 END IF;
 RETURN jsonb_build_object('id',p_id,'removed',p_action='remove' OR existing.removed_at IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION public.host_attachment_apply(uuid,uuid,bytea,uuid,text,text,text,text)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_attachment_apply(uuid,uuid,bytea,uuid,text,text,text,text)
 TO service_role;

CREATE OR REPLACE FUNCTION public.host_device_catalog(p_owner uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',d.id,'name',d.display_name,
   -- id remains the registration address for legacy clients. The VM has
   -- its own project route even when the backing Host is reprovisioned.
   'registration_id',d.id,
   'device_id',coalesce((SELECT 'vm:'||w.project_id FROM public.cloud_workbenches w
       WHERE w.host_device_id=d.id AND w.user_id=p_owner LIMIT 1),
       d.stable_device_id::text,d.id::text),
   'platform',d.platform,'state',CASE WHEN d.inbound_paused AND d.state='active'
      AND NOT coalesce(c.lease_until>statement_timestamp(),false) THEN 'paused' ELSE d.state END,
   'inbound_paused',d.inbound_paused,'revision',d.revision,
   'online',coalesce(c.lease_until>statement_timestamp(),false),
   'routes',CASE WHEN c.lease_until>statement_timestamp() THEN jsonb_build_array(
      jsonb_build_object('kind','relay','instance_id',c.boot_id,'epoch',c.epoch))
      ELSE '[]'::jsonb END,
   'last_seen_at',greatest(d.last_seen_at,c.renewed_at),
   -- What the online host speaks and runs, so its owner can be told to update it.
   'protocol',CASE WHEN c.lease_until>statement_timestamp() THEN c.protocol END,
   'app_version',CASE WHEN c.lease_until>statement_timestamp() THEN c.app_version END,
   'attachments',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.id,'name',a.display_name,
     'kind',a.kind,'adapter',a.adapter) ORDER BY a.created_at,a.id)
     FROM public.host_attachments a WHERE a.host_device_id=d.id AND a.removed_at IS NULL),'[]'::jsonb),
   'folders',coalesce((SELECT jsonb_agg(jsonb_build_object('id',f.id,'name',f.display_name,
     'is_home',f.personal_home,'capabilities',f.capabilities,'state',f.state,'revision',f.revision) ORDER BY f.created_at,f.id)
     FROM public.host_folders f WHERE f.device_id=d.id AND f.state<>'removed'),'[]'::jsonb))
   ORDER BY d.created_at,d.id),'[]'::jsonb)
 FROM public.host_devices d LEFT JOIN public.host_connections c ON c.device_id=d.id
 WHERE d.owner_user_id=p_owner AND d.state<>'revoked'
$$;

COMMIT;
