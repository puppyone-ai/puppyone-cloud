-- Optional notifications. The source transaction only writes opaque references;
-- no HTTP, conversation text, commands or provider credentials enter the outbox.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

CREATE TABLE public.host_mobile_push_targets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 installation text NOT NULL CHECK (installation ~ '^[a-f0-9]{64}$'),
 activity text NOT NULL DEFAULT '' CHECK (length(activity) <= 128),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 login_id uuid NOT NULL,
 platform text NOT NULL CHECK (platform IN ('apns','apns-sandbox','fcm')),
 token_hash text UNIQUE,
 sealed_token text,
 approvals boolean NOT NULL,
 finished boolean NOT NULL,
 revision bigint NOT NULL CHECK (revision > 0),
 binding_revision bigint NOT NULL,
 device_id uuid REFERENCES public.host_devices(id) ON DELETE CASCADE,
 session_id text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 UNIQUE (installation, activity),
 CHECK ((sealed_token IS NULL) = (token_hash IS NULL)),
 CHECK ((activity = '' AND device_id IS NULL AND session_id IS NULL) OR
        (activity <> '' AND platform <> 'fcm' AND device_id IS NOT NULL AND session_id IS NOT NULL))
);
CREATE INDEX host_mobile_push_owner ON public.host_mobile_push_targets(owner_user_id, expires_at);
CREATE INDEX host_mobile_push_expiry ON public.host_mobile_push_targets(expires_at);

CREATE TABLE public.host_mobile_push_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 target_id uuid NOT NULL REFERENCES public.host_mobile_push_targets(id) ON DELETE CASCADE,
 device_id uuid NOT NULL REFERENCES public.host_devices(id) ON DELETE CASCADE,
 session_id text NOT NULL,
 source text NOT NULL CHECK (source IN ('status','record')),
 generation bigint NOT NULL,
 revision bigint NOT NULL,
 state text NOT NULL CHECK (state IN ('needs_approval','needs_answer','finished','failed','running')),
 attempts integer NOT NULL DEFAULT 0,
 available_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '10 minutes',
 lease uuid,
 UNIQUE(target_id, device_id, session_id, source, generation, revision)
);
CREATE INDEX host_mobile_push_due ON public.host_mobile_push_outbox(available_at);
CREATE INDEX host_mobile_push_dead ON public.host_mobile_push_outbox(expires_at);
CREATE INDEX host_mobile_push_session ON public.host_mobile_push_outbox(device_id, session_id, source);
ALTER TABLE public.host_mobile_push_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.host_mobile_push_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_mobile_push_targets, public.host_mobile_push_outbox
 FROM PUBLIC, anon, authenticated, service_role;

