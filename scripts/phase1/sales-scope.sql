-- #9 isolated additive candidate. Install only after the private command and
-- lead evidence migrations. No table, service credential or end-user grant.
-- The same concrete company and recipient keys participate on BOTH sides.
-- A stop on another lead is therefore ordered against a positive decision.
create function bao_evidence.sales_keys(companies uuid[], contacts text[], person text,
                                       writer boolean) returns void
language plpgsql set search_path='' as $$
declare k bigint;
begin
  for k in
    select distinct hashtextextended('bao/sales/'||v,0) from (
      select 'company/'||unnest(companies)::text v
      union all select 'recipient/'||unnest(contacts)
      union all select 'person/'||person
    ) keys where v is not null order by 1
  loop
    if writer then
      perform pg_advisory_xact_lock(k);
    elsif not pg_try_advisory_xact_lock_shared(k) then
      raise exception 'sales permission changing' using errcode='55P03';
    end if;
  end loop;
end $$;

-- Hold the matching keys through commit. Includes releases of earlier holds
-- and an unlinked stopped lead that is associated with a company later.
create function bao_evidence.order_sales_changes() returns trigger
language plpgsql security definer set search_path='' as $$
declare prior bao_evidence.entries;
begin
  if tg_table_name='sales_leads' then
    perform bao_evidence.sales_keys(array[old.client_id,new.client_id],null,null,true);
  else
    select * into prior from bao_evidence.entries
      where lead_id=new.lead_id and revision=new.revision-1;
    if new.stopped or prior.stopped then
      perform bao_evidence.sales_keys(array[new.client_id,prior.client_id],
        new.contact_keys||prior.contact_keys,coalesce(new.data->>'contact_id',prior.data->>'contact_id'),true);
    end if;
  end if;
  return new;
end $$;
create trigger sales_order_evidence before insert on bao_evidence.entries
  for each row execute function bao_evidence.order_sales_changes();
create trigger sales_order_binding before update of client_id on public.sales_leads
  for each row when (old.client_id is distinct from new.client_id)
  execute function bao_evidence.order_sales_changes();

