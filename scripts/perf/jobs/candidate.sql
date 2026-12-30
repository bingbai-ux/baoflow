-- Isolated prototype only. Do not expose schema or grant browser access.
CREATE SCHEMA bao_jobs;
REVOKE ALL ON SCHEMA bao_jobs FROM PUBLIC;
CREATE TABLE bao_jobs.work (
 id bigint generated always as identity primary key,
 owner_id uuid not null,
 kind text not null check(kind in ('catalog','draft','mail','reminder')),
 request_id uuid not null,
 source_id uuid not null,
 revision bigint not null check(revision>0),
 status text not null default 'queued' check(status in ('queued','running','done','failed','review')),
 attempts int not null default 0 check(attempts between 0 and 3),
 available_at timestamptz not null default now(),
 started_at timestamptz, lease_until timestamptz,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
 result_id uuid,
 unique(owner_id,kind,request_id),
 check((status='running')=(lease_until is not null)),
 check((status='done')=(result_id is not null))
);
ALTER TABLE bao_jobs.work ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bao_jobs.work FROM PUBLIC;
CREATE INDEX work_due ON bao_jobs.work(available_at,id) WHERE status='queued';
CREATE INDEX work_running ON bao_jobs.work(lease_until) WHERE status='running';

CREATE FUNCTION bao_jobs.enqueue(actor uuid, operation text, req uuid, source uuid, version bigint)
RETURNS bigint LANGUAGE plpgsql SET search_path='' AS $$
DECLARE prior bao_jobs.work; new_id bigint;
BEGIN
 PERFORM pg_advisory_xact_lock(813732,1);
 SELECT * INTO prior FROM bao_jobs.work WHERE owner_id=actor AND kind=operation AND request_id=req;
 IF FOUND THEN
  IF prior.source_id IS DISTINCT FROM source OR prior.revision IS DISTINCT FROM version THEN
   RAISE EXCEPTION 'idempotency conflict';
  END IF;
  RETURN prior.id;
 END IF;
 IF (SELECT count(*) FROM bao_jobs.work WHERE status IN ('queued','running'))>=1000
 OR (SELECT count(*) FROM bao_jobs.work WHERE owner_id=actor AND status IN ('queued','running'))>=20 THEN
  RAISE EXCEPTION 'queue full';
 END IF;
 INSERT INTO bao_jobs.work(owner_id,kind,request_id,source_id,revision) VALUES(actor,operation,req,source,version) RETURNING id INTO new_id;
 RETURN new_id;
END $$;

CREATE FUNCTION bao_jobs.claim() RETURNS SETOF bao_jobs.work LANGUAGE plpgsql SET search_path='' AS $$
DECLARE checked_at timestamptz;
BEGIN
 PERFORM pg_advisory_xact_lock(813732,2);
 checked_at := clock_timestamp();
 -- Expired external side effects need human reconciliation, never blind retries.
 UPDATE bao_jobs.work SET status=CASE WHEN kind IN ('mail','reminder') THEN 'review'
   WHEN attempts>=3 THEN 'failed' ELSE 'queued' END,
   lease_until=NULL, available_at=checked_at+interval '30 seconds', updated_at=checked_at
 WHERE status='running' AND lease_until<=checked_at;
 IF (SELECT count(*) FROM bao_jobs.work WHERE status='running')>=4 THEN RETURN; END IF;
 RETURN QUERY WITH candidate AS (
  SELECT id FROM bao_jobs.work WHERE status='queued' AND available_at<=checked_at AND attempts<3
  ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
 ) UPDATE bao_jobs.work w SET status='running', attempts=attempts+1, started_at=checked_at,
   lease_until=checked_at+interval '5 minutes', updated_at=checked_at FROM candidate c WHERE w.id=c.id RETURNING w.*;
END $$;

CREATE FUNCTION bao_jobs.finish(job bigint, attempt int, outcome text, result uuid DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE final_status text; checked_at timestamptz;
BEGIN
 IF outcome IS NULL OR outcome NOT IN ('done','retry','failed','review') THEN RAISE EXCEPTION 'bad outcome'; END IF;
 -- now() is fixed at transaction start. Check the real time after any row lock wait.
 PERFORM 1 FROM bao_jobs.work WHERE id=job AND status='running' AND attempts=attempt FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'lease expired'; END IF;
 checked_at := clock_timestamp();
 UPDATE bao_jobs.work SET
  status=CASE WHEN outcome='retry' AND kind IN ('mail','reminder') THEN 'review'
    WHEN outcome='retry' AND attempts<3 THEN 'queued'
    WHEN outcome='retry' THEN 'failed' ELSE outcome END,
  result_id=result,lease_until=NULL,updated_at=checked_at,available_at=checked_at+interval '15 seconds'*attempts
 WHERE id=job AND status='running' AND attempts=attempt AND lease_until>checked_at RETURNING status INTO final_status;
 IF NOT FOUND THEN RAISE EXCEPTION 'lease expired'; END IF;
 RETURN final_status;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA bao_jobs FROM PUBLIC;
