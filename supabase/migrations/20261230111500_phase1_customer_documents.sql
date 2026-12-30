-- Current action comes from the same live check as the signed-in detail
-- page. No link tokens, bank references, internal comments, or line items.
create function public.phase1_customer_documents(p_active_only boolean default false)
returns table(id uuid,company_id uuid,deal_id uuid,document_type text,status text,created_at timestamptz,
  title text,number text,total text,due text,stage text)
language plpgsql stable security invoker set search_path='' as $$
declare company uuid;
begin
  select pr.client_id into company from public.profiles pr where pr.id=auth.uid() and pr.role::text='client';
  if company is null or p_active_only is null then raise exception 'PORTAL_DENIED'; end if;
  return query
    with visible as materialized (
      select p.id,p.client_id,p.deal_id,p.document_type,p.status,p.created_at,
        p.snapshot->>'deal_name' as title,p.snapshot->>'number' as number,
        p.snapshot->>'total' as total,p.snapshot->>'due_date' as due,
        case when p.status='active' then public.client_finance_context(p.id,null) end as live
      from public.client_document_packets p
      where p.client_id=company and (not p_active_only or p.status='active')
    )
    select v.id,v.client_id,v.deal_id,v.document_type,v.status,v.created_at,v.title,v.number,v.total,v.due,
      case
        when v.status<>'active' then 'history'
        when v.live->>'packet_id' is distinct from v.id::text or v.live->'current_price' is distinct from 'true'::jsonb then 'hold'
        when v.document_type='quotation' then case
          when v.live->>'decision'='approved' then 'approved'
          when v.live->>'decision'='revision_requested' then 'revision'
          when v.live->'decision'='null'::jsonb then 'reply'
          else 'hold' end
        when v.document_type='invoice' then case
          when v.live->'paid_in_full'='true'::jsonb then 'settled'
          when exists(select from jsonb_array_elements(v.live->'reports') r where r->>'status'='pending') then 'pending'
          when v.live->'paid_in_full'='false'::jsonb and jsonb_typeof(v.live->'reports')='array' then 'invoice'
          else 'hold' end
        else 'hold' end
    from visible v;
end $$;
revoke all on function public.phase1_customer_documents(boolean) from public,anon,authenticated;
grant execute on function public.phase1_customer_documents(boolean) to authenticated;
