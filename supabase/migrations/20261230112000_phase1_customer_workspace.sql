-- One request for the initial customer view, still subject to every RLS
-- policy. No customer/actor arguments, privileged session, or shared cache.
-- A row per visible entity lets PostgREST count and page large accounts.
create function public.phase1_customer_workspace()
returns table(id text,company_id uuid,section text,ordinal bigint,payload jsonb)
language plpgsql stable security invoker set search_path='' as $$
declare
  actor uuid:=auth.uid(); company uuid; actor_label text; company_label text;
begin
  select p.client_id,coalesce(nullif(p.display_name,''),p.email)
    into company,actor_label from public.profiles p where p.id=actor and p.role::text='client';
  if not found then raise exception 'PORTAL_DENIED'; end if;
  if company is not null then
    select coalesce(nullif(c.short_name,''),c.company_name) into company_label from public.clients c where c.id=company;
    if not found then raise exception 'PORTAL_COMPANY_UNAVAILABLE'; end if;
  end if;
  return query select 'account'::text,company,'account'::text,0::bigint,
    jsonb_build_object('id',actor,'label',actor_label,'company',company_label);
  if company is null then return; end if;
  return query
    select 'deal:'||(d.v->>'id'),company,'deal'::text,d.n,d.v
      from jsonb_array_elements(public.portal_my_deals()) with ordinality d(v,n)
    union all
    select 'stock:'||i.id,company,'stock',row_number() over(order by i.updated_at desc,i.id),
      jsonb_build_object('id',i.id,'item_name',i.item_name,'item_code',i.item_code,'unit',i.unit,
        'quantity_on_hand',i.quantity_on_hand,'cartons_on_hand',i.cartons_on_hand,'thumbnail_url',i.thumbnail_url,
        'warehouse_name',i.warehouse_name,'location_note',i.location_note)
      from public.inventory_items i where i.client_id=company
    union all
    select 'arrival:'||s.id,company,'arrival',row_number() over(order by s.created_at desc,s.id),
      jsonb_build_object('id',s.id,'deal_id',s.deal_id,'shipment_no',s.shipment_no,
        'tracking_number',s.tracking_number,'eta_date',s.eta_date,'lines',coalesce((
          select jsonb_agg(jsonb_build_object('item_name',l.item_name,'expected_quantity',l.expected_quantity) order by l.id)
          from public.inbound_shipment_items l where l.shipment_id=s.id),'[]'::jsonb))
      from public.inbound_shipments s where s.client_id=company and s.status='in_transit'
    union all
    select 'request:'||r.id,company,'request',row_number() over(order by r.created_at desc,r.id),
      jsonb_build_object('id',r.id,'request_no',r.request_no,'destination_name',r.destination_name,
        'status',r.status,'created_at',r.created_at,'desired_date',r.desired_date,'items',coalesce((
          select jsonb_agg(jsonb_build_object('quantity',l.quantity,'item',jsonb_build_object('item_name',i.item_name)) order by l.id)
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
revoke all on function public.phase1_customer_workspace() from public,anon,authenticated;
grant execute on function public.phase1_customer_workspace() to authenticated;
