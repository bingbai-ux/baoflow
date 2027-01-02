-- Candidate for separate review before any shared DB application.
-- Match 034 exactly. Only the order of evaluation changes. Keep the OID,
-- signature, owner, security mode, grants, role set and policies intact.
-- The scalar subquery is local to this SQL statement, not an identity cache.
do $check$
declare body text;
begin
  select btrim(p.prosrc) into body from pg_catalog.pg_proc p
   where p.oid='public.is_staff()'::regprocedure and p.prorettype='boolean'::regtype
     and p.prosecdef and p.provolatile='s' and not p.proisstrict and not p.proleakproof
     and p.proparallel='u' and p.proargtypes=''::oidvector and p.proconfig=array['search_path=public']
     and p.prolang=(select oid from pg_catalog.pg_language where lanname='sql');
  if body is distinct from $baseline$select coalesce((select role::text from public.profiles where id = auth.uid()) in ('admin','sales'), false)$baseline$
    then raise exception 'STAFF_HELPER_REVIEW_REQUIRED'; end if;
end $check$;

create or replace function public.is_staff()
returns boolean
language sql security definer set search_path = public stable
as $$ select coalesce((select role::text from public.profiles where id = (select auth.uid())) in ('admin','sales'), false) $$;
