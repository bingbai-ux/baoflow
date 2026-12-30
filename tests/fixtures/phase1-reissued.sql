-- Restored, synthetic legacy data only. The caller rolls back the whole exercise.
insert into public.deal_shipments(deal_id,shipped_on,shipped_recorded_at)
select id,current_date-2,now() from public.deals where deal_code='QA-6';

set local role authenticated;
set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
do $$
declare
  kind text; d uuid; old_id uuid; pending uuid; decision text;
  args jsonb; checked jsonb; fresh jsonb; changed jsonb; response jsonb;
begin
  foreach kind in array array['offer','agreement','receipt'] loop
    if kind='offer' then
      select id into strict d from public.deals where deal_code='QA-2';
      select id into strict old_id from public.price_offers where deal_id=d and status='sent';
      args:='{"p_mail_ready":false}'; decision:='approve';
    elsif kind='agreement' then
      select id into strict d from public.deals where deal_code='QA-3';
      select id into strict old_id from public.order_agreements where deal_id=d and status='sent';
      args:=jsonb_build_object('p_mail_ready',false,'p_issue_date',current_date,
        'p_due_date',current_date+30,'p_issuer_id',(select id from public.issuer_companies where name='Synthetic issuer'));
      decision:='agree';
    else
      select id into strict d from public.deals where deal_code='QA-6';
      args:=jsonb_build_object('p_mail_ready',false,'p_arrived_on',current_date-1);
      checked:=public.phase1_document_review(d,kind,args);
      old_id:=(public.phase1_issue_reviewed_document(d,kind,args,checked->>'reviewKey')->>'id')::uuid;
      decision:='received';
    end if;

    begin
      perform public.phase1_document_review(d,kind,args);
      raise exception 'Review overwrites pending %',kind;
    exception when raise_exception then
      if sqlerrm not like '%回答待ち%' then raise; end if;
    end;
    perform public.phase1_decide_reviewed_document(d,kind,old_id,'cancel');
    checked:=public.phase1_document_review(d,kind,args);
    if checked->>'latestId' is distinct from old_id::text or
       checked->>'contactEmail' is distinct from 'synthetic-customer@example.test' or
       checked->>'reviewKey' is null or checked->'amounts'='{}'::jsonb then
      raise exception 'Review failed for %',kind;
    end if;
    changed:=args||'{"p_mail_ready":true}'::jsonb;
    begin
      perform public.phase1_issue_reviewed_document(d,kind,changed,checked->>'reviewKey');
      raise exception 'Changed delivery mode accepted';
    exception when raise_exception then
      if sqlerrm not like '%履歴が変わりました%' then raise; end if;
    end;
    response:=public.phase1_issue_reviewed_document(d,kind,args,checked->>'reviewKey');
    pending:=(response->>'id')::uuid;
    if pending is null or pending=old_id then raise exception 'Replacement missing %',kind; end if;
    begin
      perform public.phase1_issue_reviewed_document(d,kind,args,checked->>'reviewKey');
      raise exception 'Duplicate % issued',kind;
    exception when raise_exception then
      if sqlerrm not like '%回答待ち%' then raise; end if;
    end;
    begin
      perform public.phase1_decide_reviewed_document(d,kind,old_id,decision);
      raise exception 'Prior % response applied to replacement',kind;
    exception when raise_exception then
      if sqlerrm not like '%書類が変わりました%' then raise; end if;
    end;
    perform public.phase1_decide_reviewed_document(d,kind,pending,'cancel');
    fresh:=public.phase1_document_review(d,kind,args);
    if fresh->>'reviewKey' is not distinct from checked->>'reviewKey' then raise exception 'Review reused'; end if;
    begin
      perform public.phase1_issue_reviewed_document(d,kind,args,checked->>'reviewKey');
      raise exception 'Cancelled % allowed replay',kind;
    exception when raise_exception then
      if sqlerrm not like '%履歴が変わりました%' then raise; end if;
    end;
  end loop;
end $$;
reset role;
