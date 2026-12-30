-- Candidate only. Public reply functions retain their arguments and grants.
-- Notifications are private business receipts, not a second background queue.
-- Even a direct API call returns no employee email, private deal ID or mailbox.
create table bao_spec.reply_notices (
  kind text not null check (kind in ('confirmation','offer','agreement')),
  document_id uuid not null,
  audience text not null check (audience='team' or (audience='buyer' and kind='agreement')),
  owner_id uuid,
  attempt uuid not null unique default gen_random_uuid(),
  status text not null default 'reserved' check (status in ('reserved','attempting','unknown','rejected','accepted')),
  created_at timestamptz not null default clock_timestamp(),
  started_at timestamptz,
  first_unknown_at timestamptz,
  finished_at timestamptz,
  provider_id text unique,
  primary key(kind,document_id,audience),
  check ((status='accepted')=(provider_id is not null))
);
create index phase1_unresolved_reply on bao_spec.reply_notices(created_at,kind,document_id)
 where status<>'accepted';
alter table bao_spec.reply_notices enable row level security;
revoke all on bao_spec.reply_notices from public,anon,authenticated;

-- Resolve the token in its own purpose. The caller locks the deal first,
-- including the same contact membership as the original request.
create function bao_spec.link_id(k text,t text) returns uuid
language sql stable security definer set search_path='' as $$
  select case when t ~ '^[0-9a-f]{64}$' then case k
    when 'confirmation' then (select id from public.customer_confirmations where token=t)
    when 'offer' then (select id from public.price_offers where token=t)
    when 'agreement' then (select id from public.order_agreements where token=t)
  end end
$$;