-- The service has verified the installation signature over the owner and the
-- entire intent. Serialize all destinations of an installation under one lock.
-- Keep a short tombstone after opt-out to reject late, previously signed PUTs.
CREATE FUNCTION public.host_mobile_push_register(p_owner uuid, p_login uuid, p_update jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
 k text := p_update->>'installation';
 a text := coalesce(p_update->>'activity','');
 rev bigint := (p_update->>'revision')::bigint;
 enabled boolean := (p_update->>'approvals')::boolean OR (p_update->>'finished')::boolean;
 app public.host_mobile_push_targets;
 prev public.host_mobile_push_targets;
 binding bigint;
 keep_id uuid;
BEGIN
 IF p_login IS NULL OR public.host_session_retired(p_owner,p_login) OR NOT EXISTS (
   SELECT 1 FROM auth.sessions WHERE id=p_login AND user_id=p_owner
     AND (not_after IS NULL OR not_after > now())) THEN
   RAISE EXCEPTION 'inactive_login' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(k, 1902));
 SELECT * INTO app FROM public.host_mobile_push_targets WHERE installation=k AND activity='' FOR UPDATE;
 SELECT * INTO prev FROM public.host_mobile_push_targets WHERE installation=k AND activity=a FOR UPDATE;
 IF rev <= prev.revision OR (NOT enabled AND prev.id IS NOT NULL AND
       (prev.owner_user_id <> p_owner OR prev.login_id <> p_login)) THEN
   RETURN false;
 END IF;
 IF a <> '' THEN
   IF app.id IS NULL OR app.owner_user_id <> p_owner OR app.login_id <> p_login OR app.expires_at <= now()
      OR app.sealed_token IS NULL OR app.platform <> p_update->>'platform' OR rev <= app.binding_revision
      OR (prev.id IS NOT NULL AND (prev.device_id <> (p_update->>'device_id')::uuid OR prev.session_id <> p_update->>'session_id')) THEN
     RETURN false;
   END IF;
   IF enabled AND NOT EXISTS (
     SELECT 1 FROM public.host_devices d JOIN public.host_chat_record_sessions s ON d.id=s.device_id
     WHERE d.id=(p_update->>'device_id')::uuid AND d.owner_user_id=p_owner AND d.state='active'
       AND s.owner_user_id=p_owner AND s.id=p_update->>'session_id' AND s.deleted_at IS NULL AND s.archived_at IS NULL
   ) THEN RETURN false; END IF;
   binding := app.binding_revision;
 ELSIF NOT enabled OR app.owner_user_id IS DISTINCT FROM p_owner OR app.login_id IS DISTINCT FROM p_login
       OR app.platform IS DISTINCT FROM p_update->>'platform' OR app.sealed_token IS NULL OR app.expires_at <= now() THEN
   DELETE FROM public.host_mobile_push_targets WHERE installation=k AND activity <> '';
   binding := rev;
 ELSE
   binding := app.binding_revision;
 END IF;
 -- Stable registrations renew their lease without losing queued deliveries.
 -- Replacing the opaque id cascades cancellation on rotation or rebind.
 IF enabled AND prev.token_hash=p_update->>'token_hash' AND prev.binding_revision=binding
    AND prev.approvals=(p_update->>'approvals')::boolean AND prev.finished=(p_update->>'finished')::boolean THEN
   keep_id := prev.id;
 ELSE
   DELETE FROM public.host_mobile_push_targets WHERE id=prev.id;
 END IF;
 IF prev.id IS NULL AND (SELECT count(*) FROM public.host_mobile_push_targets
      WHERE owner_user_id=p_owner AND expires_at > now()) >= 64 THEN
   RAISE EXCEPTION 'target_limit' USING ERRCODE='22023';
 END IF;
 IF enabled AND keep_id IS NULL AND (SELECT count(*) FROM public.host_mobile_push_targets
      WHERE owner_user_id=p_owner AND expires_at > now() AND sealed_token IS NOT NULL) >= 32 THEN
   RAISE EXCEPTION 'target_limit' USING ERRCODE='22023';
 END IF;
 INSERT INTO public.host_mobile_push_targets(id,installation,activity,owner_user_id,login_id,platform,
   token_hash,sealed_token,approvals,finished,revision,binding_revision,device_id,session_id,expires_at)
 VALUES (coalesce(keep_id,gen_random_uuid()),k,a,p_owner,p_login,p_update->>'platform',
   CASE WHEN enabled THEN p_update->>'token_hash' END,CASE WHEN enabled THEN p_update->>'sealed_token' END,
   (p_update->>'approvals')::boolean,(p_update->>'finished')::boolean,rev,binding,
   (p_update->>'device_id')::uuid,p_update->>'session_id',now() + CASE WHEN NOT enabled THEN interval '1 day'
     WHEN a='' THEN interval '30 days' ELSE least(interval '8 hours',prev.expires_at-now()) END)
 ON CONFLICT (id) DO UPDATE SET revision=EXCLUDED.revision,sealed_token=EXCLUDED.sealed_token,
   expires_at=CASE WHEN a='' THEN EXCLUDED.expires_at ELSE host_mobile_push_targets.expires_at END;
 RETURN true;
END $$;

-- The desktop status report and snapshot converge on the same table. Cloud
-- Hosts instead append durable, device-signed events. Observe accepted writes
-- (not attempts, replays, or Redis fan-out). Never make the Host wait for a provider.
CREATE FUNCTION public.mobile_push_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
 owner_id uuid;
 transition text;
 origin text;
 gen bigint := 0;
 rev bigint;
