-- All customer-visible specifications, in stable order, without supplier terms.
create function bao_spec.snapshot(d uuid) returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'schema_version',2,'revision',coalesce(h.revision,a.id),'deal_code',a.deal_code,'deal_name',a.deal_name,
    'client_name',a.client_name_text,'brand',a.brand_text,'desired_delivery_date',coalesce((
      select c.snapshot->'desired_delivery_date' from public.order_agreements g join public.customer_confirmations c
      on c.deal_id=g.deal_id and c.status='confirmed' and c.snapshot->>'revision'=g.snapshot->>'revision'
      where g.deal_id=a.id and g.status='agreed' and g.snapshot->>'settlement'='portal'
      order by g.seq desc,c.created_at desc limit 1),to_jsonb(a.desired_delivery_date)),
    'items',coalesce((select jsonb_agg(
      bao_spec.attributes(v)||jsonb_build_object(
         'name',p.description,'variant_id',v.id,'spec_revision',coalesce(v.spec_revision,v.id),'diagram',bao_spec.diagram(v.id,v.spec_revision),'product_no',p.product_no,'quantity_unit',coalesce(v.quantity_unit,'個'),
         'quantities',bao_spec.candidates(v),'shipping_mode',p.shipping_mode,'sample_required',p.sample_required,
         'food_inspection_required',p.food_inspection_required,'category_note',p.category_note,
         'notes',nullif(concat_ws(' / ',p.category_note,v.material_note,v.print_note,v.accessories_note,v.size_note),''),
         'memo',p.product_memo)
       order by p.sort_order nulls last,p.product_no,p.id,v.variant_order,v.created_at,v.id)
       from public.deal_products p left join public.deal_product_variants v on v.product_id=p.id where p.deal_id=a.id),'[]')
  ) from public.deals a left join bao_spec.heads h on h.deal_id=a.id where a.id=d
$$;
create function bao_spec.recipient(d uuid) returns jsonb language sql stable security definer set search_path='' as $$
 select coalesce((select jsonb_build_object('name',cc.name,'email',nullif(btrim(cc.email),''),'id',cc.id)
  from public.deals a join public.client_contacts cc on cc.client_id=a.client_id and (cc.id=a.contact_id or a.contact_id is null)
  where a.id=d order by (cc.id=a.contact_id) desc nulls last,cc.is_primary desc,cc.created_at,cc.id limit 1),'{}'::jsonb)