create function bao_spec.customer_reply(k text,t text,action text,choices jsonb,comment_text text,ip text,ua text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare doc uuid:=bao_spec.link_id(k,t); d public.deals; r bao_spec.link_documents;
  expected text; details jsonb:='{}'::jsonb;
begin
  if doc is null then raise exception 'このページは見つかりません';end if;
  select * into strict d from public.deals where id=(select deal_id from bao_spec.link_documents where kind=k and id=doc) for update;
  perform bao_receipt.lock_audience(d.id);
  if k='confirmation' then
    perform 1 from public.customer_confirmations where id=doc and token=t for update;
    expected:='confirmed';
  elsif k='offer' then
    if action is null or action not in ('approve','return') then raise exception '操作が不正です';end if;
    perform 1 from public.price_offers where id=doc and token=t for update;
    expected:=case when action='approve' then 'approved' else 'returned' end;
  elsif k='agreement' then
    perform 1 from public.order_agreements where id=doc and token=t for update;
    expected:='agreed';
  end if;
  if not found or not bao_spec.link_visible(k,doc) then raise exception '宛先を確認できません。担当者に最新のリンクをご確認ください';end if;
  select * into strict r from bao_spec.link_documents where kind=k and id=doc and deal_id=d.id;
  if r.status='cancelled' then raise exception 'この依頼は取り消されました。新しいメールをご確認ください';end if;
  if r.expires_at<=clock_timestamp() then raise exception 'このページは期限が切れました。担当者へご連絡ください';end if;
  if r.status=expected then return jsonb_build_object('success',true,'already',true);end if;
  if r.status<>(case when k='confirmation' then 'pending' else 'sent' end) then
    raise exception '回答の受付を終了しました。最新のリンクをご確認ください';end if;
  -- Use the existing procedure, including all pricing, approvals, notifications
  -- and the frozen-edition guards. Reserve its notices in the same transaction.
  if k='confirmation' then
    perform public.customer_confirmation_finish(doc,'link',null,ip,ua);
  elsif k='offer' then
    perform public.price_offer_finish(doc,action,'link',coalesce(choices,'{}'::jsonb),comment_text,null,ip,ua);
    select jsonb_build_object('round',o.round) into details from public.price_offers o where id=doc;
  else
    perform public.order_agreement_finish(doc,'link',null,ip,ua);
    select jsonb_build_object('invoiceNumber',a.invoice_number,'totalJpy',a.snapshot->'total_jpy')
      into details from public.order_agreements a where id=doc;
    if nullif(btrim(r.contact_email),'') is not null then
      insert into bao_spec.reply_notices(kind,document_id,audience,owner_id) values(k,doc,'buyer',d.sales_user_id);
    end if;
  end if;
  if d.sales_user_id is not null then
    insert into bao_spec.reply_notices(kind,document_id,audience,owner_id) values(k,doc,'team',d.sales_user_id);
  end if;
  return jsonb_build_object('success',true,'already',false)||details;
end $$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;

create or replace function public.confirm_customer_confirmation(p_token text,p_ip text default null,p_ua text default null)
returns jsonb language sql security definer set search_path='' as $$
  select bao_spec.customer_reply('confirmation',p_token,null,null,null,p_ip,p_ua)
$$;
create or replace function public.decide_price_offer(p_token text,p_decision text,p_choices jsonb default '{}'::jsonb,
  p_comment text default null,p_ip text default null,p_ua text default null)
returns jsonb language sql security definer set search_path='' as $$
  select bao_spec.customer_reply('offer',p_token,p_decision,p_choices,p_comment,p_ip,p_ua)
$$;
create or replace function public.agree_order_agreement(p_token text,p_ip text default null,p_ua text default null)
returns jsonb language sql security definer set search_path='' as $$
  select bao_spec.customer_reply('agreement',p_token,null,null,null,p_ip,p_ua)
$$;

-- Addresses are derived here. A browser cannot supply an address or claim a
-- receipt. A transferred case, changed contact, uncertain result, or missing
-- permission blocks dispatch, but not a successful customer decision.
create function public.phase1_claim_reply_notice(p_kind text,p_token text,p_audience text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare doc uuid; r bao_spec.link_documents; d public.deals; n bao_spec.reply_notices;
  mailbox text; details jsonb:='{}'::jsonb;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'REPLY_DENIED' using errcode='42501';end if;
  doc:=bao_spec.link_id(p_kind,p_token);
  if doc is null then return jsonb_build_object('claimed',false);end if;
  select * into strict d from public.deals where id=(select deal_id from bao_spec.link_documents where kind=p_kind and id=doc) for update;
  perform bao_receipt.lock_audience(d.id);
  select * into strict r from bao_spec.link_documents where kind=p_kind and id=doc and deal_id=d.id;
  select * into n from bao_spec.reply_notices where kind=p_kind and document_id=doc and audience=p_audience for update;
  if not found or n.status<>'reserved' or r.via is distinct from 'link' or r.expires_at<=clock_timestamp()
     or r.status not in ('confirmed','approved','returned','agreed') or not bao_spec.link_visible(p_kind,doc)
     then return jsonb_build_object('claimed',false);end if;
  if p_audience='team' then
    select email into mailbox from public.profiles where id=n.owner_id and id=d.sales_user_id
      and role::text in ('admin','sales') and updated_at<=n.created_at for share;
  elsif p_audience='buyer' and p_kind='agreement' then mailbox:=r.contact_email;
  end if;
  if nullif(btrim(mailbox),'') is null then return jsonb_build_object('claimed',false);end if;
  if p_kind='offer' then
    select jsonb_build_object('round',o.round,'reason',o.return_comment) into details from public.price_offers o where id=doc;
  elsif p_kind='agreement' then
    select jsonb_build_object('invoiceNumber',a.invoice_number,'totalJpy',a.snapshot->'total_jpy')
      into details from public.order_agreements a where id=doc;
  end if;
  update bao_spec.reply_notices set status='attempting',started_at=clock_timestamp() where attempt=n.attempt;
  return jsonb_build_object('claimed',true,'attempt',n.attempt,'to',btrim(mailbox),'dealId',d.id,
      'name',r.contact_name,'client',d.client_name_text,'deal',coalesce(d.deal_name,d.deal_code),'status',r.status)||details;
end $$;

create function public.phase1_finish_reply_notice(p_attempt uuid,p_status text,p_provider text)
returns boolean language plpgsql security definer set search_path='' as $$
declare n bao_spec.reply_notices;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'REPLY_DENIED' using errcode='42501';end if;
  if p_status is null or p_status not in ('accepted','rejected','unknown') or
    (p_status='accepted' and (p_provider is null or p_provider !~ '^[A-Za-z0-9_.:-]{1,255}$')) or
    (p_status<>'accepted' and p_provider is not null) then return false;end if;
  select * into n from bao_spec.reply_notices where attempt=p_attempt for update;
  if not found then return false;end if;
  if n.status=p_status then return n.provider_id is not distinct from p_provider;end if;
  if n.status<>'attempting' and not (n.status='unknown' and p_status='accepted') then return false;end if;
  update bao_spec.reply_notices set status=p_status,provider_id=p_provider,finished_at=clock_timestamp(),
    first_unknown_at=case when p_status='unknown' then clock_timestamp() else first_unknown_at end where attempt=p_attempt;
  return true;
end $$;
revoke all on function public.phase1_claim_reply_notice(text,text,text),public.phase1_finish_reply_notice(uuid,text,text) from public,anon,authenticated;
grant execute on function public.phase1_claim_reply_notice(text,text,text),public.phase1_finish_reply_notice(uuid,text,text) to service_role;

create function public.phase1_reply_delivery_review()
returns table(kind text,ref uuid,deal_id uuid,status text,created_at timestamptz,created_by uuid)
language sql stable security definer set search_path='' as $$
  select case when n.audience='buyer' then 'agreement_buyer' else n.kind||'_reply' end,n.document_id,r.deal_id,
         n.status,n.created_at,n.owner_id
    from bao_spec.reply_notices n join bao_spec.link_documents r on r.kind=n.kind and r.id=n.document_id
   where n.status<>'accepted' and auth.uid() is not null and coalesce(public.is_staff(),false)
$$;
revoke all on function public.phase1_reply_delivery_review() from public,anon;
grant execute on function public.phase1_reply_delivery_review() to authenticated;
