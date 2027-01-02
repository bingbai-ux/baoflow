-- The prior staff procedures address "the pending document" by deal. The
-- current workspace pins the exact revision displayed in a staff dialog.
-- No token, supplier cost, banking data or message leaves the review query.
create function public.phase1_document_review(p_deal_id uuid,p_kind text,p_input jsonb)
returns jsonb language plpgsql stable security definer set search_path='' set timezone='UTC' as $$
declare
  d public.deals; prior uuid; state text; receiver jsonb; issuer uuid;
  proposed jsonb; terms jsonb; basis jsonb; amounts jsonb; tax numeric; total numeric;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then
    raise exception '営業・管理者だけが操作できます';
  end if;
  if p_kind is null or p_kind not in ('offer','agreement','receipt') or jsonb_typeof(p_input) is distinct from 'object' then
    raise exception '書類と発行条件を確認してください';
  end if;
  select * into d from public.deals where id=p_deal_id and archived_at is null;
  if not found then raise exception '案件が見つからないか、終了しています'; end if;
  receiver:=bao_spec.recipient(d.id);
  if p_kind='offer' then
    select id,status into prior,state from public.price_offers where deal_id=d.id order by round desc limit 1;
  elsif p_kind='agreement' then
    select id,status into prior,state from public.order_agreements where deal_id=d.id order by seq desc limit 1;
    issuer:=(p_input->>'p_issuer_id')::uuid;
  else
    select id,status into prior,state from public.deal_receipts where deal_id=d.id order by seq desc limit 1;
    select nullif(a.snapshot->'issuer'->>'id','')::uuid into issuer from public.order_agreements a
      where a.deal_id=d.id and a.status='agreed' limit 1;
    if issuer is null then
      select id into issuer from public.issuer_companies where is_default and archived_at is null;
    end if;
  end if;
  if state='sent' then raise exception 'すでに回答待ちです。再読み込みして発行履歴を確認してください'; end if;
  if state in ('approved','agreed','received') then raise exception '回答が記録済みです。再読み込みしてください'; end if;
  select default_tax_rate,jsonb_build_array(default_tax_rate,invoice_default_text)
    into tax,terms from public.system_settings limit 1;
  if p_kind='agreement' then
    -- Same per-invoice rounding as create_order_agreement. Verify the
    -- issued snapshot again below so a future calculation change fails closed.
    select ceil(sum(total_billing_jpy)*(1+tax/100)) into total from public.deal_quotes
     where deal_id=d.id and status::text='approved';
  end if;
  if p_kind='offer' then
    proposed:=public.price_offer_snapshot(d.id);
    if bao_spec.managed(d.id) then
      proposed:=bao_spec.offer_at(d.id,proposed,bao_spec.confirmed_revision(d.id));
    end if;
    select coalesce(jsonb_object_agg(opt->>'quote_id',
      jsonb_build_array(opt->'quantity',opt->'unit_jpy',opt->'net_jpy')),'{}')
      into amounts from jsonb_array_elements(proposed->'items') item,
        lateral jsonb_array_elements(item->'options') opt;
  else
    select coalesce(jsonb_object_agg(q.id::text,jsonb_build_array(q.quantity,q.selling_price_jpy,q.total_billing_jpy)),'{}')
      into amounts from public.deal_quotes q
      where q.deal_id=d.id and q.quantity>0 and q.status::text='approved';
  end if;
  basis:=jsonb_build_array(
    auth.uid(),p_kind,p_input,d.id,d.client_id,d.deal_name,d.deal_code,d.client_name_text,d.brand_text,
    prior,state,receiver,terms,amounts,total,
    (select to_jsonb(i) from public.issuer_companies i where i.id=issuer),
    (select h.revision from bao_spec.heads h where h.deal_id=d.id),
    (select jsonb_agg(to_jsonb(p) order by p.id) from public.deal_products p where p.deal_id=d.id),
    (select jsonb_agg(to_jsonb(v) order by v.id) from public.deal_product_variants v
       join public.deal_products p on p.id=v.product_id where p.deal_id=d.id),
    (select jsonb_agg(to_jsonb(q) order by q.id) from public.deal_quotes q where q.deal_id=d.id),
    (select to_jsonb(s) from public.deal_shipments s where s.deal_id=d.id and p_kind='receipt')
  );
  return jsonb_build_object('latestId',prior,'contactEmail',receiver->>'email','contactName',receiver->>'name',
    'amounts',amounts,'total',total,'reviewKey',encode(sha256(convert_to(basis::text,'UTF8')),'hex'));
