-- Internal, read-only triage. This is not a delivery queue. No address,
-- body, private digest, provider ID or confirmation token leaves the DB.
-- A receipt proves acceptance only. A later incoming record or chat is a
-- reason for review, never an implicit reply, approval or completion.
create function public.phase1_followup_review()
returns table(id uuid, item jsonb)
language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or public.is_staff() is not true then raise exception 'FOLLOWUP_DENIED'; end if;
  return query
  with work as (
    select t.id,t.deal_id,t.client_id,t.party,t.action,t.opened_at,t.due_at,
      t.importance='critical' as critical,'task' as kind,
      case when t.subject='order' then t.subject_id end as order_id,
      t.subject,t.subject_id,
      exists(select from bao_handoffs.tasks p where p.deal_id=t.deal_id
        and p.thread_id=t.depends_on and p.closed_at is null) as blocked
    from bao_handoffs.tasks t
    where t.party<>'us' and t.closed_at is null and t.responded_at is null
    union all
    select v.id,v.deal_id,v.client_id,'client','納品日の提案 '||v.day::text,
      v.recorded_at,v.next_at,false,'propose',null,null,null,false
    from bao_handoffs.dates v join public.deals h on h.id=v.deal_id and h.client_id=v.client_id
    where v.kind='propose' and h.archived_at is null
      and not exists(select from bao_handoffs.dates d where d.deal_id=v.deal_id
        and d.client_id=v.client_id and d.seq>v.seq)
      and bao_handoffs.arrival(v.deal_id,v.client_id)->>'actualOn' is null
  ), checked as (
    select a.*,d.deal_code,r.finished_at,
      case
        when a.client_id is distinct from d.client_id or n.id is null then 'scope'
        when a.kind='task' and not exists(select from bao_handoffs.scopes(d.id,d.client_id) g
          where g.subject=a.subject and g.id=a.subject_id) then 'scope'
        when a.blocked then 'dependent'
        when n.status='unknown' or exists(select from bao_handoffs.notices b where b.deal_id=a.deal_id
          and b.party=a.party and b.status='unknown' and b.superseded_at is null and b.confirmed_at is null)
          or exists(select from public.phase1_talk_receipts other where other.deal_id=a.deal_id
            and other.party=a.party and other.status in ('attempting','unknown')) then 'unresolved'
        when n.status='rejected' then 'rejected'
        when a.kind='propose' and a.due_at<=now() then 'expired'
        when bao_talk.has_exchange(a.deal_id,
          case when a.party in ('warehouse','carrier') then 'logistics' else a.party end,
          a.opened_at,r.communication_id) then 'activity'
        when a.party in ('warehouse','carrier') then 'manual'
        when n.status='draft' then 'initial'
        when n.status<>'accepted' or r.status is distinct from 'accepted' or r.finished_at is null
          or r.handoff_source is distinct from a.id or r.finished_at<a.opened_at or x.address_version is null or x.provider_id is null then 'scope'
        when a.party='client' and (c.id is null or r.factory_id is not null or
          x.address_version is distinct from bao_talk.address_version(d,a.party,c.id,c.name,c.email) or
          exists(select from public.factories f join public.deal_quotes q on q.factory_id=f.id
            where q.deal_id=d.id and lower(btrim(f.contact_email))=lower(btrim(c.email)))) then 'scope'
        when a.party='factory' and (f.id is null or
          x.address_version is distinct from bao_talk.address_version(d,a.party,f.id,f.factory_name,f.contact_email) or
          not exists(select from public.deal_quotes q where q.deal_id=d.id and q.factory_id=f.id) or
          exists(select from public.client_contacts b where b.client_id=d.client_id
            and lower(btrim(b.email))=lower(btrim(f.contact_email))) or
          exists(select from public.factories b join public.deal_quotes q on q.factory_id=b.id
            where q.deal_id=d.id and b.id<>f.id and lower(btrim(b.contact_email))=lower(btrim(f.contact_email)))) then 'scope'
        else 'waiting' end as reason
    from work a
    join public.deals d on d.id=a.deal_id and d.archived_at is null
    left join bao_handoffs.notices n on n.source_id=a.id and n.party=a.party and n.kind=a.kind
      and n.client_id is not distinct from d.client_id and n.deal_id=d.id
      and n.superseded_at is null and n.confirmed_at is null
    left join bao_talk.requests x on x.notice_id=n.id and x.source_id=a.id
    left join public.phase1_talk_receipts r on r.id=x.receipt_id and r.deal_id=a.deal_id and r.party=a.party
    left join public.client_contacts c on c.client_id=d.client_id and c.id=d.contact_id and a.party='client'
    left join public.factory_purchase_orders po on po.id=a.order_id and po.deal_id=d.id and po.status='ordered'
    left join public.factories f on f.id=po.factory_id and f.id=r.factory_id and a.party='factory'
  )
  select v.id,jsonb_build_object('deal',v.deal_id,'code',v.deal_code,'party',v.party,'kind',v.kind,
    'dueAt',v.due_at,'critical',v.critical,'reason',v.reason,
    'task',case when v.reason<>'scope' then v.action end,
    'acceptedAt',case when v.reason='waiting' then v.finished_at end)
    from checked v;
end
$$;
revoke all on function public.phase1_followup_review() from public,anon,authenticated;
grant execute on function public.phase1_followup_review() to authenticated;
