-- Candidate only. New specifications use the existing agreement, document,
-- reporting, bank-receipt, refund and factory ledgers. No payment is inferred
-- from a link click. Preserve old unversioned document and settlement paths.
create table bao_spec.invoice_inputs(
  tx bigint primary key,deal_id uuid not null,actor uuid not null,mode text not null,balance text not null,
  freight text not null,schedule text not null
);
alter table bao_spec.invoice_inputs enable row level security;
revoke all on bao_spec.invoice_inputs from public,anon,authenticated;

create function public.phase1_issue_contract(p_deal_id uuid,p_issue_date date,p_due_date date,p_issuer_id uuid,
 p_mode text,p_balance text,p_scope text,p_schedule text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r jsonb;
begin
  perform bao_spec.require_staff(p_deal_id);
  if not bao_spec.typed(p_deal_id) or coalesce(length(btrim(p_scope)),0) not between 1 and 300 or
     coalesce(length(btrim(p_schedule)),0) not between 1 and 300 then raise exception '送料の範囲と納期条件を明記してください'; end if;
  perform public.client_payment_conditions(1,p_mode,p_balance);
  if exists(select 1 from public.client_document_packets where deal_id=p_deal_id) then
    raise exception '精算台帳に既存の発行版があります。訂正または取消の履歴を確認してください'; end if;
  insert into bao_spec.invoice_inputs values(txid_current(),p_deal_id,auth.uid(),p_mode,p_balance,btrim(p_scope),btrim(p_schedule));
  r:=public.phase1_create_agreement(p_deal_id,p_issue_date,p_due_date,p_issuer_id);
  delete from bao_spec.invoice_inputs where tx=txid_current();
  return r;
end $$;
revoke all on function public.phase1_issue_contract(uuid,date,date,uuid,text,text,text,text) from public,anon;
grant execute on function public.phase1_issue_contract(uuid,date,date,uuid,text,text,text,text) to authenticated;

create function bao_spec.freeze_terms() returns trigger language plpgsql security definer set search_path='' as $$
declare c bao_spec.invoice_inputs;
begin
  if not bao_spec.typed(new.deal_id) then return new; end if;
  select * into c from bao_spec.invoice_inputs where tx=txid_current() and actor=auth.uid() and deal_id=new.deal_id;
  if not found then raise exception '送料・納期・支払条件を確認してから発行してください'; end if;
  if not exists(select 1 from public.deals where id=new.deal_id and client_id is not null) then
    raise exception '契約先の会社を登録してください'; end if;
  new.snapshot:=new.snapshot||jsonb_build_object('settlement','portal','freight_scope',c.freight,'schedule',c.schedule,
    'payment_conditions',public.client_payment_conditions((new.snapshot->>'total_jpy')::bigint,c.mode,c.balance));
  return new;
end $$;
create trigger phase1_terms before insert on public.order_agreements for each row execute function bao_spec.freeze_terms();

-- Project the actual adopted lines. Per-line legacy amounts remain available
-- for finance_packet_matches_live. The invoice total is the single, already
-- rounded amount from order_agreements, never the sum of line-level tax.
create function bao_spec.share_packet(a public.order_agreements,approval uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare s jsonb:=a.snapshot; company uuid; doc uuid; packet uuid; lines jsonb; num text; kind text; snap jsonb;
begin
  select client_id into strict company from public.deals where id=a.deal_id and archived_at is null and client_id is not null for update;
  if not s?'payment_conditions' or a.status<>'agreed' then raise exception '現在の契約の支払条件がありません'; end if;
  perform bao_spec.agreed(a.deal_id);
  kind:=case when approval is null then 'quotation' else 'invoice' end;
  num:=case when approval is null then a.invoice_number||'-Q' else a.invoice_number end;
  select jsonb_agg(jsonb_build_object('name',l->>'name','variant',l->>'variant_label','quote_id',q.id,
    'variant_id',q.variant_id,'quantity',q.quantity::text,'quantity_unit',l->>'quantity_unit','unit_jpy',q.selling_price_jpy::text,
    'net',q.total_billing_jpy::text,'gross',q.total_billing_tax_jpy::text) order by pos)
    into lines from jsonb_array_elements(s->'lines') with ordinality t(l,pos)
     join public.deal_quotes q on q.id=(l->>'quote_id')::uuid and q.deal_id=a.deal_id and q.status='approved';
  if jsonb_array_length(lines) is distinct from jsonb_array_length(s->'lines') then raise exception '契約と採用見積が一致しません'; end if;
  -- Never pass the contact, access token or supplier costs to a document.
  insert into public.documents(deal_id,document_type,document_number,version,metadata)
    values(a.deal_id,case when approval is null then 'quotation'::public.document_type else 'invoice'::public.document_type end,
      num,a.seq,jsonb_build_object('source','order_agreements','agreement_id',a.id,'revision',s->>'revision')) returning id into doc;
  snap:=jsonb_build_object('agreement_id',a.id,'revision',s->>'revision','document_id',doc,'type',kind,'number',num,
    'customer_name',s->>'client_name','deal_name',s->>'deal_name','due_date',a.due_date,'issued_at',a.created_at,
    'subtotal',s->>'subtotal_jpy','tax',s->>'tax_jpy','total',s->>'total_jpy','lines',lines,
    'company',s->'issuer','banks',case when approval is null then '[]'::jsonb else jsonb_build_array(s->'bank') end,
    'payment_conditions',s->'payment_conditions','freight_scope',s->>'freight_scope','schedule',s->>'schedule','notes',s->>'notes');
  insert into public.client_document_packets(document_id,deal_id,client_id,document_type,snapshot,approval_packet_id,created_by)
    values(doc,a.deal_id,company,kind,snap,approval,a.created_by) returning id into packet;
  if not public.finance_packet_matches_live(packet) then raise exception '顧客の精算台帳と現行見積が一致しません'; end if;
  return packet;
end $$;

-- The email agreement and a signed-in customer's answer on the settlement
-- screen are separate facts. Only the latter may create a payment request.
create function bao_spec.on_agreement() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if old.status='sent' and new.status='agreed' and bao_spec.typed(new.deal_id) then
    if exists(select 1 from public.client_document_packets where deal_id=new.deal_id) then
      raise exception '別の精算手続きが進行中です。契約と照合してください'; end if;
    perform bao_spec.share_packet(new,null);
  end if;
  return new;
end $$;
create trigger phase1_signed after update of status on public.order_agreements for each row execute function bao_spec.on_agreement();
create function bao_spec.on_customer_terms() returns trigger language plpgsql security definer set search_path='' as $$
declare p public.client_document_packets; a public.order_agreements;
begin
  select * into strict p from public.client_document_packets where id=new.packet_id;
  if not p.snapshot?'agreement_id' then return new; end if;
  if new.created_by is distinct from auth.uid() or not exists(select 1 from public.profiles where id=auth.uid()
     and role::text='client' and client_id=p.client_id) then raise exception '契約先の本人確認が必要です'; end if;
  select * into strict a from public.order_agreements where id=(p.snapshot->>'agreement_id')::uuid and deal_id=p.deal_id;
  if p.status<>'active' or p.document_type<>'quotation' or a.status<>'agreed' or
    p.snapshot->'payment_conditions' is distinct from a.snapshot->'payment_conditions' or not public.finance_packet_matches_live(p.id)
    then raise exception '現在の発行版を確認してください'; end if;
  if new.decision='approved' then perform bao_spec.share_packet(a,p.id); end if;
  return new;
end $$;
create trigger phase1_authenticated_terms after insert on public.client_document_responses for each row execute function bao_spec.on_customer_terms();

-- All refunds count. A reported payment is never a bank receipt.
create function bao_spec.customer_funded(d uuid,shipping boolean default false) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.order_agreements a join public.client_document_packets p
    on p.deal_id=a.deal_id and p.snapshot->>'agreement_id'=a.id::text and p.document_type='invoice'
   join public.client_document_packets q on q.id=p.approval_packet_id and q.status='active' and q.deal_id=p.deal_id and q.client_id=p.client_id
   join public.client_document_responses r on r.packet_id=q.id and r.decision='approved'
  where a.deal_id=d and a.status='agreed' and p.status='active' and public.finance_packet_matches_live(p.id)
   and p.snapshot->'payment_conditions'=a.snapshot->'payment_conditions' and (p.snapshot->>'total')::numeric=(a.snapshot->>'total_jpy')::numeric
   and (public.client_payment_totals(p.id)->>'net_jpy')::bigint>=public.client_invoice_threshold(p.id,shipping))
$$;
create function bao_spec.funding_guard() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if bao_spec.typed(new.deal_id) and (not bao_spec.customer_funded(new.deal_id) or
     not exists(select 1 from public.deals where id=new.deal_id and simple_status::text='paid')) then
    raise exception '顧客本人の支払条件承認と必要額の実着金を確認し、精算画面で工程を反映してください'; end if;
  return new;
end $$;
create trigger phase1_funded before insert on public.factory_purchase_orders for each row execute function bao_spec.funding_guard();

create function bao_spec.factory_funded(po uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.factory_terms_agreements a join public.factory_final_terms t on t.id=a.terms_id and t.order_id=a.order_id
   where a.order_id=po and (select coalesce(sum(amount_usd),0) from public.factory_bank_acknowledgments where order_id=po)>=t.upfront_usd)
$$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;

-- Moving into the sample / production phase is permission to proceed, not a
-- claim that the factory has started. Only factory_production_starts says so.
create function bao_spec.assert_ready(d uuid,started boolean) returns void language plpgsql security definer set search_path='' as $$
declare o public.factory_purchase_orders;
begin
  perform bao_spec.agreed(d);
  if not bao_spec.customer_funded(d) then raise exception '契約に必要な顧客着金の確認が必要です'; end if;
  if not exists(select 1 from public.deal_quotes q where q.deal_id=d and q.status='approved') or
    exists(select 1 from public.deal_quotes q where q.deal_id=d and q.status='approved' and not exists(
       select 1 from public.factory_purchase_orders a where a.source_quote_id=q.id and a.deal_id=d and a.status='ordered' and a.snapshot?'spec_revision'))
    then raise exception 'すべての採用行を発注してください'; end if;
  for o in select * from public.factory_purchase_orders where deal_id=d and status='ordered' loop
    if not bao_spec.factory_funded(o.id) then raise exception '工場の条件合意と前払着金を確認してください'; end if;
    perform bao_spec.require_proof(o,started);
    if started and not exists(select 1 from public.factory_production_starts s where s.order_id=o.id)
      then raise exception '全工場の製造開始記録が必要です'; end if;
  end loop;
end $$;

create function public.phase1_release_artwork(p_deal_id uuid,p_expected uuid,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb; d public.deals;
begin
  r:=bao_spec.begin_command(p_request_id,p_deal_id,'artwork',jsonb_build_object('revision',p_expected));
  if r is not null then return r; end if;
  select * into strict d from public.deals where id=p_deal_id for update;
  if d.simple_status::text<>'paid' or not bao_spec.typed(d.id) or p_expected is distinct from bao_spec.agreed(d.id)
     then raise exception '精算・契約の現在の版を確認してください'; end if;
  perform bao_spec.assert_ready(d.id,false);
  -- Legacy production_sample_rounds expects entry to stage 7. Do not invent
  -- template, remittance, receipt or actual start facts in the intake ledger.
  insert into public.deal_intakes(deal_id,production_started_at) values(d.id,clock_timestamp())
    on conflict(deal_id) do update set production_started_at=excluded.production_started_at,updated_at=now()
      where public.deal_intakes.production_started_at is null;
  perform public.set_deal_simple_status(d.id,'data_confirmed','全発注の条件・必要前払・校正の両者承認を確認。製造準備へ','paid');
  return bao_spec.finish_command(p_request_id,jsonb_build_object('success',true));
end $$;
revoke all on function public.phase1_release_artwork(uuid,uuid,uuid) from public,anon;
grant execute on function public.phase1_release_artwork(uuid,uuid,uuid) to authenticated;

create function bao_spec.progress_guard() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.simple_status=old.simple_status or not bao_spec.typed(old.id) then return new; end if;
  if new.simple_status='paid' then
    if old.simple_status<>'quote_confirmed' or not bao_spec.customer_funded(old.id) then
      raise exception '支払条件に応じた実着金を確認してください'; end if;
  elsif new.simple_status='data_confirmed' then
    if old.simple_status<>'paid' or not exists(select 1 from public.deal_intakes where deal_id=old.id and production_started_at is not null)
      then raise exception '発注ごとの校正と着金を先に確認してください'; end if;
    perform bao_spec.assert_ready(old.id,false);
    new.process_stage:=greatest(old.process_stage,7);new.waiting_on:='factory';
  elsif new.simple_status='in_production' then
    if old.simple_status<>'data_confirmed' then raise exception '先に入稿の引き継ぎを確定してください'; end if;
    perform bao_spec.assert_ready(old.id,true);
    new.process_stage:=greatest(old.process_stage,7);new.waiting_on:='factory';
  elsif new.simple_status in ('shipped','delivered') then
    if (new.simple_status='shipped' and old.simple_status<>'in_production') or (new.simple_status='delivered' and old.simple_status<>'shipped')
       or not exists(select 1 from public.shipment_plans where deal_id=old.id) then
      raise exception '便ごとの実績を確認してから案件に反映してください'; end if;
  elsif old.simple_status in ('paid','data_confirmed','in_production','shipped','delivered') then
    raise exception '実行済みの発注・入金は履歴を確認し、精算手続きで訂正してください';
  end if;
  return new;
end $$;
create trigger phase1_gate before update of simple_status on public.deals for each row execute function bao_spec.progress_guard();

-- Reported factory dates are a forecast, not a customer promise. Only expose
-- order identifiers and the state required to point staff to the next action.
create function public.phase1_order_readiness(p_deal_id uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare res jsonb;
begin
 if not coalesce(public.is_staff(),false) then raise exception 'この案件を参照できません'; end if;
 select coalesce(jsonb_agg(jsonb_build_object('id',o.id,'proposed',exists(select 1 from public.factory_final_terms t where t.order_id=o.id),
  'terms',a.terms_id is not null,'funded',bao_spec.factory_funded(o.id),
  'proof',case when x.id is null then 'missing'
    when exists(select 1 from bao_spec.decisions b where b.file_id=x.id and b.verdict='return') then 'returned'
    when not exists(select 1 from bao_spec.decisions b where b.file_id=x.id and b.party='client' and b.verdict='approve') then 'client'
    when not exists(select 1 from bao_spec.decisions b where b.file_id=x.id and b.party='factory' and b.verdict='approve') then 'factory'
    else 'approved' end,
  'reported',coalesce((select sum(r.amount_usd) from public.factory_transfer_reports r where r.order_id=o.id),0)>=f.upfront_usd,
  'started',s.started_on,'forecast',s.expected_completion_on,
  'customerReady',bao_spec.customer_funded(o.deal_id)) order by o.created_at,o.id),'[]'::jsonb) into res
 from public.factory_purchase_orders o left join public.factory_terms_agreements a on a.order_id=o.id
 left join public.factory_final_terms f on f.id=a.terms_id left join public.factory_production_starts s on s.order_id=o.id
 left join lateral(select id from bao_spec.files where order_id=o.id order by uploaded_at desc,id desc limit 1)x on true
 where o.deal_id=p_deal_id and o.snapshot?'spec_revision' and o.status='ordered';
 return res;
end $$;
revoke all on function public.phase1_order_readiness(uuid) from public,anon;
grant execute on function public.phase1_order_readiness(uuid) to authenticated;
revoke all on all functions in schema bao_spec from public,anon,authenticated;

-- One bounded request per group, never expose contract text, bank details,
-- contacts, proof files or amounts to a queue consumer.
create function public.phase1_order_matrix(p_deal_ids uuid[]) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if not coalesce(public.is_staff(),false) or cardinality(p_deal_ids) not between 1 and 200 then
    raise exception '対象案件または閲覧権限を確認してください'; end if;
  select coalesce(jsonb_object_agg(d.id,jsonb_build_object(
     'active',d.archived_at is null,
     'orders',public.phase1_order_readiness(d.id),
     'finance',public.staff_client_finance_summary(d.id)
  )),'{}'::jsonb) into result
  from public.deals d where d.id=any(p_deal_ids) and exists(select 1 from public.order_agreements a
    where a.deal_id=d.id and a.status='agreed' and a.snapshot->>'settlement'='portal');
  return result;
end $$;
revoke all on function public.phase1_order_matrix(uuid[]) from public,anon;
grant execute on function public.phase1_order_matrix(uuid[]) to authenticated;
