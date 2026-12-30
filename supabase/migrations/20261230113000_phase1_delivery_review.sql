-- Read-only review of the original dispatch ledgers. An unconfirmed provider
-- outcome is not permission to send again. Handoff drafts were never sent.
-- No privileged reader, address, payload, token, provider ID or attempt ID.
create index phase1_review_quote on public.rfq_email_receipts(started_at,invitation_id) where status<>'accepted';
create index phase1_review_sample on public.sample_mail_receipts(created_at,invoice_id) where status<>'accepted';
create index phase1_review_terms on public.client_document_mail_receipts(created_at,packet_id) where status<>'accepted';
create index phase1_review_warehouse on public.document_email_receipts(started_at,document_id) where status<>'accepted';
create index phase1_review_shipping on public.shipment_mail_receipts(created_at,id) where status<>'accepted';

create function public.phase1_delivery_review(p_filter text,p_offset integer)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then
   raise exception 'STAFF_REVIEW_DENIED' using errcode='42501';
 end if;
 if p_filter is null or p_filter not in ('all','unknown','rejected','pending')
   or p_offset is null or p_offset<0 or p_offset%25<>0 then
   raise exception 'STAFF_REVIEW_FILTER';
 end if;
 with attempts(kind,ref,state,started,actor) as materialized (
   select 'talk',id,status,created_at,created_by from public.phase1_talk_receipts where status<>'accepted'
   union all
   select 'rfq',invitation_id,status,started_at,actor_id from public.rfq_email_receipts where status<>'accepted'
   union all
   select 'sample',invoice_id,status,created_at,created_by from public.sample_mail_receipts where status<>'accepted'
   union all
   select 'terms',packet_id,status,created_at,created_by from public.client_document_mail_receipts where status<>'accepted'
   union all
   select 'storage',document_id,status,started_at,actor_id from public.document_email_receipts where status<>'accepted'
   union all
   select 'shipping',id,status,created_at,created_by from public.shipment_mail_receipts where status<>'accepted'
 ), picked as (
   select *, case state when 'unknown' then 1 when 'rejected' then 2 else 3 end as priority
   from attempts where p_filter='all' or state=p_filter or p_filter='pending' and state in ('attempting','reserved')
   order by priority,started,kind,ref limit 25 offset p_offset
 ), items as (
   select a.priority,a.started,a.kind,a.ref,jsonb_build_object(
     'kind',case when a.kind='terms' then coalesce(c.document_type,'terms') else a.kind end,
     'status',a.state,'started',a.started,'owner',case when p.display_name not like '%@%' then nullif(btrim(p.display_name),'') end,
     'dealId',d.id,'code',d.deal_code,'archived',d.archived_at is not null,
     'number',case a.kind when 'rfq' then q.rfq_number when 'sample' then s.document_number
        when 'shipping' then o.order_no else doc.document_number end,
     'inactive',coalesce(c.status in ('cancelled','superseded') or s.status='cancelled',false),
     'talkFactory',tr.factory_id,
     'storageDocument',case when a.kind='storage' then doc.id end,
     'orderId',o.id,'planId',case when o.id is not null then sp.id end
   ) as item
   from picked a
   left join public.profiles p on p.id=a.actor
   left join public.phase1_talk_receipts tr on a.kind='talk' and tr.id=a.ref
   left join public.rfq_factory_invitations i on a.kind='rfq' and i.id=a.ref
   left join public.rfq_requests q on q.id=i.rfq_id
   left join public.sample_invoices s on a.kind='sample' and s.id=a.ref
   left join public.client_document_packets c on a.kind='terms' and c.id=a.ref
   left join public.documents doc on doc.id=case when a.kind='storage' then a.ref else c.document_id end
   left join public.shipment_mail_receipts sr on a.kind='shipping' and sr.id=a.ref
   left join public.shipment_plans sp on sp.id=sr.plan_id
   left join public.factory_purchase_orders o on o.id=sp.order_id and o.deal_id=sp.deal_id
   left join public.deals d on d.id=coalesce(q.deal_id,s.deal_id,c.deal_id,sp.deal_id,tr.deal_id)
 )
 select jsonb_build_object(
   'asOf',statement_timestamp(),
   'counts',jsonb_build_object('all',count(*),'unknown',count(*) filter(where state='unknown'),
     'rejected',count(*) filter(where state='rejected'),'pending',count(*) filter(where state in ('attempting','reserved'))),
   'rows',coalesce((select jsonb_agg(item order by priority,started,kind,ref) from items),'[]'::jsonb)
 ) into result from attempts;
 return result;
end $$;
revoke all on function public.phase1_delivery_review(text,integer) from public,anon,authenticated;
grant execute on function public.phase1_delivery_review(text,integer) to authenticated;
