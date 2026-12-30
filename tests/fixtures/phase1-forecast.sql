-- Rollback-only calibration rehearsal. No customer is contacted.
do $$
declare
  today date:=(statement_timestamp() at time zone 'Asia/Tokyo')::date;
  midnight timestamptz:=today::timestamp at time zone 'Asia/Tokyo';
  who uuid:='11111111-1111-4111-a111-111111111111';
  d public.deals; proposal uuid; report jsonb; n integer; warned timestamptz;
begin
  if current_database()<>'postgres' or (select count(*) from auth.users)<>1 or
    not exists(select from auth.users where id=who and email='synthetic@example.test')
    or (select count(*) from public.deals)<>10 or exists(select from bao_handoffs.dates)
    then raise exception 'Expected the disposable forecast rehearsal'; end if;
  perform set_config('request.jwt.claim.sub',who::text,true);
  report:=public.phase1_operations_report(today,today);
  if report->'forecast' is distinct from
    '{"measured":0,"within":0,"absoluteDays":null,"late":0,"early":0,"leadDays":null,"sameDay":0,"after":0}'::jsonb
    then raise exception 'An unmeasured forecast was reported as an observation'; end if;
  for n in 1..7 loop
    select * into strict d from public.deals where deal_code='QA-'||n;
    if n<>7 then
      insert into bao_handoffs.dates(deal_id,client_id,kind,day,basis,reason,actor,recorded_at,next_at,evidence)
        values(d.id,d.client_id,'propose',today-3,'schedule','synthetic',who,midnight-interval '8 days',midnight,'proof')
        returning id into proposal;
      insert into bao_handoffs.dates(deal_id,client_id,kind,day,basis,reason,actor,recorded_at,proposal_id)
        values(d.id,d.client_id,'accept',today-3,'client','agreed',who,midnight-interval '7 days',proposal);
    end if;
    -- Early, due-day, after, before a revised agreement, previous audience,
    -- partial/no receipt and no promise, respectively.
    warned:=midnight-(case n when 1 then 5 when 2 then 3 when 3 then 2 else 6 end)*interval '1 day';
    insert into bao_handoffs.dates(deal_id,client_id,kind,day,starts_on,basis,reason,actor,recorded_at,next_at,evidence)
      values(d.id,d.client_id,'forecast',today+case n when 2 then -1 when 3 then 0 else 1 end,
        case when n=7 then today-1 end,'logistics','synthetic',who,warned,midnight,'evidence');
    if n=1 then
      insert into bao_handoffs.dates(deal_id,client_id,kind,day,starts_on,basis,reason,actor,recorded_at,next_at,evidence)
        values(d.id,d.client_id,'forecast',today+2,today,'logistics','revised',who,midnight-interval '1 day',midnight,'newer');
    elsif n=4 then
      insert into bao_handoffs.dates(deal_id,client_id,kind,day,basis,reason,actor,recorded_at,next_at,evidence)
        values(d.id,d.client_id,'propose',today-2,'schedule','revised',who,midnight-interval '5 days',midnight,'proof')
        returning id into proposal;
      insert into bao_handoffs.dates(deal_id,client_id,kind,day,basis,reason,actor,recorded_at,proposal_id)
        values(d.id,d.client_id,'accept',today-2,'client','agreed',who,midnight-interval '4 days',proposal);
    elsif n=5 then
      insert into bao_handoffs.dates(deal_id,client_id,kind,basis,reason,actor,recorded_at,new_audience)
        values(d.id,d.client_id,'request','client','audience changed',who,midnight-interval '5 days',true);
    end if;
    if n<>6 then
      insert into public.deal_receipts(deal_id,seq,delivery_note_number,token,status,arrived_on,snapshot,received_at,expires_at)
        values(d.id,1,'mock-'||n,gen_random_uuid()::text,'received',today,'{}',now(),now()+interval '1 day');
    end if;
  end loop;
  report:=public.phase1_operations_report(today,today);
  if report->'forecast' is distinct from
    '{"measured":5,"within":3,"absoluteDays":5,"late":5,"early":1,"leadDays":2,"sameDay":1,"after":1}'::jsonb
    or report->'delivery'->>'arrived' is distinct from '6' or report->'delivery'->>'withoutPromise' is distinct from '1'
    then raise exception 'Unexpected ETA population, accuracy or warning lead %',report->'forecast'; end if;
end $$;
