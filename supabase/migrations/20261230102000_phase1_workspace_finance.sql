-- #9. Legacy documents in an operator's case list. Keep the existing summary
-- and its access rules; return only the active records needed for next steps.
-- Signed Phase 1 agreements stay on phase1_order_matrix. If a deal moves there
-- between queries the UI must refetch rather than infer no payment is due.
create function public.phase1_shared_finance(p_deal_ids uuid[]) returns jsonb
language plpgsql security invoker stable set search_path='' as $$
declare summaries jsonb;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false)
    or coalesce(cardinality(p_deal_ids),0) not between 1 and 200 or array_position(p_deal_ids,null) is not null then
    raise exception '対象案件または閲覧権限を確認してください';
  end if;
  select coalesce(jsonb_object_agg(d.id,visible.finance),'{}'::jsonb) into summaries
    from public.deals d
    cross join lateral (
      select jsonb_agg(jsonb_build_object(
        'document_type',p->'document_type','status',p->'status','decision',p->'decision',
        'current_price',p->'current_price','upfront_jpy',p->'upfront_jpy',
        'payment_totals',jsonb_build_object('net_jpy',p#>'{payment_totals,net_jpy}')
      ) order by pos) as finance
      from jsonb_array_elements(public.staff_client_finance_summary(d.id)) with ordinality t(p,pos)
      where p->>'status'='active'
    ) visible
    where d.id=any(p_deal_ids) and visible.finance is not null
    and not exists(select 1 from public.order_agreements a where a.deal_id=d.id
      and a.status='agreed' and a.snapshot->>'settlement'='portal');
  return summaries;
end $$;
revoke all on function public.phase1_shared_finance(uuid[]) from public,anon,authenticated;
grant execute on function public.phase1_shared_finance(uuid[]) to authenticated;