-- Check the submitted assignment against the current case once, then keep
-- every mutable input stable to the end of the enclosing owner transaction.
-- After the key lock a separate command takes a fresh READ COMMITTED view.
create function bao_evidence.pin_sales_scope(a jsonb) returns uuid
language plpgsql set search_path='' as $$
declare
  req uuid:=(a->>'requestId')::uuid;
  seller uuid:=(a->>'ownerId')::uuid;
  reviewer uuid:=(a->>'reviewerId')::uuid;
  t jsonb:=a->'target';
  l public.sales_leads;
  d public.deals;
  c public.client_contacts;
  e bao_evidence.entries;
  initial uuid;
  canonical jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed' or req is null
      or auth.uid() is null or seller is null or reviewer is null or seller=reviewer
      or auth.uid() not in (seller,reviewer) then
    raise exception 'sales assignment unavailable' using errcode='42501';
  end if;
  select * into strict d from public.deals where id=(t->>'dealId')::uuid
    and sales_user_id=seller and archived_at is null for share nowait;
  select * into strict l from public.sales_leads where id=(t#>>'{lead,leadId}')::uuid
    and client_id=d.client_id and owner_id=seller and not retired and lost_reason is null for update nowait;
  select * into strict c from public.client_contacts where id=d.contact_id
    and client_id=l.client_id for share nowait;
  perform 1 from public.profiles p, public.profiles r where p.id=seller and p.role='sales'
    and r.id=reviewer and r.role='admin' for share of p,r nowait;
  if not found then raise exception 'independent review required'; end if;
  select o.request_id into strict initial from public.sales_lead_deals b
    join public.sales_lead_events o on o.lead_id=b.lead_id and o.version=1
      and o.action='open' and o.actor_id=l.created_by and o.created_at=l.created_at
    join public.sales_lead_events p on p.lead_id=b.lead_id and p.action='project'
      and p.deal_id=b.deal_id and p.created_at=b.linked_at and p.actor_id=b.linked_by
      and p.version<=l.version
    where b.deal_id=d.id and b.lead_id=l.id for share of b,o,p nowait;
  select * into strict e from bao_evidence.entries where lead_id=l.id
    order by revision desc limit 1 for share nowait;
  canonical:=jsonb_build_object('requestId',req,'ownerId',seller,'reviewerId',reviewer,
    'target',jsonb_build_object('requestId',initial,'dealId',d.id,'evidenceVersion',e.revision,
      'lead',jsonb_build_object('leadId',l.id,'version',l.version,'clientId',l.client_id,'contactId',c.id)));
  if req=initial or canonical is distinct from a or e.client_id is distinct from l.client_id
     or e.stopped or e.data->>'contact_id' is distinct from c.id::text then
    raise exception 'sales scope changed';
  end if;
  if e.data->>'brand_id' is not null then
    perform 1 from public.brands where id=(e.data->>'brand_id')::uuid and client_id=l.client_id for share nowait;
    if not found then raise exception 'sales evidence changed'; end if;
  end if;
  if e.data->>'address_id' is not null then
    perform 1 from public.client_addresses where id=(e.data->>'address_id')::uuid and client_id=l.client_id for share nowait;
    if not found then raise exception 'sales evidence changed'; end if;
  end if;
  perform bao_evidence.sales_keys(array[l.client_id],bao_evidence.contact_keys(c),c.id::text,false);
  if public.phase1_lead_growth(l.id,l.client_id,c.id) is distinct from 'allowed' then
    raise exception 'sales permission unavailable' using errcode='42501';
  end if;
  return req;
end $$;

-- One private command, accepted by the independent administrator before
-- admission. The immutable payload identifies this assignment. Registration,
-- first handoff and invalidation are marked on that same command.
create unique index sales_assignment_once
  on bao_spec.commands ((payload#>>'{target,lead,leadId}'),(payload#>>'{target,lead,version}'))
  where action='sales.assignment'
    and (result->>'revokedAt' is null or result->>'registeredAt' is not null);
create index sales_assignment_case on bao_spec.commands(deal_id)
  where action='sales.assignment';

create function bao_evidence.assign_sales(a jsonb) returns uuid
language plpgsql set search_path='' as $$
declare req uuid; prior bao_spec.commands;
begin
  if auth.uid() is distinct from (a->>'reviewerId')::uuid then
    raise exception 'independent assignment required' using errcode='42501';
  end if;
  req:=bao_evidence.pin_sales_scope(a);
  -- Re-consent after a stop adds an evidence revision, not a lead version.
  -- Supersede only an unregistered grant. An existing ticket always wins.
  update bao_spec.commands set result=jsonb_build_object('revokedAt',clock_timestamp(),
      'reason','superseded-evidence') where action='sales.assignment' and result is null
    and payload#>>'{target,lead,leadId}'=a#>>'{target,lead,leadId}'
    and payload#>>'{target,lead,version}'=a#>>'{target,lead,version}'
    and (payload#>>'{target,evidenceVersion}')::int < (a#>>'{target,evidenceVersion}')::int;
  insert into bao_spec.commands(id,actor,action,deal_id,payload)
    values(req,auth.uid(),'sales.assignment',(a#>>'{target,dealId}')::uuid,a)
    on conflict(id) do nothing;
  select * into strict prior from bao_spec.commands where id=req
    and action='sales.assignment' and actor=auth.uid() and payload=a
    and (result->>'revokedAt') is null for share nowait;
  return prior.id;
end $$;

-- An actor or company that is changed back later cannot revive an old grant.
create function bao_evidence.close_sales_assignment() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  update bao_spec.commands set result=coalesce(result,'{}'::jsonb)||
      jsonb_build_object('revokedAt',clock_timestamp())
    where action='sales.assignment' and result->>'revokedAt' is null and
      case tg_table_name
        when 'profiles' then old.id::text in (payload->>'reviewerId',payload->>'ownerId')
        when 'deals' then deal_id=old.id
        when 'sales_leads' then payload#>>'{target,lead,leadId}'=old.id::text
        when 'client_contacts' then payload#>>'{target,lead,contactId}'=old.id::text
      end;
  return new;
end $$;
create trigger sales_close_owner after update of owner_id,client_id on public.sales_leads
  for each row when ((old.owner_id,old.client_id) is distinct from (new.owner_id,new.client_id))
  execute function bao_evidence.close_sales_assignment();
create trigger sales_close_recipient after update of client_id,name,email,phone on public.client_contacts
  for each row when ((old.client_id,old.name,old.email,old.phone) is distinct from
                     (new.client_id,new.name,new.email,new.phone))
  execute function bao_evidence.close_sales_assignment();
create trigger sales_close_role after update of role on public.profiles
  for each row when (old.role is distinct from new.role)
  execute function bao_evidence.close_sales_assignment();
create trigger sales_close_case after update of sales_user_id,client_id,contact_id,archived_at on public.deals
  for each row when ((old.sales_user_id,old.client_id,old.contact_id,old.archived_at) is distinct from
                     (new.sales_user_id,new.client_id,new.contact_id,new.archived_at))
  execute function bao_evidence.close_sales_assignment();

revoke all on function bao_evidence.sales_keys(uuid[],text[],text,boolean),
  bao_evidence.order_sales_changes(),bao_evidence.pin_sales_scope(jsonb),
  bao_evidence.assign_sales(jsonb),bao_evidence.close_sales_assignment()
  from public,anon,authenticated;
