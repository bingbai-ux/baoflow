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
 with originals(kind,ref,deal_id,number,inactive,outcome,sent,actor) as (
   select 'confirmation',id,deal_id,null::text,status='cancelled',send_status,coalesce(sent_at,created_at),created_by
     from public.customer_confirmations where send_status is distinct from 'accepted'
   union all
   select 'offer',id,deal_id,'第'||round||'回',status='cancelled',send_status,coalesce(sent_at,created_at),created_by
     from public.price_offers where send_status is distinct from 'accepted'
   union all
   select 'agreement',id,deal_id,invoice_number,status='cancelled',send_status,coalesce(sent_at,created_at),created_by
     from public.order_agreements where send_status is distinct from 'accepted'
   union all
   select 'receipt',id,deal_id,delivery_note_number,status='cancelled',send_status,coalesce(sent_at,created_at),created_by
     from public.deal_receipts where send_status is distinct from 'accepted'
 ), links as materialized (
   select s.kind,s.ref,s.deal_id,s.number,s.inactive,coalesce(s.outcome,'reserved') state,
          coalesce(l.started_at,s.sent) started,coalesce(l.created_by,s.actor) actor
     from originals s left join public.phase1_link_attempts l on l.kind=s.kind and l.record_id=s.ref
    where s.outcome in ('unknown','rejected') or l.record_id is not null
   union all
   -- The delivery-note receipt is distinct from the initial confirmation link.
   -- Resolved when invoked, after 20261231093000 has been installed.
   select 'delivery_note',m.receipt_id,m.deal_id,r.delivery_note_number,r.status='cancelled',
          m.status,m.created_at,m.created_by
     from public.phase1_receipt_delivery_review() m
       join public.deal_receipts r on r.id=m.receipt_id and r.deal_id=m.deal_id
     where m.status<>'accepted'
   union all
   -- Separate team and buyer acknowledgements from original invitations.
   select m.kind,m.ref,m.deal_id,null::text,false,m.status,m.created_at,m.created_by
     from public.phase1_reply_delivery_review() m
   union all
   select 'dispatch',deal_id,deal_id,null::text,false,notify_status,notified_at,null::uuid
     from public.deal_shipments where notify_status in ('unknown','rejected') and notified_at is not null
   union all
   -- The existing request policy only exposes a staff member's own explicit resends.
   select 'resend',a.id,c.deal_id,doc.document_number,c.status in ('cancelled','superseded'),
          coalesce(f.result->>'status','reserved'),a.created_at,a.created_by
     from public.client_finance_requests a
     join public.client_document_packets c on c.id::text=a.payload->>'packet_id'
     left join public.documents doc on doc.id=c.document_id
     left join public.client_finance_requests f on f.operation='finish_document_resend'
       and f.payload->>'attempt_id'=a.id::text and f.created_by=a.created_by
    where a.operation='reserve_document_resend' and a.created_by=auth.uid()
      and (f.result->>'status') is distinct from 'accepted'
 ), attempts(kind,ref,state,started,actor) as materialized (
   select kind,ref,state,started,actor from links
   union all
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
        when 'shipping' then o.order_no else coalesce(l.number,doc.document_number) end,
     'inactive',coalesce(l.inactive,c.status in ('cancelled','superseded') or s.status='cancelled',false),
     'talkFactory',tr.factory_id,
     'storageDocument',case when a.kind='storage' then doc.id end,
     'orderId',o.id,'planId',case when o.id is not null then sp.id end
   ) as item
   from picked a
   left join links l on l.kind=a.kind and l.ref=a.ref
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
   left join public.deals d on d.id=coalesce(q.deal_id,s.deal_id,c.deal_id,sp.deal_id,tr.deal_id,l.deal_id)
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
