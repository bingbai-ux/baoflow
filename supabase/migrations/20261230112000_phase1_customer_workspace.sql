-- One request for the initial customer view, still subject to every RLS
-- policy. No customer/actor arguments, privileged session, or shared cache.
-- A row per visible entity lets PostgREST count and page large accounts.
create function public.phase1_customer_workspace(p_dates boolean default false)
returns table(id text,company_id uuid,section text,ordinal bigint,payload jsonb)
language plpgsql stable security invoker set search_path='' as $$
declare
  actor uuid:=auth.uid(); profile_id uuid; profile_role text;
  company uuid; actor_label text; company_label text;
  cases jsonb:='[]'; dates jsonb:='{}'; mode text:='separate';
begin
  -- Check the live role and the verified principal in this same snapshot.
  -- The protected route still requires the middleware Auth check.
  select p.id,p.role::text,p.client_id,coalesce(nullif(p.display_name,''),p.email)
    into profile_id,profile_role,company,actor_label from public.profiles p where p.id=actor and p.role::text='client';
  if not found then raise exception 'PORTAL_DENIED'; end if;
  if company is not null then
    select coalesce(nullif(c.short_name,''),c.company_name) into company_label from public.clients c where c.id=company;
    if not found then raise exception 'PORTAL_COMPANY_UNAVAILABLE'; end if;
    cases:=public.portal_my_deals();
    if cases is null or jsonb_typeof(cases)<>'array' then raise exception 'PORTAL_CASES_UNAVAILABLE'; end if;
  end if;
  -- Only the first page needs the calendar. Respect the existing 200-ID
  -- boundary. Large accounts retain the bounded, independently checked RPC.
  if p_dates and jsonb_array_length(cases)<=200 then
    mode:='inline';
    if jsonb_array_length(cases)>0 then
      begin
        dates:=public.phase1_customer_dates(array(
          select (d.v->>'id')::uuid from jsonb_array_elements(cases) d(v)
        ));
      exception
        when insufficient_privilege or invalid_authorization_specification or raise_exception then raise;
        when others then
          -- Never convert a failed calendar into an empty successful one.
          mode:='unavailable'; dates:=null;
      end;
    end if;
  end if;
  return query select 'account'::text,company,'account'::text,0::bigint,
    jsonb_build_object('id',actor,'profileId',profile_id,'role',profile_role,'label',actor_label,'company',company_label,
      'dateMode',mode,'dates',dates,
      -- The first page already has the authorized customer and all deal
      -- identities. Reuse the shipment queue's proof and receipt rules.
      'orders',case when p_dates and company is not null and jsonb_array_length(cases)>0
        then public.phase1_shipping_queue('client',null) else '[]'::jsonb end);
  if company is null then return; end if;
  return query
    select 'deal:'||(d.v->>'id'),company,'deal'::text,d.n,d.v||jsonb_build_object('document',a.instruction)
      from jsonb_array_elements(cases) with ordinality d(v,n)
      left join (
        -- The home screen carries only a pointer and a public state.
        -- A new unanswered quote outranks a prior payment or correction.
        select distinct on (p.deal_id) p.deal_id,
          jsonb_build_object('id',p.id,'deal',p.deal_id,'stage',p.stage) as instruction
        from public.phase1_customer_documents(true) p where p.company_id=company and p.status='active'
        order by p.deal_id,case p.stage when 'reply' then 0 when 'pending' then 1 when 'invoice' then 2
          when 'revision' then 3 when 'hold' then 4 when 'settled' then 5 else 6 end,p.created_at desc,p.id
      ) a on a.deal_id::text=d.v->>'id'
    union all
    select 'stock:'||i.id,company,'stock',row_number() over(order by i.updated_at desc,i.id),
      jsonb_build_object('id',i.id,'item_name',i.item_name,'item_code',i.item_code,'unit',i.unit,
        'quantity_on_hand',i.quantity_on_hand,'reserved_quantity',coalesce(holds.q,0),
        'cartons_on_hand',i.cartons_on_hand,'cartons_verified',i.cartons_verified,'thumbnail_url',i.thumbnail_url,
        'warehouse_name',i.warehouse_name,'location_note',i.location_note)
      from public.inventory_items i left join (
        select line.item_id,sum(line.quantity) as q from public.shipment_requests header
          join public.shipment_request_items line on line.request_id=header.id
          where header.client_id=company and header.status='confirmed' group by line.item_id
      ) holds on holds.item_id=i.id where i.client_id=company
    union all
    select 'arrival:'||s.id,company,'arrival',row_number() over(order by s.created_at desc,s.id),
      jsonb_build_object('id',s.id,'deal_id',s.deal_id,'shipment_no',s.shipment_no,
        'tracking_number',s.tracking_number,'eta_date',s.eta_date,'lines',coalesce((
          select jsonb_agg(jsonb_build_object('item_name',l.item_name,'expected_quantity',l.expected_quantity,'quantity_unit',l.quantity_unit) order by l.id)
          from public.inbound_shipment_items l where l.shipment_id=s.id),'[]'::jsonb))
      from public.inbound_shipments s where s.client_id=company and s.status='in_transit'
    union all
    select 'request:'||r.id,company,'request',row_number() over(order by r.created_at desc,r.id),
      jsonb_build_object('id',r.id,'request_no',r.request_no,'destination_name',r.destination_name,
        'status',r.status,'created_at',r.created_at,'desired_date',r.desired_date,'items',coalesce((
          select jsonb_agg(jsonb_build_object('quantity',l.quantity,'item',jsonb_build_object('item_name',i.item_name,'unit',i.unit)) order by l.id)
          from public.shipment_request_items l join public.inventory_items i on i.id=l.item_id and i.client_id=company
          where l.request_id=r.id),'[]'::jsonb))
      from public.shipment_requests r where r.client_id=company
    union all
    select 'sent:'||t.id,company,'sent',row_number() over(order by t.occurred_on desc,t.created_at desc,t.id),
      jsonb_build_object('id',t.id,'item_id',t.item_id,'quantity_delta',t.quantity_delta,
        'occurred_on',t.occurred_on,'destination',t.destination,'note',t.note,'created_at',t.created_at,
        'item',jsonb_build_object('item_name',i.item_name,'unit',i.unit,'client_id',company))
      from public.inventory_transactions t join public.inventory_items i on i.id=t.item_id and i.client_id=company
      where t.tx_type='outbound';
end $$;
revoke all on function public.phase1_customer_workspace(boolean) from public,anon,authenticated;
grant execute on function public.phase1_customer_workspace(boolean) to authenticated;