BEGIN
 IF TG_TABLE_NAME='host_session_statuses' THEN
   IF TG_OP='UPDATE' AND NEW.generation=OLD.generation AND NEW.state=OLD.state THEN RETURN NULL; END IF;
   IF NEW.occurred_at < now() - interval '10 minutes' OR NEW.occurred_at > now() + interval '5 minutes' THEN RETURN NULL; END IF;
   IF EXISTS (SELECT 1 FROM public.host_chat_record_sessions WHERE device_id=NEW.device_id AND id=NEW.session_id) THEN RETURN NULL; END IF;
   origin := 'status'; owner_id := NEW.owner_user_id; gen := NEW.generation; rev := NEW.revision; transition := NEW.state;
 ELSE
   origin := 'record'; rev := NEW.sequence;
   IF NEW.envelope #>> '{payload,restored}' = 'true' OR NOT pg_input_is_valid(NEW.emitted_at,'timestamptz')
      OR NEW.emitted_at::timestamptz NOT BETWEEN now()-interval '10 minutes' AND now()+interval '5 minutes' THEN
     RETURN NULL;
   END IF;
   transition := CASE NEW.kind WHEN 'approval.requested' THEN 'needs_approval' WHEN 'question.requested' THEN 'needs_answer'
     WHEN 'turn.completed' THEN 'finished' WHEN 'turn.failed' THEN 'failed' WHEN 'turn.interrupted' THEN 'failed'
     WHEN 'approval.resolved' THEN 'running' WHEN 'question.resolved' THEN 'running' END;
   SELECT owner_user_id INTO owner_id FROM public.host_chat_record_sessions
     WHERE device_id=NEW.device_id AND id=NEW.session_id AND archived_at IS NULL AND deleted_at IS NULL;
 END IF;
 -- A second request in the same state (approval -> running -> approval)
 -- supersedes the first. Do not let a retried hint for the first reappear.
 IF origin='status' THEN
   UPDATE public.host_mobile_push_outbox SET available_at='infinity',lease=NULL
   WHERE device_id=NEW.device_id AND session_id=NEW.session_id AND source='status'
     AND (generation,revision)<(gen,rev) AND available_at<>'infinity';
 END IF;
 INSERT INTO public.host_mobile_push_outbox(target_id,device_id,session_id,source,generation,revision,state)
 SELECT t.id,NEW.device_id,NEW.session_id,origin,gen,rev,transition
 FROM public.host_mobile_push_targets t
 WHERE t.owner_user_id=owner_id AND t.expires_at>now() AND t.sealed_token IS NOT NULL
   AND ((t.activity='' AND transition <> 'running') OR (t.device_id=NEW.device_id AND t.session_id=NEW.session_id))
   AND (t.activity<>'' OR CASE WHEN transition IN ('finished','failed') THEN t.finished ELSE t.approvals END)
 ON CONFLICT DO NOTHING;
 RETURN NULL;
EXCEPTION WHEN OTHERS THEN
 -- A hint is disposable. Do not roll back accepted chat history or log its values.
 RAISE WARNING 'mobile_push_enqueue_failed (%)', SQLSTATE;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.mobile_push_transition() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER mobile_push_status AFTER INSERT OR UPDATE ON public.host_session_statuses
 FOR EACH ROW EXECUTE FUNCTION public.mobile_push_transition();
CREATE TRIGGER mobile_push_record AFTER INSERT ON public.host_chat_record_events
 FOR EACH ROW WHEN (NEW.kind IN ('approval.requested','question.requested','approval.resolved','question.resolved',
    'turn.completed','turn.failed','turn.interrupted')) EXECUTE FUNCTION public.mobile_push_transition();

CREATE FUNCTION public.host_mobile_push_claim(p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE jobs jsonb;
BEGIN
 DELETE FROM public.host_mobile_push_targets WHERE id IN (SELECT id FROM public.host_mobile_push_targets
   WHERE expires_at<=now() LIMIT 50 FOR UPDATE SKIP LOCKED);
 DELETE FROM public.host_mobile_push_outbox WHERE id IN (SELECT id FROM public.host_mobile_push_outbox
   WHERE expires_at<=now() LIMIT 100 FOR UPDATE SKIP LOCKED);
 WITH due AS (
   SELECT id FROM public.host_mobile_push_outbox WHERE available_at<=now() AND expires_at>now() AND attempts<4
   ORDER BY available_at,id LIMIT greatest(1,least(p_limit,16)) FOR UPDATE SKIP LOCKED
 ), claimed AS (
   UPDATE public.host_mobile_push_outbox o SET attempts=o.attempts+1,lease=gen_random_uuid(),available_at=now()+interval '60 seconds'
   FROM due WHERE o.id=due.id RETURNING o.id,o.lease
 ) SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) INTO jobs FROM claimed c;
 RETURN jobs;
END $$;

