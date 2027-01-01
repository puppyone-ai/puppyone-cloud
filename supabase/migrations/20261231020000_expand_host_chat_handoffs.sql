-- Share only text explicitly approved by the author. A handoff is never a
-- capability to read, resume, or control the originating private conversation.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_chat_handoffs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 project_id text NOT NULL,
 author_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 device_id uuid NOT NULL,
 session_id text COLLATE "C" NOT NULL,
 through_sequence bigint NOT NULL CHECK (through_sequence > 0),
 summary text NOT NULL CHECK (length(btrim(summary)) BETWEEN 1 AND 16000),
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (device_id,session_id) REFERENCES public.host_chat_record_sessions(device_id,id) ON DELETE CASCADE
);
CREATE INDEX host_chat_handoff_source ON public.host_chat_handoffs(device_id,session_id);
CREATE INDEX host_chat_handoff_author ON public.host_chat_handoffs(author_id);
ALTER TABLE public.host_chat_handoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_chat_handoffs FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.host_chat_handoff(
 p_actor uuid, p_project text, p_action text, p_id uuid DEFAULT NULL,
 p_device uuid DEFAULT NULL, p_session text DEFAULT NULL,
 p_sequence bigint DEFAULT NULL, p_summary text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
 h public.host_chat_handoffs%ROWTYPE;
BEGIN
 IF p_action='revoke' THEN
   DELETE FROM public.host_chat_handoffs
    WHERE project_id=p_project AND author_id=p_actor AND id=p_id;
   RETURN jsonb_build_object('revoked',true);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.resolve_project_role(p_project,p_actor) r
     WHERE p_action='read' OR r.effective_role IN ('admin','editor')) THEN
   RETURN NULL;
 END IF;
 IF p_action='publish' THEN
   INSERT INTO public.host_chat_handoffs(project_id,author_id,device_id,session_id,through_sequence,summary)
    SELECT p_project,p_actor,p_device,p_session,p_sequence,p_summary
      FROM public.host_chat_record_sessions s
      JOIN public.host_devices d ON d.id=s.device_id AND d.owner_user_id=s.owner_user_id AND d.state='active'
     WHERE s.device_id=p_device AND s.id=p_session AND s.owner_user_id=p_actor
       AND s.deleted_at IS NULL AND s.last_sequence=p_sequence
       AND EXISTS (SELECT FROM public.cloud_workbenches w
          WHERE w.project_id=p_project AND w.user_id=p_actor AND w.host_device_id=p_device
            AND w.owner_deleted_at IS NULL)
    RETURNING * INTO h;
 ELSIF p_action='read' THEN
   SELECT a.* INTO h FROM public.host_chat_handoffs a
    JOIN public.host_chat_record_sessions s ON s.device_id=a.device_id AND s.id=a.session_id
    JOIN public.host_devices d ON d.id=a.device_id AND d.owner_user_id=a.author_id
    WHERE a.id=p_id AND a.project_id=p_project AND s.owner_user_id=a.author_id
      AND s.deleted_at IS NULL AND d.state='active'
      AND EXISTS (SELECT 1 FROM public.resolve_project_role(p_project,a.author_id) r
                   WHERE r.effective_role IN ('admin','editor'));
 END IF;
 IF h.id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('id',h.id,'summary',h.summary,'through_sequence',h.through_sequence,
                           'created_at',h.created_at);
END $$;
REVOKE ALL ON FUNCTION public.host_chat_handoff(uuid,text,text,uuid,uuid,text,bigint,text)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_chat_handoff(uuid,text,text,uuid,uuid,text,bigint,text)
 TO service_role;
COMMIT;
