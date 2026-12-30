-- After the reservation and receipt tables exist, verify every claim and acknowledgement.
create function bao_spec.verify_claim() returns trigger
language plpgsql security definer set search_path='' as $$
declare d uuid;
begin
  select deal_id into strict d from bao_spec.link_documents where id=new.record_id and kind=new.kind;
  perform bao_spec.lock_audience(d);
  if not bao_spec.link_visible(new.kind,new.record_id) then raise exception '発行時の宛先と一致しません';end if;
  return new;
end $$;
create trigger phase1_link_request_check before insert on public.phase1_link_attempts
 for each row when (new.kind<>'receipt') execute function bao_spec.verify_claim();

-- Keep the original four mark_* signatures. A response belongs to exactly
-- one attempt and creator, including an uncertain or rejected response.
create function bao_spec.link_result() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.send_status is not null or old.sent_at is not null or new.sent_at is null or new.send_status is null
     or not exists(select from public.phase1_link_attempts x where x.kind=tg_argv[0] and x.record_id=old.id
       and x.created_by=auth.uid() and x.created_by=old.created_by) then
    raise exception '送付履歴を確認してください。未予約または記録済みの結果は変更できません';
  end if;
  return new;
end $$;
create trigger phase1_confirmation_result before update of send_status,sent_at on public.customer_confirmations
 for each row execute function bao_spec.link_result('confirmation');
create trigger phase1_offer_result before update of send_status,sent_at on public.price_offers
 for each row execute function bao_spec.link_result('offer');
create trigger phase1_agreement_result before update of send_status,sent_at on public.order_agreements
 for each row execute function bao_spec.link_result('agreement');
create trigger phase1_receipt_result before update of send_status,sent_at on public.deal_receipts
 for each row execute function bao_spec.link_result('receipt');
revoke all on all functions in schema bao_spec from public,anon,authenticated;
