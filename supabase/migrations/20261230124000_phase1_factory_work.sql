-- Candidate only. A factory sees a single next step for its own issued POs.
-- Never send invoices, banking data, customer identities, cross-supplier state
-- or proof bytes to the list. Detail reads and write guards remain independent.
create function public.phase1_factory_work(p_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  tenant uuid:=public.my_factory_id();
  item record;
  step text;
  result jsonb:='{}';
begin
  if tenant is null or auth.uid() is null or public.current_app_role()::text is distinct from 'factory' then
    raise exception '工場アカウントで確認してください。';
  end if;
  if coalesce(cardinality(p_ids),0) not between 1 and 100 or array_position(p_ids,null) is not null then
    raise exception '発注の指定を確認してください。';
  end if;
  for item in
    select o.id, o.deal_id, o.quantity, d.archived_at, d.simple_status, a.terms_id,
      t.upfront_usd, t.total_usd, t.balance_due, s.expected_completion_on, s.order_id as started,
      proof.id as file_id, qc.id as submission, qc.quantity as finished, qr.decision,
      nullif(btrim(f.bank_info->>'raw'),'') is not null as bank_present,
      (o.snapshot->>'sample_required')::boolean as sample_required,
      coalesce((select sum(r.amount_usd) from public.factory_transfer_reports r where r.order_id=o.id),0) as sent,
      coalesce((select sum(b.amount_usd) from public.factory_bank_acknowledgments b where b.order_id=o.id),0) as paid
    from public.factory_purchase_orders o
    join public.deals d on d.id=o.deal_id
    join public.factories f on f.id=o.factory_id
    left join public.factory_terms_agreements a on a.order_id=o.id
    left join public.factory_final_terms t on t.id=a.terms_id and t.order_id=o.id
    left join public.factory_production_starts s on s.order_id=o.id
    left join lateral (
      select x.id from bao_spec.files x where x.order_id=o.id and x.kind='proof' and s.order_id is null
      order by x.uploaded_at desc,x.id desc limit 1
    ) proof on true
    left join lateral (
      select q.id,q.quantity from public.factory_qc_submissions q where q.order_id=o.id and s.order_id is not null
      order by q.version desc limit 1
    ) qc on true
    left join public.factory_qc_reviews qr on qr.submission_id=qc.id
    where o.id=any(p_ids) and o.factory_id=tenant and o.status='ordered' and o.snapshot?'spec_revision'
  loop
    step:=case
      when item.archived_at is not null then 'history'
      when item.paid>item.sent then 'check'
      when item.sent>item.paid then 'receipt'
      when item.started is not null then case
        when exists(select 1 from public.shipment_plans p join public.fulfillment_loads l on l.plan_id=p.id
          where p.order_id=item.id and not exists(select 1 from public.fulfillment_reports r where r.plan_id=p.id and r.kind='factory_dispatched')
            and (public.fulfillment_plan_view(p.id)->>'dispatch_ready')::boolean) then 'dispatch'
        when item.submission is null then 'submit'
        when item.decision is null then 'review'
        when item.decision='rejected' then 'revise'
        when item.decision<>'approved' or item.finished>item.quantity then 'check'
        when exists(
          select 1 from public.shipment_plans p join public.fulfillment_loads l on l.plan_id=p.id where p.order_id=item.id
            and not exists(select 1 from public.fulfillment_reports r where r.plan_id=p.id and r.kind='factory_dispatched')) then 'hold'
        when public.factory_qc_reserved_quantity(item.id)>=item.quantity then 'tracking'
        when public.factory_qc_reserved_quantity(item.id)>=item.finished then 'remaining'
        when not public.fulfillment_qc_current(item.id,item.submission) then 'check'
        when not exists(select 1 from public.factory_qc_assets x where x.order_id=item.id
          and x.kind='packing_photo' and public.fulfillment_label_valid(item.id,item.submission,x.id)) then 'label'
        when item.balance_due='before_shipment' and item.paid<item.total_usd then 'transfer'
        when public.factory_order_ship_ready(item.id) then 'allocate'
        else 'check' end
      when item.file_id is not null and not exists(select 1 from bao_spec.decisions x
          where x.file_id=item.file_id and (x.party='factory' or x.verdict='return'))
        then case when bao_spec.in_custody(item.file_id) then 'proof' else 'check' end
      when item.terms_id is null then case
        when exists(select 1 from public.factory_final_terms t where t.order_id=item.id) then 'agree'
        when item.bank_present then 'propose'
        else 'bank' end
      when item.upfront_usd is null then 'check'
      when item.paid<item.upfront_usd then 'transfer'
      when item.file_id is null then 'upload'
      when exists(select 1 from bao_spec.decisions x where x.file_id=item.file_id and x.verdict='return') then 'returned'
      when not exists(select 1 from bao_spec.decisions x where x.file_id=item.file_id and x.party='client') then 'client'
      when item.sample_required and (select r.result from public.production_sample_rounds r where r.deal_id=item.deal_id
        order by r.round desc limit 1) is distinct from 'approved' then 'sample'
      when item.simple_status is distinct from 'data_confirmed' or not bao_spec.customer_funded(item.deal_id) then 'release'
      else 'start' end;
    if step='start' then
      -- Use the same unaltered custody, parties, agreement and sample guard as
      -- production start. A business rejection is an explicit manual check.
      begin
        perform bao_spec.proof_at(o,true,bao_spec.agreed_at(o.deal_id,bao_spec.confirmed_revision(o.deal_id)))
          from public.factory_purchase_orders o where o.id=item.id;
      exception when raise_exception then step:='check';
      end;
    end if;
    result:=result||jsonb_build_object(item.id,jsonb_build_object('step',step,'completion',
      case when step<>'history' then item.expected_completion_on end));
  end loop;
  return result;
end $$;
revoke all on function public.phase1_factory_work(uuid[]) from public,anon;
grant execute on function public.phase1_factory_work(uuid[]) to authenticated;
