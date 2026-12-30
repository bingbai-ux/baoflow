-- Candidate only. Protect the existing sales document route as well as the
-- phase 1 contract route. Historical snapshots and RFQs are never rewritten.
create function bao_spec.guard_document_units() returns trigger
language plpgsql security definer set search_path='' as $$
declare lines jsonb:=new.metadata#>'{snapshot,quotes}';
begin
  if new.document_type::text not in ('quotation','invoice','delivery_note') or new.metadata->>'snapshot_version' is distinct from '1' then return new; end if;
  if jsonb_typeof(lines) is distinct from 'array' then raise exception 'DOCUMENT_SPEC_CHANGED'; end if;
  if exists(
    select 1 from public.deal_quotes q
    where q.deal_id=new.deal_id and q.status='approved'
      and (q.quantity_unit is not null or q.spec_revision is not null)
      and (q.quantity_unit is null or not exists(
        select 1 from jsonb_array_elements(lines) x where x->>'id'=q.id::text and x->>'status'='approved'
          and x->>'quantity_unit'=q.quantity_unit
          and x->>'spec_revision' is not distinct from q.spec_revision::text
          and x->>'variant_id' is not distinct from q.variant_id::text))
  ) or exists (
    select 1 from jsonb_array_elements(lines) x join public.deal_quotes q on x->>'id'=q.id::text
    where x->>'status'='approved' and q.deal_id=new.deal_id and q.status='approved'
      and (x->>'quantity_unit' is distinct from q.quantity_unit
        or x->>'spec_revision' is distinct from q.spec_revision::text)
  ) then raise exception 'DOCUMENT_SPEC_CHANGED'; end if;
  return new;
end $$;
revoke all on function bao_spec.guard_document_units() from public,anon,authenticated;
create trigger phase1_document_units before insert on public.documents
  for each row execute function bao_spec.guard_document_units();