$$;
create function bao_spec.lock_audience(d uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.deals where id=d and archived_at is null for update;
  if not found then raise exception '現在の発行先を確認できません。担当者にご連絡ください'; end if;
  perform 1 from public.client_contacts c join public.deals a on a.client_id=c.client_id
    where a.id=d order by c.id for share of c;
end $$;

create table bao_spec.confirmation_evidence(
  confirmation_id uuid primary key references public.customer_confirmations(id),
  actor uuid not null, basis text not null check(length(btrim(basis)) between 1 and 600),
  recorded_at timestamptz not null default clock_timestamp()
);
alter table bao_spec.confirmation_evidence enable row level security;
revoke all on bao_spec.confirmation_evidence from public,anon,authenticated;

-- Isolated candidate. Do not backfill guessed owners or touch issued documents.
-- An address can belong to several companies. Name/email alone do not identify
-- the company or a particular person, even when both match the current record.
create table bao_spec.link_audience (
  kind text not null check (kind in ('confirmation','offer','agreement')),
  document_id uuid not null,
  company uuid,
  assigned uuid,
  person uuid,
  revoked boolean not null default false,
  primary key(kind,document_id),
  check(revoked or company is not null or (kind='confirmation' and assigned is null and person is null))
);
alter table bao_spec.link_audience enable row level security;
create view bao_spec.link_documents as
  select 'confirmation'::text kind,id,deal_id,contact_name,contact_email,created_at,
    snapshot->>'client_name' client_label,status,expires_at,confirmed_via via from public.customer_confirmations
  union all
  select 'offer',id,deal_id,contact_name,contact_email,created_at,
    snapshot->>'client_name',status,expires_at,decided_via from public.price_offers
  union all
  select 'agreement',id,deal_id,contact_name,contact_email,created_at,
    snapshot->>'client_name',status,expires_at,agreed_via from public.order_agreements;
revoke all on bao_spec.link_documents,bao_spec.link_audience from public,anon,authenticated;

-- A legacy link needs evidence from that edition and an unambiguous contact
-- already in place when it was issued. Expiry/cancellation are checked by
-- callers so an unchanged audience can still see a safe end-of-link message.
create function bao_spec.link_visible(k text,doc uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from bao_spec.link_documents r
      join public.deals d on d.id=r.deal_id
      left join public.client_contacts c on c.client_id=d.client_id and c.id=(bao_spec.recipient(d.id)->>'id')::uuid
      left join bao_spec.link_audience a on a.document_id=r.id and a.kind=r.kind
    where r.kind=k and r.id=doc and d.archived_at is null and d.client_id is not null
      and (d.contact_id is null or d.contact_id=c.id)
      and r.contact_name is not distinct from c.name
      and r.contact_email is not distinct from nullif(btrim(c.email),'')
      and case when a.document_id is not null then
        not a.revoked and a.company=d.client_id and a.assigned is not distinct from d.contact_id
        and a.person is not distinct from c.id
      else
        nullif(btrim(d.client_name_text),'') is not null and r.client_label=d.client_name_text
        and c.created_at<=r.created_at and c.updated_at<=r.created_at
        and nullif(btrim(r.contact_email),'') is not null and nullif(btrim(c.name),'') is not null
        and not exists(select from public.client_contacts x where x.id<>c.id and lower(btrim(x.email))=lower(r.contact_email))
      end
  )
$$;

create function bao_spec.bind_link() returns trigger
language plpgsql security definer set search_path='' as $$
declare d public.deals; receiver jsonb;
begin
  perform bao_spec.lock_audience(new.deal_id);
  select * into strict d from public.deals where id=new.deal_id;
  receiver:=bao_spec.recipient(d.id);
  if (d.client_id is null and tg_argv[0]<>'confirmation') or (d.contact_id is not null and (receiver->>'id')::uuid is distinct from d.contact_id)
     or new.contact_name is distinct from receiver->>'name' or new.contact_email is distinct from receiver->>'email'
     then raise exception '発行先の取引先と担当者を確認してください';end if;
  -- A manually shared link without an email must also be bound to the
  -- original company. The first assignment of a person invalidates it.
  insert into bao_spec.link_audience(kind,document_id,company,assigned,person)
    values(tg_argv[0],new.id,d.client_id,d.contact_id,(receiver->>'id')::uuid);
  return null;
end $$;
create trigger phase1_confirmation_bind after insert on public.customer_confirmations
 for each row execute function bao_spec.bind_link('confirmation');
create trigger phase1_offer_bind after insert on public.price_offers
 for each row execute function bao_spec.bind_link('offer');
create trigger phase1_agreement_bind after insert on public.order_agreements
 for each row execute function bao_spec.bind_link('agreement');

-- Irreversible for the affected edition only. Reverting a reassignment, a
-- change to the addressee, or an archive must never restore a shared URL.
create function bao_spec.revoke_link() returns trigger
language plpgsql security definer set search_path='' as $$
declare old_org uuid; new_org uuid; old_person uuid;
begin
  if tg_table_name='deals' then
    insert into bao_spec.link_audience(kind,document_id,revoked)
      select kind,id,true from bao_spec.link_documents where deal_id=old.id
      on conflict(kind,document_id) do update set revoked=true where not link_audience.revoked;
    return null;
  end if;
  if tg_op<>'INSERT' then old_org:=old.client_id;old_person:=old.id;end if;
  if tg_op<>'DELETE' then new_org:=new.client_id;end if;
  insert into bao_spec.link_audience(kind,document_id,revoked)
    select r.kind,r.id,true from public.deals d
      join bao_spec.link_documents r on r.deal_id=d.id
      left join bao_spec.link_audience a on a.document_id=r.id and a.kind=r.kind
    where d.client_id in (old_org,new_org) and a.revoked is not true
      and ((d.contact_id is null and not bao_spec.link_visible(r.kind,r.id))
        or (d.client_id=old_org and (a.person=old_person or (a.document_id is null and d.contact_id=old_person))
          and not bao_spec.link_visible(r.kind,r.id)))
    on conflict(kind,document_id) do update set revoked=true where not link_audience.revoked;
  return null;
end $$;
create trigger phase1_link_deal_change after update of client_id,contact_id,archived_at on public.deals
  for each row when ((old.client_id,old.contact_id,old.archived_at) is distinct from (new.client_id,new.contact_id,new.archived_at))
  execute function bao_spec.revoke_link();
create trigger phase1_link_person_change after update of client_id,name,email,is_primary on public.client_contacts
  for each row when ((old.client_id,old.name,old.email,old.is_primary) is distinct from (new.client_id,new.name,new.email,new.is_primary))
  execute function bao_spec.revoke_link();
create trigger phase1_link_person_removed after delete on public.client_contacts for each row execute function bao_spec.revoke_link();
create trigger phase1_link_person_added after insert on public.client_contacts for each row execute function bao_spec.revoke_link();

create function bao_spec.check_link() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.status=old.status or new.status='cancelled' then return new;end if;
  perform bao_spec.lock_audience(old.deal_id);
  -- Some historical cases have no client link. Permit only a documented
  -- staff confirmation of that exact internal edition. Public/claim paths
  -- always require a company. Reassignment still invalidates the edition.
  if tg_argv[0]='confirmation' then
    if new.confirmed_via='staff' and old.expires_at>clock_timestamp() and exists(
      select from bao_spec.link_audience a join bao_spec.confirmation_evidence e on e.confirmation_id=a.document_id
        join public.deals d on d.id=old.deal_id
      where a.kind='confirmation' and a.document_id=old.id and not a.revoked and a.company is null
        and d.client_id is null and d.contact_id is null and e.actor=auth.uid()
    ) then return new;end if;
  end if;
  if old.expires_at<=clock_timestamp() or not bao_spec.link_visible(tg_argv[0],old.id) then
    raise exception '有効期限または宛先が変わりました。最新のリンクを確認してください';
  end if;
  return new;
end $$;
create trigger phase1_confirmation_recipient before update of status on public.customer_confirmations
 for each row execute function bao_spec.check_link('confirmation');
create trigger phase1_offer_recipient before update of status on public.price_offers
 for each row execute function bao_spec.check_link('offer');
create trigger phase1_agreement_recipient before update of status on public.order_agreements
 for each row execute function bao_spec.check_link('agreement');

-- Pre-upgrade links can prove the original one-variant, piece-only shape.
-- They cannot certify an omitted variant, a changed product or an ABA edit.
create function bao_spec.legacy_shape(d uuid) returns boolean language sql stable security definer set search_path='' as $$
  select not exists(select 1 from bao_spec.heads where deal_id=d)
    and exists(select 1 from public.deals where id=d and archived_at is null)
    and not exists(select p.id from public.deal_products p left join public.deal_product_variants v on v.product_id=p.id
      where p.deal_id=d group by p.id having count(v.id)<>1 or bool_or(v.spec_revision is not null or
        v.specification is not null or v.requested_quantities is not null or v.quantity_unit is not null))
$$;
create function bao_spec.confirmation_matches(d uuid,s jsonb,live jsonb) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(case when s?'revision' then s=live else bao_spec.legacy_shape(d)
    and s=public.customer_confirmation_snapshot(d) and jsonb_array_length(s->'items')>0 end,false)
$$;
create function bao_spec.current_confirmation(d uuid) returns boolean language sql stable security definer set search_path='' as $$
  select coalesce((select c.status='confirmed' and bao_spec.confirmation_matches(d,c.snapshot,bao_spec.snapshot(d))
    from public.customer_confirmations c where c.deal_id=d and c.status<>'cancelled'
    order by c.created_at desc,c.id desc limit 1),false)
$$;
create function bao_spec.guard_confirmation() returns trigger language plpgsql security definer set search_path='' as $$
declare now_spec jsonb; target jsonb;
begin
  if tg_op='UPDATE' then
    if (old.id,old.snapshot,old.deal_id,old.token,old.contact_name,old.contact_email,old.expires_at)
      is distinct from (new.id,new.snapshot,new.deal_id,new.token,new.contact_name,new.contact_email,new.expires_at)
      then raise exception '発行時の内容は変更できません'; end if;
    if new.status=old.status then return new; end if;
    if old.status<>'pending' then raise exception '確認済みの履歴は変更できません'; end if;
    if new.status='cancelled' then return new; end if;
  end if;
  perform 1 from public.deals where id=new.deal_id and archived_at is null for update;
  if not found then raise exception '案件が終了しています'; end if;
  now_spec:=bao_spec.snapshot(new.deal_id);
  target:=bao_spec.recipient(new.deal_id);
  if tg_op='INSERT' then
    if jsonb_array_length(now_spec->'items')=0 or exists(select 1 from jsonb_array_elements(now_spec->'items') x
      where jsonb_array_length(x->'quantities')=0) then raise exception 'すべての仕様に見積数量が必要です'; end if;
    new.snapshot:=now_spec;
    new.contact_name:=target->>'name';new.contact_email:=target->>'email';
    return new;
  end if;
  if old.expires_at<=clock_timestamp() then raise exception '確認リンクは期限切れです'; end if;
  if not bao_spec.confirmation_matches(old.deal_id,old.snapshot,now_spec) or old.contact_name is distinct from target->>'name' or old.contact_email is distinct from target->>'email'
    then raise exception '確認内容が変わりました。最新の仕様で再確認してください'; end if;
  if new.confirmed_via='staff' and not exists(select 1 from bao_spec.confirmation_evidence e where e.confirmation_id=new.id and e.actor=auth.uid())
    then raise exception '確認した版と確認方法を記録してください'; end if;
  return new;
end $$;
create trigger phase1_confirmation before insert or update on public.customer_confirmations for each row execute function bao_spec.guard_confirmation();

-- Pair the review with the revision, target and last request actually displayed.
create function bao_spec.review_key(s jsonb,t jsonb,last_id uuid) returns text language sql immutable set search_path='' as $$
 select encode(sha256(convert_to(jsonb_build_array(s,t,last_id)::text,'utf8')),'hex')
$$;
create function public.phase1_confirmation_state(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s jsonb; t jsonb; c public.customer_confirmations; changed boolean; changes jsonb;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '営業・管理者だけが確認できます'; end if;
  s:=bao_spec.snapshot(p_deal_id); t:=bao_spec.recipient(p_deal_id);
  if s is null then raise exception '案件が見つかりません'; end if;
  select * into c from public.customer_confirmations where deal_id=p_deal_id and status<>'cancelled' order by created_at desc,id desc limit 1;
  changed:=c.id is not null and (not bao_spec.confirmation_matches(p_deal_id,c.snapshot,s) or (c.status='pending' and
    not bao_spec.link_visible('confirmation',c.id)));
  if changed then
    with before as (select value,ordinality from jsonb_array_elements(c.snapshot->'items') with ordinality),
       after as (select value,ordinality from jsonb_array_elements(s->'items') with ordinality)
    select coalesce(jsonb_agg(distinct case when b.value is null then '追加' when a.value is null then '削除'
      when a.value->'quantity_unit' is distinct from b.value->'quantity_unit' then '数量単位'
      when a.value->'quantities' is distinct from b.value->'quantities' then '数量'
      when a.value->'specification' is distinct from b.value->'specification' then '仕様・図面' else '商品内容' end),'[]'::jsonb)
      into changes from before b full join after a using(ordinality) where a.value is distinct from b.value;
  end if;
  return jsonb_build_object('reviewKey',bao_spec.review_key(s,t,c.id),'revision',s->>'revision',
    'latestId',c.id,'current',coalesce(c.status='confirmed' and not changed,false),'stale',changed,
    'changes',coalesce(changes,'[]'::jsonb),'items',s->'items','recipientName',t->>'name','recipientEmail',t->>'email',
    'evidence',(select e.basis from bao_spec.confirmation_evidence e where e.confirmation_id=c.id));
end $$;

create function public.phase1_customer_request(p_request_id uuid,p_deal_id uuid,p_review_key text,p_basis text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb; state jsonb; c public.customer_confirmations; k uuid; basis text:=nullif(btrim(p_basis),'');
begin
  r:=bao_spec.begin_command(p_request_id,p_deal_id,'confirmation',jsonb_build_object('key',p_review_key,'basis',p_basis));
  if r is not null then return (r-'token'-'snapshot')||jsonb_build_object('replayed',true); end if;
  if p_basis is not null and (basis is null or length(basis)>600) then raise exception '確認方法と根拠を記録してください'; end if;
  if basis is null and not exists(select from public.deals where id=p_deal_id and client_id is not null) then
    raise exception '共有する前に取引先を設定してください。社内確認は確認方法と根拠を記録できます';
  end if;
  state:=public.phase1_confirmation_state(p_deal_id);
  if state->>'reviewKey' is distinct from p_review_key then raise exception '仕様・宛先・回答状況が変わりました。画面を開き直してください'; end if;
  select * into c from public.customer_confirmations where id=(state->>'latestId')::uuid for update;
  if basis is not null and c.status='pending' then
    if (state->>'stale')::boolean or c.expires_at<=clock_timestamp() then raise exception '以前の依頼は無効です。最新の内容で依頼し直してください'; end if;
    k:=c.id;
  else
    if basis is null and c.status='pending' and c.send_status='unknown' then raise exception '前回の送信結果が不明です。履歴を照合してください'; end if;
    if basis is not null and (state->>'current')::boolean then raise exception 'この版は確認済みです'; end if;
    r:=public.create_customer_confirmation(p_deal_id);
    k:=(r->>'id')::uuid;
    select * into strict c from public.customer_confirmations where id=k;
    if c.snapshot is distinct from bao_spec.snapshot(p_deal_id) or
      bao_spec.review_key(c.snapshot,bao_spec.recipient(p_deal_id),(state->>'latestId')::uuid) is distinct from p_review_key
      then raise exception '仕様または宛先が変わりました。送り先を確認してください'; end if;
  end if;
  if basis is not null then
    insert into bao_spec.confirmation_evidence(confirmation_id,actor,basis) values(k,auth.uid(),basis);
    perform public.customer_confirmation_finish(k,'staff',auth.uid(),null,null);
    r:=jsonb_build_object('success',true,'id',k);
  else
    r:=r||jsonb_build_object('contactName',c.contact_name,'contactEmail',c.contact_email,'snapshot',c.snapshot);
  end if;
  perform bao_spec.finish_command(p_request_id,r-'token'-'snapshot'-'contactEmail'-'contactName');
  return r;
end $$;

-- Old links remain readable. A changed target cannot see somebody else's new
-- specification. The trigger above also guards calls made through the old API.
create function public.phase1_read_confirmation(p_token text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare c public.customer_confirmations;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('found',false); end if;
  select * into c from public.customer_confirmations where token=p_token;
  if not found or not bao_spec.link_visible('confirmation',c.id) then return jsonb_build_object('found',false); end if;
  if c.status='cancelled' or c.expires_at<=clock_timestamp() then
    return jsonb_build_object('found',true,'status',case when c.status='cancelled' then 'cancelled' else 'expired' end);
  end if;
  return jsonb_build_object('found',true,'status',case when c.status='pending' and c.expires_at<=now() then 'expired'
    when c.status='pending' and not bao_spec.confirmation_matches(c.deal_id,c.snapshot,bao_spec.snapshot(c.deal_id)) then 'stale' else c.status end,
    'snapshot',c.snapshot,'confirmedAt',c.confirmed_at);
end $$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;
revoke all on function public.phase1_confirmation_state(uuid),public.phase1_customer_request(uuid,uuid,text,text) from public,anon;
grant execute on function public.phase1_confirmation_state(uuid),public.phase1_customer_request(uuid,uuid,text,text) to authenticated;
revoke all on function public.phase1_read_confirmation(text) from public;
grant execute on function public.phase1_read_confirmation(text) to anon,authenticated;