-- Recheck immediately before each attempt, not just at enqueue/claim. Only the
-- worker receives ciphertext. A stale hint never becomes an approval command.
CREATE FUNCTION public.host_mobile_push_destination(p_id uuid,p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE dest jsonb;
BEGIN
 SELECT jsonb_build_object('platform',t.platform,'sealed_token',t.sealed_token,'state',o.state,
   'activity',t.activity<>'','started_at',extract(epoch FROM t.created_at)::bigint)
 INTO dest FROM public.host_mobile_push_outbox o
 JOIN public.host_mobile_push_targets t ON t.id=o.target_id
 JOIN public.host_mobile_push_targets app ON app.installation=t.installation AND app.activity=''
 JOIN public.host_devices d ON d.id=o.device_id AND d.owner_user_id=t.owner_user_id AND d.state='active'
 JOIN auth.sessions login ON login.id=app.login_id AND login.user_id=app.owner_user_id
 WHERE o.id=p_id AND o.lease=p_lease AND o.available_at>now() AND o.expires_at>now()
   AND app.owner_user_id=t.owner_user_id AND app.binding_revision=t.binding_revision
   AND app.login_id=t.login_id AND (login.not_after IS NULL OR login.not_after>now())
   AND NOT public.host_session_retired(app.owner_user_id,app.login_id)
   AND t.sealed_token IS NOT NULL AND app.sealed_token IS NOT NULL AND app.expires_at>now() AND t.expires_at>now()
   AND (t.activity='' OR (t.session_id=o.session_id AND t.device_id=o.device_id))
   AND (CASE WHEN o.state IN ('failed','finished') THEN app.finished ELSE app.approvals END OR t.activity<>'')
   AND CASE WHEN o.source='status' THEN EXISTS (
      SELECT 1 FROM public.host_session_statuses s JOIN public.host_folders f ON f.id=s.folder_id AND f.device_id=s.device_id
      WHERE s.device_id=o.device_id AND s.session_id=o.session_id AND s.owner_user_id=t.owner_user_id
        AND s.generation=o.generation AND s.revision>=o.revision AND s.state=o.state
        AND f.state='active' AND 'folder.agent'=ANY(f.capabilities))
   ELSE EXISTS (SELECT 1 FROM public.host_chat_record_sessions s WHERE s.device_id=o.device_id AND s.id=o.session_id
      AND s.owner_user_id=t.owner_user_id AND s.archived_at IS NULL AND s.deleted_at IS NULL
      AND o.revision=(SELECT e.sequence FROM public.host_chat_record_events e
        WHERE e.device_id=o.device_id AND e.session_id=o.session_id AND e.sequence>=o.revision
          AND e.kind IN ('turn.started','approval.requested','question.requested','approval.resolved','question.resolved',
                         'turn.completed','turn.failed','turn.interrupted') ORDER BY e.sequence DESC LIMIT 1)) END;
 RETURN dest;
END $$;

CREATE FUNCTION public.host_mobile_push_finish(p_id uuid,p_lease uuid,p_result text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE job public.host_mobile_push_outbox;
BEGIN
 IF p_result NOT IN ('sent','discard','retry','invalid') THEN RAISE EXCEPTION 'invalid_result' USING ERRCODE='22023'; END IF;
 SELECT * INTO job FROM public.host_mobile_push_outbox WHERE id=p_id AND lease=p_lease FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF p_result='retry' AND job.attempts<4 THEN
   UPDATE public.host_mobile_push_outbox SET lease=NULL,available_at=now()+make_interval(secs=>5*power(4,job.attempts-1)) WHERE id=p_id;
 ELSE
   -- Keep only the opaque dedup key until the replay window closes.
   UPDATE public.host_mobile_push_outbox SET lease=NULL,available_at='infinity',
     expires_at=greatest(expires_at,now()+interval '15 minutes') WHERE id=p_id;
   IF p_result='invalid' OR (p_result='sent' AND job.state IN ('finished','failed')) THEN
     UPDATE public.host_mobile_push_targets SET sealed_token=NULL,token_hash=NULL,expires_at=now()+interval '1 day'
       WHERE id=job.target_id AND (p_result='invalid' OR activity<>'');
   END IF;
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.host_mobile_push_register(uuid,uuid,jsonb), public.host_mobile_push_claim(integer),
 public.host_mobile_push_destination(uuid,uuid), public.host_mobile_push_finish(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.host_mobile_push_register(uuid,uuid,jsonb), public.host_mobile_push_claim(integer),
 public.host_mobile_push_destination(uuid,uuid), public.host_mobile_push_finish(uuid,uuid,text) TO service_role;
COMMIT;
