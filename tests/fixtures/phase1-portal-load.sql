-- Additional history for the first synthetic company after phase1-load.sql.
-- No purchases or acceptances are invented. Active prices require rechecking.
begin;
set local statement_timeout='30s';
do $$
declare
  company constant uuid:='__CLIENT__';
  seller constant uuid:='__ACTOR__';
  d uuid; src uuid; name text;
  ids uuid[]; code text;
begin
  if (select count(*) from clients)<>20 or (select count(*) from deals)<>100
     or (select count(*) from deals where client_id=company)<>5
     or (select count(*) from client_document_packets where client_id=company)<>1
     or not exists(select from clients where id=company and email='sample-1@example.test')
     or not exists(select from profiles where id=seller and role='sales') then
    raise exception 'Expected the isolated synthetic measurement cohort';
  end if;
  insert into deals(deal_code,deal_name,client_id,client_name_text,sales_user_id,desired_delivery_date,waiting_on,simple_status)
    select 'CUP-'||n,'試験用イベントカップ '||n,company,'試験カフェ 01',seller,current_date+n,'us','quoting'
    from generate_series(6,100) n;
  select array_agg(id order by deal_code) into ids from deals where client_id=company and deal_code<>'PAPER-005';
  if cardinality(ids)<>99 then raise exception 'Unexpected deals'; end if;
  for n in 1..1000 loop
    d:=ids[1+mod(n-1,99)];
    select deal_name into name from deals where id=d;
    code:='CHECK-'||lpad(n::text,4,'0');
    insert into documents(deal_id,document_type,document_number,version)
      values(d,'quotation',code,n) returning id into src;
    insert into client_document_packets(document_id,deal_id,client_id,document_type,snapshot,status,created_by,created_at)
      values(src,d,company,'quotation',jsonb_build_object(
        'deal_name',name,'number',code,'customer_name','試験カフェ 01','type','quotation',
        'total','3300','tax','300','subtotal','3000','due_date',current_date+30,
        'lines',jsonb_build_array(jsonb_build_object('quantity','100','name','合成カップ','variant','試験用','unit_jpy','30','gross','3300'))),
        case when n<=99 then 'active' else 'superseded' end,seller,now()-n*interval '1 day');
  end loop;
end $$;
commit;
select count(*),count(*) filter(where status='active') from client_document_packets where client_id='__CLIENT__';
