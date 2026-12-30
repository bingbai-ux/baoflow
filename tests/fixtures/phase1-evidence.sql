-- Exclusively for the generated pre-upgrade test cohort. Use dates relative
-- to Japan so that a later rehearsal still checks a due-today delivery.
do $$
declare
  today date:=(statement_timestamp() at time zone 'Asia/Tokyo')::date;
  who uuid:='11111111-1111-4111-a111-111111111111'; d public.deals; proposed uuid;
  n integer; i integer; deadline date; stamp timestamptz;
  task uuid:=gen_random_uuid(); reservation uuid:=gen_random_uuid(); claim jsonb;
begin
  if current_database()<>'postgres' or (select count(*) from auth.users)<>1 or
    not exists(select from auth.users where id=who and email='synthetic@example.test')
    or (select count(*) from public.deals)<>10 or exists(select from bao_operations.entries)
    then raise exception 'Expected the disposable 10-case rehearsal'; end if;
  insert into auth.users(id,email,raw_user_meta_data) values
    ('a0000000-0000-4000-8000-000000000001','admin@example.test','{}'),
    ('a0000000-0000-4000-8000-000000000002','warehouse@example.test','{}'),
    ('a0000000-0000-4000-8000-000000000003','colleague@example.test','{}');
  insert into public.logistics_partners(id,partner_kind,company_name)
    values ('b0000000-0000-4000-8000-000000000001','warehouse','Synthetic warehouse');
  update public.profiles set role='admin' where id='a0000000-0000-4000-8000-000000000001';
  update public.profiles set role='logistics',logistics_partner_id='b0000000-0000-4000-8000-000000000001',
    display_name='Custody' where id in ('a0000000-0000-4000-8000-000000000002','a0000000-0000-4000-8000-000000000003');
  perform set_config('request.jwt.claim.sub','a0000000-0000-4000-8000-000000000001',true);
  perform public.phase1_warehouse_access(gen_random_uuid(),jsonb_build_object(
    'decision','allow','operatorId','a0000000-0000-4000-8000-000000000002','operator',jsonb_build_array('Custody','warehouse@example.test'),
    'partnerId','b0000000-0000-4000-8000-000000000001','partner','Synthetic warehouse',
    'clientId','22222222-2222-4222-a222-222222222222','client','Synthetic customer',
    'previous',null,'through',(today+1)::text,'confirmed',true,'reason','Synthetic custody approval'));
  perform set_config('request.jwt.claim.sub',who::text,true);
  for n in 1..4 loop
    select * into strict d from public.deals where deal_code='QA-'||n;
    if n=2 then
      perform public.phase1_handoff_apply(d.id,gen_random_uuid(),jsonb_build_object(
        'kind','priority','previousId',null,'clientId',d.client_id,'evidence','Synthetic cost signed',
        'reserveDays',2,'exposureYen',0,'contracted',null));
      perform public.phase1_plan_staff_file(d.id,gen_random_uuid(),jsonb_build_object(
        'name','synthetic.pdf','size',3,'type','application/pdf','extension','pdf','digest',repeat('f',64),
        'category',null,'comment',null));
    end if;
    -- First: late vs original, on time vs revised. Second: overdue with
    -- nothing received. Third: due today. Fourth: arrived without a promise.
    for i in 1..(case n when 1 then 2 when 4 then 0 else 1 end) loop
      deadline:=case when n=3 or i=2 then today else today-1 end;
      stamp:=statement_timestamp()-interval '4 days'+i*interval '1 day';
      insert into bao_handoffs.dates(deal_id,client_id,kind,day,basis,reason,actor,recorded_at,next_at,evidence)
        values(d.id,d.client_id,'propose',deadline,'schedule','synthetic',who,stamp,stamp+interval '1 hour','proposal')
        returning id into proposed;
      insert into bao_handoffs.dates(deal_id,client_id,kind,day,basis,reason,actor,recorded_at,proposal_id)
        values(d.id,d.client_id,'accept',deadline,'client','agreed',who,stamp+interval '5 minutes',proposed);
    end loop;
    -- The final forecast before the receipt day is a window. A correction
    -- at the JST date boundary is not evidence for predicting that day.
    if n=1 then
      stamp:=today::timestamp at time zone 'Asia/Tokyo';
      insert into bao_handoffs.dates(deal_id,client_id,kind,starts_on,day,basis,reason,actor,recorded_at,next_at,evidence) values
        (d.id,d.client_id,'forecast',null,today+5,'schedule','synthetic',who,stamp-interval '2 hours',stamp,'old'),
        (d.id,d.client_id,'forecast',today-1,today+2,'logistics','synthetic',who,stamp-interval '1 second',stamp,'before'),
        (d.id,d.client_id,'forecast',null,today,'logistics','synthetic',who,stamp,stamp+interval '2 hours','too late');
    end if;
    if n in (1,4) then
      insert into public.deal_receipts(deal_id,seq,delivery_note_number,token,status,arrived_on,snapshot,received_at,expires_at)
        values(d.id,1,'synthetic-'||n,gen_random_uuid()::text,'received',today,'{}',now(),now()+interval '4 days');
    end if;
    if n=1 then
      perform public.phase1_record_operation(d.id,gen_random_uuid(),0,jsonb_build_object(
        'kind','work','day',today::text,'minutes','29','category','regular','evidence','Synthetic work'));
      perform public.phase1_record_operation(d.id,gen_random_uuid(),1,
        '{"kind":"reconcile","standard":"yes","complete":"yes","estimated":"4000","actual":"3950","storage":"0","additional":"0","evidence":"Synthetic check"}');
    end if;
  end loop;
  -- No sender is invoked. Keep one interrupted, linked request in the
  -- snapshot to test whether restoration still blocks another delivery.
  select * into strict d from public.deals where deal_code='QA-6';
  perform public.phase1_handoff_apply(d.id,task,jsonb_build_object(
    'kind','add','subject','deal','subjectId',d.id,'party','client','action','Synthetic inquiry',
    'importance','review','dueAt',now()+interval '1 day'));
  claim:=public.phase1_claim_talk_mail(d.id,reservation,jsonb_build_object(
    'party','client','contactId',d.contact_id,'clientId',d.client_id,'company',d.client_name_text,
    'dealCode',d.deal_code,'dealName',d.deal_name,'recipient','synthetic-customer@example.test',
    'name','Test client','fingerprint',repeat('a',64),'subject','Synthetic follow-up','body','Synthetic question',
    'revision',0,'noticeSource',task));
  if claim->>'claimed' is distinct from 'true' then raise exception 'Synthetic claim missing';end if;
  perform public.phase1_finish_talk_mail(reservation,(claim->>'receipt')::uuid,'unknown',null);

  perform public.phase1_record_factory_review(gen_random_uuid(),'44444444-4444-4444-a444-444444444444',0,
    jsonb_build_object('kind','cup','decision','approved','reviewed_on',today::text,'valid_through',(today+1)::text,
      'equipment','Synthetic press','checks','Synthetic lab','capacity','100','unit','個','action','Synthetic check','evidence','Synthetic evidence'));
end $$;
