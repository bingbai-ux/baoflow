-- Additive candidate. Middleware still verifies the user with Auth on every
-- protected request. Inside the page read the principal again from the DB's
-- verified JWT plus the current, RLS-checked profile, not an HTTP header.
-- No inputs, no other users' records, no shared cache and no granted writes.
create function public.phase1_page_actor() returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'id',p.id,'role',p.role::text,
    'label',case when p.role::text in ('factory','logistics') then coalesce(nullif(p.display_name,''),p.email) end,
    'factoryId',case when p.role::text='factory' then p.factory_id end
  )
  from public.profiles p
  where p.id=(select auth.uid()) and p.role::text in ('admin','sales','factory','client','logistics')
$$;
revoke all on function public.phase1_page_actor() from public,anon,authenticated;
grant execute on function public.phase1_page_actor() to authenticated;