end $$;

create function public.phase1_issue_reviewed_document(p_deal_id uuid,p_kind text,p_input jsonb,p_review_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare checked jsonb; result jsonb;
begin
  perform bao_spec.require_staff(p_deal_id);
  if p_review_key is null or p_review_key !~ '^[0-9a-f]{64}$' then raise exception '宛先と発行内容を再確認してください'; end if;
  -- Serialise with all existing deal-issued versions. The original routines
  -- still own allocation, contract validation and document numbering.
  perform 1 from public.deal_products where deal_id=p_deal_id order by id for share;
  perform 1 from public.deal_product_variants v join public.deal_products p on v.product_id=p.id
    where p.deal_id=p_deal_id order by v.id for share of v;
  perform 1 from public.deal_quotes where deal_id=p_deal_id order by id for update;
  perform 1 from public.system_settings for share;
  if p_kind='agreement' then
    perform 1 from public.issuer_companies where id=(p_input->>'p_issuer_id')::uuid for share;
  elsif p_kind='receipt' then
    perform 1 from public.deal_shipments where deal_id=p_deal_id for update;
  end if;
  checked:=public.phase1_document_review(p_deal_id,p_kind,p_input);
  if checked->>'reviewKey' is distinct from p_review_key then
    raise exception '宛先・発行内容・履歴が変わりました。再読み込みして確認してください';
  end if;
  if p_kind='offer' then
    result:=public.phase1_create_offer(p_deal_id);
  elsif p_kind='agreement' and p_input?'p_mode' then
    result:=public.phase1_issue_contract(p_deal_id,(p_input->>'p_issue_date')::date,
      (p_input->>'p_due_date')::date,(p_input->>'p_issuer_id')::uuid,p_input->>'p_mode',
      p_input->>'p_balance',p_input->>'p_scope',p_input->>'p_schedule');
  elsif p_kind='agreement' then
    result:=public.phase1_create_agreement(p_deal_id,(p_input->>'p_issue_date')::date,
      (p_input->>'p_due_date')::date,(p_input->>'p_issuer_id')::uuid);
  elsif p_kind='receipt' then
    result:=public.create_deal_receipt(p_deal_id,(p_input->>'p_arrived_on')::date);
  else
    raise exception '書類の種類を確認してください';
  end if;
  if result->>'success' is distinct from 'true' or result->>'contactEmail' is distinct from checked->>'contactEmail'
    or result->>'contactName' is distinct from checked->>'contactName'
    or (p_kind='agreement' and (result#>'{snapshot,total_jpy}') is distinct from checked->'total') then
    raise exception '発行内容または宛先が変わりました。再読み込みして確認してください';
  end if;
  return result;
end $$;

create function public.phase1_decide_reviewed_document(p_deal_id uuid,p_kind text,p_document_id uuid,p_decision text,
  p_choices jsonb default '{}',p_comment text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare current_id uuid;
begin
  perform bao_spec.require_staff(p_deal_id);
  if p_kind='offer' and p_decision in ('approve','return','cancel') then
    select id into current_id from public.price_offers where deal_id=p_deal_id and status='sent' for update;
  elsif p_kind='agreement' and p_decision in ('agree','cancel') then
    select id into current_id from public.order_agreements where deal_id=p_deal_id and status='sent' for update;
  elsif p_kind='receipt' and p_decision in ('received','cancel') then
    select id into current_id from public.deal_receipts where deal_id=p_deal_id and status='sent' for update;
  else
    raise exception '書類と操作を確認してください';
  end if;
  if current_id is null or current_id is distinct from p_document_id then
    raise exception '対象の書類が変わりました。再読み込みして履歴を確認してください';
  end if;
  if p_kind='offer' then
    return public.staff_decide_price_offer(p_deal_id,p_decision,p_choices,p_comment);
  elsif p_kind='agreement' then
    return public.staff_decide_order_agreement(p_deal_id,p_decision);
  end if;
  return public.staff_decide_deal_receipt(p_deal_id,p_decision);
end $$;
revoke all on function public.phase1_document_review(uuid,text,jsonb),
  public.phase1_issue_reviewed_document(uuid,text,jsonb,text),
  public.phase1_decide_reviewed_document(uuid,text,uuid,text,jsonb,text) from public,anon;
grant execute on function public.phase1_document_review(uuid,text,jsonb),
  public.phase1_issue_reviewed_document(uuid,text,jsonb,text),
  public.phase1_decide_reviewed_document(uuid,text,uuid,text,jsonb,text) to authenticated;
