-- Isolated candidate only, outside migrations. Apply in one private transaction.
-- The server binds the verified Auth principal and the assigned quoting case.
-- No public RPC, grant, new order, invoice, or update to delivery evidence.
-- A cancellation still consumes the source case, including after a new login.
create unique index purchase_confirmation_origin on bao_spec.commands(deal_id)
  where action='purchase_confirmation';
create unique index purchase_confirmation_review on bao_spec.commands((payload#>>'{draft,historyReview}'))
  where action='purchase_confirmation';
create unique index purchase_confirmation_selection on bao_spec.commands(
  (payload#>>'{draft,dealId}'),(payload#>>'{draft,fingerprint}'))
  where action='purchase_confirmation';
-- One withdrawn inspection invalidates the entire order as a reorder basis,
-- including under a new target, request, or inspection edition.
create unique index purchase_inspection_withdrawal on bao_spec.commands((payload->>'orderId'))
  where action='withdraw_purchase_inspection';

-- #9 currently appends inspections/rechecks and positive receipts. Its
-- immutability guards stay in place. Retire only this issued confirmation
-- if a later record changes its basis, even if the final sums match again.
create function bao_spec.purchase_inspection_changed() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous uuid; following uuid;
begin
  if tg_op<>'INSERT' then previous:=old.plan_id; end if;
  if tg_op<>'DELETE' then following:=new.plan_id; end if;
  update bao_spec.commands c
    set result=jsonb_set(c.result,'{issued,status}','"cancelled"') ||
      jsonb_build_object('cancelledAt',clock_timestamp(),'reason','inspection')
    from public.shipment_plans p
    where p.id in (previous,following) and c.action='purchase_confirmation'
      and c.deal_id=p.deal_id and c.payload->>'orderId'=p.order_id::text
      and c.result#>>'{issued,status}'='accepted';
  return null;
end $$;
revoke all on function bao_spec.purchase_inspection_changed() from public,anon,authenticated;
create trigger purchase_inspection_changed after insert or update or delete on public.fulfillment_inspections
  for each row execute function bao_spec.purchase_inspection_changed();
create trigger purchase_receipt_changed after insert or update or delete on public.shipment_customer_receipts
  for each row execute function bao_spec.purchase_inspection_changed();

-- The draft is the checked #18 single-line transfer selection. Repricing,
-- design rights and the recovery proof are verified by #18, not supplied
-- by a browser. Read and check the stored pair again before returning it.
create function bao_spec.purchase_pair_matches(d jsonb,i jsonb,actor uuid,company uuid,
  origin uuid,target uuid,spec text,price text,unit text) returns boolean
language plpgsql immutable security invoker set search_path='' as $$
declare
  line jsonb:=d#>'{lines,0}'; design jsonb:=line->'design'; destination jsonb:=line->'delivery';
  request text:=d->>'requestId'; review text:=d->>'historyReview';
  uuid_pattern constant text:='^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$';
  keys jsonb;
begin
  keys:=(d->>'selectionKey')::jsonb;
  return (
    d=jsonb_build_object('actorId',actor,'clientId',company,'dealId',target,'requestId',request,
      'historyReview',review,'state','checked','target',null,'payment','transfer',
      'fingerprint',d->>'fingerprint','selectionKey',d->>'selectionKey','lines',jsonb_build_array(line))
    and i=jsonb_build_object('actorId',actor,'clientId',company,'sourceId',origin,'dealId',target,
      'requestId',request,'status',i->>'status','proof',i->>'proof')
    and i->>'status' in ('accepted','cancelled') and i->>'proof'~'^[a-f0-9]{64}$'
    and d->>'fingerprint'~'^[a-f0-9]{64}$' and review~uuid_pattern and request~uuid_pattern
    and request<>review and request::uuid not in (actor,company,origin,target)
    and jsonb_array_length(keys)=1 and jsonb_typeof(keys->0)='string' and (keys->>0)::jsonb=line
    and jsonb_typeof(line->'quantity')='number' and line->>'quantity'~'^[1-9][0-9]*$'
    and (line->>'quantity')::numeric<=9007199254740991
    and line=jsonb_build_object('sku',line->>'sku','specRevision',spec,'priceRevision',price,
      'unit',unit,'quantity',line->'quantity','packingRevision',line->>'packingRevision',
      'design',design,'delivery',destination)
    and design=jsonb_build_object('sku',line->>'sku','specRevision',spec,'clientId',company,
      'id',design->>'id','revision',design->>'revision','rights','cleared')
    and destination=jsonb_build_object('kind','bulk','addressId',destination->>'addressId')
    and not exists(select from unnest(array[line->>'sku',line->>'packingRevision',
      design->>'id',design->>'revision',destination->>'addressId']) v
      where v is null or btrim(v)='' or length(v)>256)
  ) is true;
exception when invalid_text_representation or invalid_parameter_value or numeric_value_out_of_range then
  return false;
end $$;
revoke all on function bao_spec.purchase_pair_matches(jsonb,jsonb,uuid,uuid,uuid,uuid,text,text,text)
  from public,anon,authenticated;

-- The private host keeps this connection and transaction through #18's
-- post-save verification. Roll back on any exception or rejected comparison.
-- Only 'read' without an existing command can ever return an empty pair.
create function bao_spec.purchase_confirmation(p_source uuid,p_target uuid,p_action text default 'read',
  p_expected text default null,p_draft jsonb default null,p_issued jsonb default null) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
  actor uuid:=auth.uid(); company uuid:=public.my_client_id(); n integer;
  po record; contract record; packet record; shipment jsonb; edition text;
  stored bao_spec.commands; draft jsonb; issued jsonb; identity jsonb;
begin
  if actor is null or company is null or p_source is null or p_target is null or p_target=p_source
     or p_action is null or p_action not in ('read','save','cancel')
     or current_setting('transaction_isolation')<>'read committed'
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;

  -- The same deal -> PO -> profile order as fulfillment_command_v1.
  -- No table lock or company-wide advisory lock.
  perform d.id from public.deals d where d.client_id=company and d.archived_at is null and
    ((d.id=p_source and d.simple_status='delivered') or (d.id=p_target and d.simple_status='quoting'))
    order by d.id for update;
  get diagnostics n=row_count;
  if n<>2 then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  select o.id,o.factory_id,o.quantity,o.source_quote_id,o.snapshot->>'spec_revision' spec,
         o.snapshot->>'quantity_unit' unit,o.snapshot->>'agreement_revision' revision
    into strict po from public.factory_purchase_orders o
    where o.deal_id=p_source and o.status='ordered' for update;
  perform from public.profiles p where p.id=actor and p.role::text='client' and p.client_id=company for share;
  if not found or public.fulfillment_scope(po.id) is distinct from 'client'
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;

  select a.id,a.seq,a.snapshot#>>'{issuer,id}' issuer,a.snapshot#>>'{lines,0,price_revision}' price,
         a.snapshot->>'total_jpy' total,a.expires_at agreement_until,
         o.id offer_id,o.round,o.expires_at offer_until
    into strict contract from public.order_agreements a
    join public.price_offers o on o.deal_id=a.deal_id and o.status='approved'
      and o.choices=jsonb_build_array(po.source_quote_id) and o.snapshot->>'revision'=po.revision
    where a.deal_id=p_source and a.status='agreed' and a.snapshot->>'settlement'='portal'
      and a.snapshot->>'revision'=po.revision and jsonb_array_length(a.snapshot->'lines')=1
      and a.snapshot#>>'{lines,0,quote_id}'=po.source_quote_id::text
      and a.snapshot#>>'{lines,0,quantity}'=po.quantity::text and a.snapshot#>>'{lines,0,quantity_unit}'=po.unit
      and a.snapshot#>>'{lines,0,price_revision}'<>'' and a.snapshot#>>'{issuer,id}'<>''
      and po.spec<>'' and po.unit<>'' and po.revision<>''
      and isfinite(a.expires_at) and isfinite(o.expires_at) for share of a,o;
  -- Bind the authenticated approval, not a sender of a link or an employee
  -- who recorded the separate agreement. Recheck the live, settled invoice.
  select q.id quotation,i.id invoice into strict packet from public.client_document_packets q
    join public.client_document_responses r on r.packet_id=q.id and r.decision='approved' and r.created_by=actor
    join public.client_document_packets i on i.approval_packet_id=q.id and i.deal_id=q.deal_id
      and i.client_id=q.client_id and i.status='active' and i.document_type='invoice'
    where q.deal_id=p_source and q.client_id=company and q.status='active' and q.document_type='quotation'
      and q.snapshot->>'agreement_id'=contract.id::text and i.snapshot->>'agreement_id'=contract.id::text
      and q.snapshot->>'revision'=po.revision and i.snapshot->>'revision'=po.revision
      and q.snapshot#>>'{company,id}'=contract.issuer and i.snapshot#>>'{company,id}'=contract.issuer
      and q.snapshot->>'total'=contract.total and i.snapshot->>'total'=contract.total
    for share of q,i,r;
  if bao_spec.customer_funded(p_source,true) is not true or
     public.client_payment_totals(packet.invoice)->>'net_jpy' is distinct from contract.total
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;

  -- Lock just these parents so a concurrent inspection cannot appear
  -- between the verification and a paired write (including FK inserts).
  perform p.id from public.shipment_plans p where p.order_id=po.id order by p.id for update;
  select jsonb_agg(jsonb_build_array(p.id,p.quantity,x.checks) order by p.id)
    into shipment from public.shipment_plans p
    cross join lateral (
      select sum(i.accepted) accepted,
        bool_and((i.accepted=0 or (r.id is not null and r.quantity=i.accepted and
            r.received_on=i.received_on and r.created_by=i.created_by)) and
          (i.defective=0 or exists(select from public.fulfillment_inspections fix
            where fix.plan_id=p.id and fix.resolves=i.id and fix.accepted=i.defective and fix.defective=0
              and fix.received_on>=i.received_on)) and
          (i.resolves is null or exists(select from public.fulfillment_inspections prior
            where prior.plan_id=p.id and prior.id=i.resolves and prior.defective=i.accepted))) valid,
        jsonb_agg(jsonb_build_array(i.id,i.created_by,i.received_on,i.accepted,i.defective,i.resolves)
          order by i.id) checks
      from public.fulfillment_inspections i left join public.shipment_customer_receipts r
        on r.id=i.id and r.plan_id=i.plan_id where i.plan_id=p.id
    ) x
    where p.order_id=po.id
    having sum(p.quantity)=po.quantity and bool_and(p.deal_id=p_source and p.client_id=company
      and p.factory_id=po.factory_id and x.valid is true and x.accepted=p.quantity
      and exists(select from public.fulfillment_reports report where report.plan_id=p.id and report.kind='carrier_delivered')
      and (select sum(r.quantity) from public.shipment_customer_receipts r where r.plan_id=p.id)=p.quantity);
  if shipment is null then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  identity:=jsonb_build_object('actorId',actor,'clientId',company,'sourceId',p_source,'dealId',p_target,
    'orderId',po.id,'agreementId',contract.id);
  edition:=encode(sha256(convert_to(jsonb_build_array(identity,contract.seq,contract.issuer,contract.total,
    extract(epoch from contract.agreement_until),extract(epoch from contract.offer_until),
    contract.offer_id,contract.round,packet.quotation,packet.invoice,po.source_quote_id,po.revision,
    po.spec,contract.price,po.unit,po.quantity,shipment)::text,'UTF8')),'hex');
  identity:=identity||jsonb_build_object('edition',edition);
  if (p_expected is not null or p_action<>'read') and p_expected is distinct from edition
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;

  select * into stored from bao_spec.commands where deal_id=p_source and action='purchase_confirmation' for update;
  if exists(select from bao_spec.commands where action='withdraw_purchase_inspection'
      and payload->>'orderId'=po.id::text) and
      (p_action<>'read' or stored.result#>>'{issued,status}' is distinct from 'cancelled')
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  if p_action='save' then
    if stored.id is not null or p_issued->>'status' is distinct from 'accepted' or
      not bao_spec.purchase_pair_matches(p_draft,p_issued,actor,company,p_source,p_target,po.spec,contract.price,po.unit)
    then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
    insert into bao_spec.commands(id,actor,action,deal_id,payload,result)
      values ((p_draft->>'requestId')::uuid,actor,'purchase_confirmation',p_source,
        identity||jsonb_build_object('draft',p_draft),jsonb_build_object('issued',p_issued))
      returning * into stored;
  elsif p_draft is not null or (p_action='read' and p_issued is not null) then
    raise exception 'PURCHASE_CONFIRMATION_HELD';
  end if;
  if stored.id is not null then
    draft:=stored.payload->'draft';
    issued:=stored.result->'issued';
    if stored.actor<>actor or stored.id::text is distinct from issued->>'requestId' or
      stored.payload-'draft' is distinct from identity or
      not bao_spec.purchase_pair_matches(draft,issued,actor,company,p_source,p_target,po.spec,contract.price,po.unit)
    then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  end if;
  if p_action='cancel' then
    if issued->>'status' is distinct from 'accepted' or issued is distinct from p_issued
    then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
    issued:=jsonb_set(issued,'{status}','"cancelled"');
    update bao_spec.commands set result=jsonb_build_object('issued',issued,'cancelledAt',clock_timestamp(),'reason','review')
      where id=stored.id and action='purchase_confirmation' and result=stored.result;
    if not found then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  end if;
  if contract.agreement_until<=clock_timestamp() or
    (p_action='save' and contract.offer_until<=clock_timestamp())
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  return identity||jsonb_build_object('draft',draft,'issued',issued);
exception when no_data_found or too_many_rows or unique_violation then
  raise exception 'PURCHASE_CONFIRMATION_HELD';
end $$;
revoke all on function bao_spec.purchase_confirmation(uuid,uuid,text,text,jsonb,jsonb)
  from public,anon,authenticated;

-- Remove only the authority to reuse this inspection for a purchase.
-- Neither a correction of delivered quantities nor a refund. The regular
-- read obtains the same ordered locks as issuance and rechecks the exact
-- customer, assigned case, order and inspection edition in this transaction.
create function bao_spec.withdraw_purchase_inspection(p_source uuid,p_target uuid,p_expected text,
  p_inspection uuid,p_request uuid) returns boolean
language plpgsql security invoker set search_path='' as $$
declare
  actor_id uuid:=auth.uid(); basis jsonb; plan uuid; issued jsonb; cancelled_at timestamptz;
begin
  if p_expected is null or p_inspection is null or p_request is null
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  basis:=bao_spec.purchase_confirmation(p_source,p_target,'read',p_expected);
  select p.id into strict plan from public.fulfillment_inspections i
    join public.shipment_plans p on p.id=i.plan_id
    join public.shipment_customer_receipts r on r.id=i.id and r.plan_id=i.plan_id
    where i.id=p_inspection and i.accepted>0 and i.created_by=actor_id
      and r.created_by=actor_id and r.quantity=i.accepted and r.received_on=i.received_on
      and p.deal_id=p_source and p.order_id=(basis->>'orderId')::uuid
      and p.client_id=(basis->>'clientId')::uuid;

  issued:=nullif(basis->'issued','null'::jsonb);
  if issued is not null and issued->>'status' is distinct from 'accepted'
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  cancelled_at:=clock_timestamp();
  insert into bao_spec.commands(id,actor,action,deal_id,payload,result)
    values(p_request,actor_id,'withdraw_purchase_inspection',p_source,
      (basis-'draft'-'issued')||jsonb_build_object('inspectionId',p_inspection,'planId',plan),
      jsonb_build_object('reason','inspection','issuedRequestId',issued->>'requestId','cancelledAt',cancelled_at));
  if issued is not null then
    update bao_spec.commands c
      set result=jsonb_set(c.result,'{issued,status}','"cancelled"')||
        jsonb_build_object('reason','inspection','withdrawalId',p_request,'inspectionId',p_inspection,
                           'cancelledAt',cancelled_at)
      where c.action='purchase_confirmation' and c.deal_id=p_source and c.actor=actor_id
        and c.id=(issued->>'requestId')::uuid and c.result->'issued'=issued;
    if not found then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  end if;
  return true;
exception when no_data_found or too_many_rows or unique_violation then
  raise exception 'PURCHASE_CONFIRMATION_HELD';
end $$;
revoke all on function bao_spec.withdraw_purchase_inspection(uuid,uuid,text,uuid,uuid)
  from public,anon,authenticated;

-- First purchase only. The existing command ID owns the request. The issuer
-- and inspection own the slot across buyers, cases, logins and cancellations.
create unique index initial_purchase_confirmation_edition on bao_spec.commands(
  (payload->>'issuerId'),(payload->>'inspectionEdition'))
  where action='initial_purchase_confirmation';

-- Private #18 host only. Hold the issuer's independently verified original
-- and its current purchase approval through commit. For receipt, require
-- the retained ticket and separate lookup permission instead. An absent
-- issuer record is not an empty slot. Never build p_key from a browser.
create function bao_spec.initial_purchase_confirmation(p_key jsonb,p_action text,p_expected jsonb,p_next jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  buyer uuid:=auth.uid(); company uuid:=public.my_client_id(); target uuid;
  issuer text:=p_key->>'issuerId'; edition text:=p_key->>'inspectionEdition';
  stored bao_spec.commands; pair jsonb; d jsonb; i jsonb; line jsonb; selections jsonb;
  request uuid; approval text; proof text;
begin
  target:=(p_key->>'dealId')::uuid;
  if buyer is null or company is null or target is null or
    issuer is null or issuer='' or issuer~'^[[:space:]]|[[:space:]]$' or
    edition is null or edition='' or edition~'^[[:space:]]|[[:space:]]$' or
    p_key is distinct from jsonb_build_object('issuerId',issuer,'inspectionEdition',edition,
      'actorId',buyer,'clientId',company,'dealId',target) or
    p_action is null or p_action not in ('read','save','cancel','receipt') or
    (p_action in ('read','save') and p_expected is not null) or
    (p_action in ('read','receipt') and p_next is not null) or
    current_setting('transaction_isolation')<>'read committed'
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;

  -- Same deal -> profile lock order as the delivered-source procedure.
  perform from public.deals d1 where d1.id=target and d1.client_id=company
    and d1.archived_at is null and d1.simple_status='quoting' for update;
  if not found then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  perform from public.profiles p where p.id=buyer and p.role::text='client' and p.client_id=company for share;
  if not found then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;

  select * into stored from bao_spec.commands c where c.action='initial_purchase_confirmation'
    and c.payload->>'issuerId'=issuer and c.payload->>'inspectionEdition'=edition for update;
  if stored.id is null then
    if p_action='read' then return p_key||jsonb_build_object('confirmation',null); end if;
    if p_action<>'save' or p_next#>>'{issued,status}' is distinct from 'accepted'
    then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
    pair:=p_next;
  else
    if p_action='save' or stored.actor<>buyer or stored.deal_id<>target or
      stored.payload-'draft'-'approval' is distinct from p_key
    then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
    pair:=jsonb_build_object('issuerId',issuer,'inspectionEdition',edition,'approval',stored.payload->'approval',
      'draft',stored.payload->'draft','issued',stored.result->'issued');
  end if;

  -- #18 checks each selection against actual prices, rights and quantities.
  -- Pin its checked first-purchase draft to the matching issued half. Do not
  -- accept a delivered-source historyReview or a different quoting case.
  d:=pair->'draft'; i:=pair->'issued'; approval:=pair->>'approval'; proof:=d->>'fingerprint';
  request:=(d->>'requestId')::uuid; line:=d#>'{lines,0}'; selections:=(d->>'selectionKey')::jsonb;
  if (
    pair=jsonb_build_object('issuerId',issuer,'inspectionEdition',edition,'approval',approval,'draft',d,'issued',i)
    and approval~'^[a-f0-9]{64}$' and proof~'^[a-f0-9]{64}$' and request not in (buyer,company,target)
    and (stored.id is null or stored.id=request)
    and d=jsonb_build_object('state','checked','actorId',buyer,'clientId',company,'dealId',target,'target',target,
      'requestId',request,'fingerprint',proof,'payment',d->>'payment','lines',jsonb_build_array(line),
      'selectionKey',d->>'selectionKey')
    and d->>'payment' in ('transfer','card')
    and jsonb_array_length(selections)=1 and jsonb_typeof(selections->0)='string' and (selections->>0)::jsonb=line
    and line#>>'{design,clientId}'=company::text and line#>>'{design,rights}'='cleared'
    and jsonb_typeof(line->'quantity')='number' and line->>'quantity'~'^[1-9][0-9]*$'
    and (line->>'quantity')::numeric<=9007199254740991
    and i=jsonb_build_object('actorId',buyer,'clientId',company,'dealId',target,'sourceId',target,
      'requestId',request,'proof',proof,'status',i->>'status')
    and i->>'status' in ('accepted','cancelled')
  ) is not true then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;

  if p_action='save' then
    insert into bao_spec.commands(id,actor,action,deal_id,payload,result)
      values(request,buyer,'initial_purchase_confirmation',target,
        p_key||jsonb_build_object('approval',approval,'draft',d),jsonb_build_object('issued',i));
  elsif p_action='cancel' then
    if i->>'status'<>'accepted' or p_expected is distinct from pair or
      p_next is distinct from jsonb_set(pair,'{issued,status}','"cancelled"')
    then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
    update bao_spec.commands c set result=jsonb_build_object('issued',p_next->'issued',
      'cancelledAt',clock_timestamp(),'reason','review')
      where c.id=request and c.action='initial_purchase_confirmation' and c.actor=buyer and c.deal_id=target
        and c.payload=stored.payload and c.result=stored.result;
    if not found then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
    pair:=p_next;
  elsif p_action='receipt' and p_expected is distinct from
    (p_key||jsonb_build_object('requestId',request,'approval',approval,'proof',proof))
  then raise exception 'PURCHASE_CONFIRMATION_HELD'; end if;
  return p_key||jsonb_build_object('confirmation',pair);
exception when data_exception or unique_violation then
  raise exception 'PURCHASE_CONFIRMATION_HELD';
end $$;
revoke all on function bao_spec.initial_purchase_confirmation(jsonb,text,jsonb,jsonb)
  from public,anon,authenticated;
