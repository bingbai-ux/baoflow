-- Original single-shipment workflow only. Keep the existing writer, its
-- history, permission checks and immutable-after-dispatch rule. Serialize
-- against older clients in its existing lock order before checking the label.
create function public.phase1_save_deal_shipment(
  p_deal_id uuid, p_action text, p_payload jsonb, p_expected jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.deal_shipments; expected jsonb;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then
    raise exception 'この操作は営業・管理者のみ利用できます' using errcode='42501';
  end if;
  if p_action is null or p_action not in ('completion','destination','request','packed','shipped') then
    raise exception '発送操作を確認してください';
  end if;
  perform 1 from public.deals where id=p_deal_id and archived_at is null for update;
  if not found then raise exception '変更できる案件が見つかりません';end if;
  select * into s from public.deal_shipments where deal_id=p_deal_id for update;
  if s.shipped_on is not null then
    raise exception 'すでに発送済みです。再読み込みして発送記録を確認してください。';
  end if;
  expected:=jsonb_build_object(
    'shipTo',jsonb_build_object('name',coalesce(s.ship_to_name,''),'address',coalesce(s.ship_to_address,''),
      'phone',coalesce(s.ship_to_phone,''),'postalCode',coalesce(s.ship_to_postal_code,'')),
    'cartonCount',s.carton_count,'inspectionDays',s.inspection_days);
  -- Compare timestamps as instants; the database timezone may differ from
  -- PostgREST. Require explicit nulls when this is the first save.
  if jsonb_typeof(p_expected) is distinct from 'object'
    or not (p_expected ?& array['revision','requestedAt','packedAt'])
    or (p_expected-array['revision','requestedAt','packedAt']) is distinct from expected
    or s.updated_at is distinct from (p_expected->>'revision')::timestamptz
    or s.requested_at is distinct from (p_expected->>'requestedAt')::timestamptz
    or s.packed_at is distinct from (p_expected->>'packedAt')::timestamptz
  then raise exception '発送内容が変更されました。再読み込みして届け先・箱数・ラベルを確認してください。';end if;
  return public.save_deal_shipment(p_deal_id,p_action,p_payload);
exception when invalid_datetime_format or datetime_field_overflow then
  raise exception '発送内容の日付を確認してください。再読み込みして最新の内容を照合してください。';
end $$;
revoke all on function public.phase1_save_deal_shipment(uuid,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.phase1_save_deal_shipment(uuid,text,jsonb,jsonb) to authenticated;
