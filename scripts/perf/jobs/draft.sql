-- Isolated extension after the unchanged candidate.sql. Only the existing
-- private server can call these invoker functions. #16 pins #9's assignment
-- and permission first. Without auth.uid() a draft may not be operated.
-- Stop all original dispatchers before this isolated exercise. After loading
-- it use claim_dispatch() only. Never run claim() alongside it. That
-- original, candidate.sql-only exercise locks due/expired drafts too and
-- can block or roll back other dispatches. No existing routine is replaced.
-- Existing conflicting registrations must be resolved by the owner, never
-- deleted, merged or silently selected here.
CREATE UNIQUE INDEX draft_source_once ON bao_jobs.work(source_id,revision) WHERE kind='draft';
CREATE UNIQUE INDEX draft_request_once ON bao_jobs.work(request_id) WHERE kind='draft';

CREATE FUNCTION bao_jobs.check_draft_owner(actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF current_setting('transaction_isolation') <> 'read committed' OR actor IS NULL
    OR to_regprocedure('auth.uid()') IS NULL THEN
  RAISE EXCEPTION 'draft context required';
 END IF;
 IF auth.uid() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'draft context required'; END IF;
END $$;

-- Preserve the existing 1000 active / 20 per owner / 4 running bounds even
-- when the targeted and original dispatchers run concurrently. The same work
-- row owns the places until it leaves that state. No queue-wide mutex. The
-- optional numbers keep the original pre-extension rows unchanged.
ALTER TABLE bao_jobs.work ADD COLUMN active_slot smallint, ADD COLUMN owner_slot smallint,
 ADD COLUMN running_slot smallint, ADD COLUMN sales_archive jsonb
 CHECK(sales_archive IS NULL OR (kind='draft' AND jsonb_typeof(sales_archive)='object'));

-- Campaign and CRM registrations are different drafts. No backfill. The
-- private #16 adapter owns assignment, rights and assessment comparisons.
ALTER TABLE bao_jobs.work ADD COLUMN creative_archive jsonb
 CONSTRAINT creative_identity CHECK(creative_archive IS NULL OR (
  kind='draft' AND sales_archive IS NULL AND jsonb_typeof(creative_archive)='object'
  AND creative_archive @> jsonb_build_object('campaignId',source_id,'writerId',owner_id,
    'requestId',request_id,'revision',revision,'attempt',attempts)
  AND (status<>'done' OR coalesce(result_id=request_id
    AND jsonb_typeof(creative_archive->'copy')='object'
    AND jsonb_typeof(creative_archive->'units')='number',false))
  AND ((attempts=0 AND status IN ('queued','review')) OR
       (attempts=1 AND status IN ('running','review','failed','done')))
 ));

CREATE FUNCTION bao_jobs.guard_creative() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
 p_actor uuid;
 p_input jsonb;
 p_action text;
 updated jsonb;
 prior_history jsonb;
 stage text;
 v integer;
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.creative_archive IS NOT NULL THEN RAISE EXCEPTION 'register creative after enqueue'; END IF;
  RETURN NEW;
 END IF;
 IF OLD.kind='draft' AND OLD.created_at IS DISTINCT FROM NEW.created_at THEN
  RAISE EXCEPTION 'draft registration time changed';
 END IF;
 IF OLD.creative_archive IS NULL THEN
  IF NEW.creative_archive IS NULL THEN RETURN NEW; END IF;
  -- Only the writer may classify a freshly enqueued, unclaimed ticket.
  -- enqueue_draft can also return an old ID. A prior transaction's draft
  -- must stay unclassified even when it has never been claimed.
  PERFORM bao_jobs.check_draft_owner(OLD.owner_id);
  IF OLD.kind<>'draft' OR OLD.sales_archive IS NOT NULL OR OLD.status<>'queued'
     OR NEW.status<>'queued' OR OLD.attempts<>0 OR OLD.created_at<>transaction_timestamp()
     OR NOT EXISTS (SELECT FROM bao_jobs.work w WHERE w.id=OLD.id AND w.xmin=pg_current_xact_id()::xid) THEN
   RAISE EXCEPTION 'creative registration requires fresh draft';
  END IF;
 ELSIF NEW.creative_archive IS NULL THEN
  RAISE EXCEPTION 'creative registration cannot be cleared';
 ELSIF OLD.status='queued' AND NEW.status='running' THEN
  -- draft_boundary already checked the targeted writer and first lease.
  IF NEW.creative_archive IS DISTINCT FROM OLD.creative_archive THEN
   RAISE EXCEPTION 'creative changes during claim';
  END IF;
  NEW.creative_archive:=jsonb_set(OLD.creative_archive,'{attempt}','1'::jsonb);
  RETURN NEW;
 ELSIF OLD.creative_archive IS DISTINCT FROM NEW.creative_archive THEN
  -- A completed attempt may still receive its independent assessment. #16
  -- pins the human reviewer separately and updates only this JSON column.
  IF current_setting('transaction_isolation')<>'read committed' OR auth.uid() IS NULL
     OR OLD.status IN ('review','failed') OR NEW.status<>OLD.status
     OR (OLD.status='running' AND OLD.lease_until<=clock_timestamp()) THEN
   RAISE EXCEPTION 'creative archive unavailable';
  END IF;
 ELSE RETURN NEW;
 END IF;
 -- No public or application role is allowed to present a document, even
 -- when it has the writer's login. This private extension adds no grants.
 PERFORM bao_jobs.check_draft_owner(OLD.owner_id);
 IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid=TG_RELID
     AND pg_catalog.pg_get_userbyid(c.relowner)=current_user) THEN
  RAISE EXCEPTION 'private creative writer required';
 END IF;
 -- Always check the prior document and authenticated writer at the table,
 -- including calls from the former direct-UPDATE adapter. A command is
 -- never a stored document. Only append, never replace, an assessment.
 IF (NEW.creative_archive-ARRAY['operator','command','input']) IS DISTINCT FROM
    jsonb_build_object('ticket',OLD.id,'status',OLD.status,'attempt',OLD.attempts,'previous',OLD.creative_archive) THEN
  RAISE EXCEPTION 'creative_identity requires current command';
 END IF;
 p_actor=(NEW.creative_archive->>'operator')::uuid;
 p_input=NEW.creative_archive->'input';
 p_action=NEW.creative_archive->>'command';
 IF p_actor IS NULL OR jsonb_typeof(p_input) IS DISTINCT FROM 'object' THEN
   RAISE EXCEPTION 'creative input required';
 END IF;
 IF p_action='register' AND OLD.creative_archive IS NULL AND p_actor=OLD.owner_id
   AND OLD.status='queued' AND OLD.attempts=0 THEN
  IF NOT p_input ?& ARRAY['rootId','requestId','writerId','directorId','reviewerId','authority','binding',
       'campaignId','campaignRevision','dealId','clientId','contactId','leadId','intakeId','revision','attempt']
    OR p_input-ARRAY['rootId','requestId','writerId','directorId','reviewerId','authority','binding',
       'campaignId','campaignRevision','dealId','clientId','contactId','leadId','intakeId','revision','attempt']<>'{}'
    OR p_input->>'reviewerId' IS NULL OR p_input->>'directorId' IS NULL
    OR p_input->>'reviewerId' IN (p_actor::text,p_input->>'directorId') OR p_input->>'directorId'=p_actor::text THEN
   RAISE EXCEPTION 'creative registration mismatch';
  END IF;
  updated=p_input||jsonb_build_object('copy',NULL,'units',NULL,'link',NULL,
    'version',CASE WHEN p_input->>'rootId'=OLD.request_id::text THEN 1 ELSE 0 END);
 ELSIF p_action='produce' AND p_actor=OLD.owner_id AND OLD.status='running' AND OLD.attempts=1
   AND OLD.creative_archive @> '{"copy":null,"units":null}' AND p_input-ARRAY['copy','units']='{}'
   AND p_input->'copy' @> jsonb_build_object('attempt',1,'assessment',NULL,'draft',jsonb_build_object(
     'requestId',OLD.request_id,'writerId',OLD.owner_id,'revision',OLD.revision,'assignment','marketing'))
   AND jsonb_typeof(p_input->'units')='number' AND (p_input->>'units')::numeric>=0 THEN
  updated=OLD.creative_archive||p_input;
 ELSIF p_action='assess' AND p_actor::text=OLD.creative_archive->>'reviewerId' AND OLD.status='done' AND OLD.attempts=1
   AND OLD.creative_archive#>'{copy,assessment}'='null' AND p_input-ARRAY['assessment','read']='{}'
   AND p_input->'assessment' @> jsonb_build_object('requestId',OLD.request_id,'reviewerId',p_actor)
   AND jsonb_typeof(p_input#>'{assessment,at}')='number' AND jsonb_typeof(p_input->'read')='number' THEN
  updated=jsonb_set(jsonb_set(jsonb_set(OLD.creative_archive,'{copy,assessment}',p_input->'assessment'),
    '{copy,times,recorded}',p_input#>'{assessment,at}'),'{copy,times,read}',p_input->'read');
 ELSIF p_action='advance' AND OLD.request_id::text=OLD.creative_archive->>'rootId' THEN
  v=(OLD.creative_archive->>'version')::int;
  stage=p_input->>'stage';
  prior_history=coalesce(OLD.creative_archive#>'{link,history}','[]'::jsonb);
  IF NOT coalesce(
     v>=1 AND jsonb_array_length(p_input->'history')=v AND ((p_input->'history')-(-1))=prior_history
     AND p_input#>'{history,-1,fromVersion}'=to_jsonb(v)
     AND p_input#>>'{history,-1,actorId}'=p_actor::text
     AND p_input#>'{history,-1,step}'=p_input-ARRAY['history','selection']
     AND (v=1 OR p_input->'selection'=OLD.creative_archive#>'{link,selection}')
     AND ((v=1 AND stage='briefed' AND p_actor::text=OLD.creative_archive->>'directorId')
       OR (stage='submitted' AND p_actor=OLD.owner_id AND OLD.creative_archive#>>'{link,stage}' IN ('briefed','returned'))
       OR (stage IN ('returned','adopted','held') AND p_actor::text=OLD.creative_archive->>'reviewerId'
           AND OLD.creative_archive#>>'{link,stage}'='submitted' AND p_input->'edition'=OLD.creative_archive#>'{link,edition}')),false)
    THEN RAISE EXCEPTION 'creative history mismatch'; END IF;
  updated=OLD.creative_archive||jsonb_build_object('link',p_input,'version',v+1);
 ELSE RAISE EXCEPTION 'creative command rejected';
 END IF;
 NEW.creative_archive=updated;
 RETURN NEW;
END $$;

CREATE TRIGGER draft_creative BEFORE INSERT OR UPDATE OF creative_archive,status,created_at
 ON bao_jobs.work FOR EACH ROW EXECUTE FUNCTION bao_jobs.guard_creative();
REVOKE ALL ON FUNCTION bao_jobs.guard_creative() FROM PUBLIC;

-- Production and finish use two statements on the same ticket. Check the
-- final state before COMMIT so neither statement can survive on its own.
-- Only a produced creative draft pays this check, never a normal claim.
CREATE FUNCTION bao_jobs.require_creative_finish() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM bao_jobs.work w WHERE w.id=NEW.id
     AND w.owner_id=NEW.owner_id AND w.request_id=NEW.request_id
     AND w.status='done' AND w.attempts=1 AND w.result_id=w.request_id
     AND w.creative_archive IS NOT NULL) THEN
   RAISE EXCEPTION 'creative finish required';
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION bao_jobs.require_creative_finish() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER draft_creative_finish AFTER UPDATE ON bao_jobs.work
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (OLD.status='running' AND NEW.status='running' AND
       OLD.creative_archive IS DISTINCT FROM NEW.creative_archive)
 EXECUTE FUNCTION bao_jobs.require_creative_finish();

-- A private, invoker-only mutation for the existing #16 service. This is
-- not a grant. The writer's DB session is not the reviewer login. #16 pins
-- that login, the CRM assignment and the current duty on the same transaction.
-- Never expose a replacement document or run a browser-supplied SQL command.
CREATE FUNCTION bao_jobs.write_creative(
 p_id bigint,p_status text,p_attempt int,p_before jsonb,p_actor uuid,p_action text,p_input jsonb
) RETURNS TABLE(id bigint,data jsonb) LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 -- The trigger consumes this transient command. Only the computed state
 -- is stored. A former writer sending the full archive fails there too.
 RETURN QUERY UPDATE bao_jobs.work w SET creative_archive=jsonb_build_object(
   'ticket',p_id,'status',p_status,'attempt',p_attempt,'previous',p_before,
   'operator',p_actor,'command',p_action,'input',p_input)
 WHERE w.id=p_id AND w.owner_id=auth.uid() AND w.kind='draft' AND w.sales_archive IS NULL
   AND w.status=p_status AND w.attempts=p_attempt AND w.creative_archive IS NOT DISTINCT FROM p_before
 RETURNING w.id,w.creative_archive;
END $$;
REVOKE ALL ON FUNCTION bao_jobs.write_creative(bigint,text,int,jsonb,uuid,text,jsonb) FROM PUBLIC;

-- #16 writes sales_archive only for the first draft (prior IS NULL).
-- A hold, withdrawal, new owner or later period must not give a second
-- initial contact. Revisions are not new initial drafts. The expense ID
-- is supplied on settlement only; independent reservations may have NULL.
CREATE UNIQUE INDEX sales_first_client ON bao_jobs.work ((sales_archive->>'clientId'))
 WHERE kind='draft' AND sales_archive IS NOT NULL;
CREATE UNIQUE INDEX sales_first_contact ON bao_jobs.work ((sales_archive->>'contactTag'))
 WHERE kind='draft' AND sales_archive IS NOT NULL;
CREATE UNIQUE INDEX sales_expense_once ON bao_jobs.work ((sales_archive#>>'{charge,expense,evidenceId}'))
 WHERE kind='draft' AND sales_archive IS NOT NULL;

CREATE UNIQUE INDEX work_active_slot ON bao_jobs.work(active_slot) WHERE active_slot IS NOT NULL;
CREATE UNIQUE INDEX work_owner_slot ON bao_jobs.work(owner_id,owner_slot) WHERE owner_slot IS NOT NULL;
CREATE UNIQUE INDEX work_running_slot ON bao_jobs.work(running_slot) WHERE running_slot IS NOT NULL;

CREATE FUNCTION bao_jobs.free_place(occupied smallint[], capacity int, pool int, actor uuid DEFAULT NULL)
RETURNS smallint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE used smallint[]:=coalesce(occupied,'{}'::smallint[]); n int;
BEGIN
 -- Pre-extension rows without a slot still count against this limit.
 capacity:=capacity-cardinality(array_positions(used,NULL::smallint));
 used:=array_remove(used,NULL::smallint);
 FOR n IN 1..capacity LOOP
  -- The nonblocking lock avoids waiting behind an uncommitted reservation.
  -- The unique index is authoritative if another writer has just committed.
  IF n<>ALL(used) AND pg_try_advisory_xact_lock(pool,
       CASE WHEN actor IS NULL THEN n ELSE hashtext(actor::text||':'||n) END) THEN
   RETURN n;
  END IF;
 END LOOP;
 RAISE EXCEPTION 'queue full';
END $$;

CREATE FUNCTION bao_jobs.reserve_places() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF NEW.status NOT IN ('queued','running') THEN
  NEW.active_slot:=NULL; NEW.owner_slot:=NULL;
 ELSIF TG_OP='INSERT' OR OLD.status NOT IN ('queued','running') THEN
  NEW.owner_slot:=bao_jobs.free_place((SELECT array_agg(owner_slot) FROM bao_jobs.work
   WHERE status IN ('queued','running') AND owner_id=NEW.owner_id),20,813735,NEW.owner_id);
  NEW.active_slot:=bao_jobs.free_place((SELECT array_agg(active_slot) FROM bao_jobs.work
   WHERE status IN ('queued','running')),1000,813734);
 END IF;
 IF NEW.status<>'running' THEN
  NEW.running_slot:=NULL;
 ELSIF TG_OP='INSERT' OR OLD.status<>'running' THEN
  NEW.running_slot:=bao_jobs.free_place((SELECT array_agg(running_slot) FROM bao_jobs.work
   WHERE status='running'),4,813736);
 END IF;
 RETURN NEW;
END $$;

-- Same single generic dispatcher, isolation level, lock and shared capacity
-- as candidate.sql. Exclude drafts before taking expiration or claim locks.
-- Expired drafts still count as running until explicit recovery by the owner.
CREATE FUNCTION bao_jobs.claim_dispatch() RETURNS SETOF bao_jobs.work
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE checked_at timestamptz;
BEGIN
 IF current_setting('transaction_isolation') <> 'read committed' THEN
  RAISE EXCEPTION 'queue needs read committed';
 END IF;
 PERFORM pg_advisory_xact_lock(813732,2);
 checked_at := clock_timestamp();
 UPDATE bao_jobs.work SET status=CASE WHEN kind IN ('mail','reminder') THEN 'review'
   WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,
   lease_until=NULL, available_at=checked_at+interval '30 seconds', updated_at=checked_at
 WHERE kind<>'draft' AND status='running' AND lease_until<=checked_at;
 IF (SELECT count(*) FROM bao_jobs.work WHERE status='running')>=4 THEN RETURN; END IF;
 RETURN QUERY WITH candidate AS (
  SELECT id FROM bao_jobs.work WHERE kind<>'draft' AND status='queued' AND available_at<=checked_at AND attempts<3
  ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
 ) UPDATE bao_jobs.work w SET status='running', attempts=attempts+1, started_at=checked_at,
   lease_until=checked_at+interval '5 minutes', updated_at=checked_at FROM candidate c WHERE w.id=c.id RETURNING w.*;
END $$;

-- Keep waiting times finite for health(). Only a targeted claim stamps
-- available_at with its lease end (strictly after the due time, even when
-- enqueue and claim share one clock tick). Reject old generic sweeps
-- rather than silently moving a draft to review without explicit recovery.
CREATE FUNCTION bao_jobs.guard_draft() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.kind<>'draft' THEN RETURN NEW; END IF;
  PERFORM bao_jobs.check_draft_owner(NEW.owner_id);
  IF NEW.status<>'queued' OR NEW.attempts<>0 THEN RAISE EXCEPTION 'invalid draft registration'; END IF;
  NEW.available_at:=clock_timestamp();
  RETURN NEW;
 END IF;
 IF OLD.kind<>'draft' AND NEW.kind<>'draft' THEN RETURN NEW; END IF;
 IF (OLD.id,OLD.owner_id,OLD.kind,OLD.request_id,OLD.source_id,OLD.revision) IS DISTINCT FROM
    (NEW.id,NEW.owner_id,NEW.kind,NEW.request_id,NEW.source_id,NEW.revision) THEN
  RAISE EXCEPTION 'draft identity changed';
 END IF;
 IF (OLD.status='running' AND NEW.status IN ('queued','failed') AND OLD.lease_until<=NEW.updated_at)
 OR (OLD.status='queued' AND NEW.status='running' AND NEW.available_at=OLD.available_at) THEN
  RAISE EXCEPTION 'use claim_dispatch for non-draft jobs';
 END IF;
 PERFORM bao_jobs.check_draft_owner(OLD.owner_id);
 IF OLD.status='queued' AND NEW.status='running' AND OLD.attempts=0 AND NEW.attempts=1
    AND NEW.available_at=NEW.lease_until AND NEW.lease_until>clock_timestamp() THEN RETURN NEW; END IF;
 IF OLD.status IN ('queued','running') AND NEW.status='review' AND NEW.attempts=OLD.attempts THEN RETURN NEW; END IF;
 IF OLD.status='running' AND OLD.attempts=1 AND NEW.attempts=1 AND OLD.lease_until>clock_timestamp() THEN
  IF NEW.status='queued' THEN NEW.status:='review'; RETURN NEW; END IF;
  IF NEW.status='failed' OR (NEW.status='done' AND NEW.result_id=OLD.request_id) THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'invalid draft transition';
END $$;

-- PostgreSQL applies same-event triggers in name order. Review conversion
-- must release the places just like a normal terminal state.
CREATE TRIGGER draft_boundary BEFORE INSERT OR UPDATE OF status,owner_id,kind,request_id,source_id,revision,attempts,result_id,available_at
 ON bao_jobs.work FOR EACH ROW EXECUTE FUNCTION bao_jobs.guard_draft();
CREATE TRIGGER work_places BEFORE INSERT OR UPDATE OF status ON bao_jobs.work
 FOR EACH ROW EXECUTE FUNCTION bao_jobs.reserve_places();

CREATE FUNCTION bao_jobs.enqueue_draft(actor uuid, req uuid, source uuid, version bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE ticket bigint;
BEGIN
 PERFORM bao_jobs.check_draft_owner(actor);
 SELECT id INTO ticket FROM bao_jobs.work WHERE kind='draft' AND owner_id=actor AND request_id=req
   AND source_id=source AND revision=version FOR UPDATE NOWAIT;
 IF FOUND THEN RETURN ticket; END IF;
 INSERT INTO bao_jobs.work(owner_id,kind,request_id,source_id,revision)
  VALUES(actor,'draft',req,source,version) ON CONFLICT DO NOTHING RETURNING id INTO ticket;
 IF FOUND THEN RETURN ticket; END IF;
 SELECT id INTO ticket FROM bao_jobs.work WHERE kind='draft' AND owner_id=actor AND request_id=req
   AND source_id=source AND revision=version FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'draft registration conflict'; END IF;
 RETURN ticket;
END $$;

CREATE FUNCTION bao_jobs.claim_draft(actor uuid, req uuid, source uuid, version bigint)
RETURNS SETOF bao_jobs.work LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE ticket bigint; checked_at timestamptz;
BEGIN
 PERFORM bao_jobs.check_draft_owner(actor);
 SELECT id INTO ticket FROM bao_jobs.work WHERE kind='draft' AND owner_id=actor AND request_id=req
  AND source_id=source AND revision=version AND status='queued' AND attempts=0
  AND available_at<=clock_timestamp() FOR UPDATE NOWAIT;
 IF NOT FOUND OR (SELECT count(*) FROM bao_jobs.work WHERE status='running')>=4 THEN RETURN; END IF;
 checked_at:=clock_timestamp();
 RETURN QUERY UPDATE bao_jobs.work SET status='running',attempts=1,started_at=checked_at,updated_at=checked_at,
  available_at=checked_at+interval '5 minutes',lease_until=checked_at+interval '5 minutes' WHERE id=ticket RETURNING *;
END $$;

-- Explicit recovery, not the ordinary read. No successful result is invented
-- for a missing reply. An already committed result is returned unchanged.
CREATE FUNCTION bao_jobs.recover_draft(actor uuid, req uuid, source uuid, version bigint)
RETURNS SETOF bao_jobs.work LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE item bao_jobs.work; checked_at timestamptz;
BEGIN
 PERFORM bao_jobs.check_draft_owner(actor);
 SELECT * INTO item FROM bao_jobs.work WHERE kind='draft' AND owner_id=actor AND request_id=req
  AND source_id=source AND revision=version FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RETURN; END IF;
 checked_at:=clock_timestamp();
 IF (item.status='queued' AND item.attempts>0) OR
    (item.status='running' AND (item.lease_until<=checked_at OR item.attempts<>1)) THEN
  UPDATE bao_jobs.work SET status='review',lease_until=NULL,updated_at=checked_at WHERE id=item.id RETURNING * INTO item;
 END IF;
 IF item.status='done' AND (item.attempts<>1 OR item.result_id IS DISTINCT FROM req) THEN
  RAISE EXCEPTION 'draft result mismatch';
 END IF;
 RETURN NEXT item;
END $$;

REVOKE ALL ON FUNCTION bao_jobs.check_draft_owner(uuid),bao_jobs.free_place(smallint[],int,int,uuid),
 bao_jobs.reserve_places(),bao_jobs.guard_draft(),bao_jobs.claim_dispatch(),bao_jobs.enqueue_draft(uuid,uuid,uuid,bigint),
 bao_jobs.claim_draft(uuid,uuid,uuid,bigint),bao_jobs.recover_draft(uuid,uuid,uuid,bigint) FROM PUBLIC;
