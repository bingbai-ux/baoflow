-- Candidate only. A previous association on profiles is not an entitlement.
-- 034 / 036 have callers which rely on these helpers without checking role.
-- Preserve the UUID lookup interface, function identities, mode, grants, all
-- profile and transaction rows. Do not replace locally customized definitions.
do $check$
declare routine record; body text;
begin
  for routine in select * from (values
    ('public.my_client_id()'::regprocedure,'select client_id from public.profiles where id = auth.uid()'),
    ('public.my_factory_id()'::regprocedure,'select factory_id from public.profiles where id = auth.uid()')
  ) as expected(oid,definition) loop
    select btrim(p.prosrc) into body from pg_catalog.pg_proc p
      where p.oid=routine.oid and p.prorettype='uuid'::regtype and not p.proretset
        and p.prosecdef and p.provolatile='s' and not p.proisstrict and not p.proleakproof
        and p.proparallel='u' and p.proargtypes=''::oidvector and p.proconfig=array['search_path=public']
        and p.prolang=(select oid from pg_catalog.pg_language where lanname='sql');
    if body is distinct from routine.definition then raise exception 'MEMBERSHIP_REVIEW_REQUIRED'; end if;
  end loop;
end $check$;

create or replace function public.my_client_id()
returns uuid language sql security definer set search_path = public stable
as $$ select client_id from public.profiles where id = (select auth.uid()) and role::text='client' $$;

create or replace function public.my_factory_id()
returns uuid language sql security definer set search_path = public stable
as $$ select factory_id from public.profiles where id = (select auth.uid()) and role::text='factory' $$;
