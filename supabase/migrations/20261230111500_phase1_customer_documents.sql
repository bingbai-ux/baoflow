-- Current action comes from the same live check as the signed-in detail
-- page. No link tokens, bank references, internal comments, or line items.
create function public.phase1_customer_documents(
  p_active_only boolean default false,p_from integer default 0,p_size integer default null
)
returns table(id uuid,company_id uuid,deal_id uuid,document_type text,status text,created_at timestamptz,
  title text,number text,total text,due text,stage text,record_count bigint)
language plpgsql stable security invoker set search_path='' as $$
declare company uuid; p record; live jsonb;
begin
  select pr.client_id into company from public.profiles pr where pr.id=auth.uid() and pr.role::text='client';
  if company is null or p_active_only is null then raise exception 'PORTAL_DENIED'; end if;
  if p_from is null or p_from<0 or (p_size is not null and p_size not between 1 and 500) then
    raise exception 'PORTAL_DOCUMENT_WINDOW_INVALID';
  end if;
  -- Apply the window BEFORE consulting the settlement ledger. A Range
  -- header on a set-returning PL/pgSQL function would evaluate all active
  -- quotations again on each page. The total comes from the same snapshot.
  -- Do not let a single incomplete historic packet hide unrelated work.
  -- Missing money is unknown, never zero. Only a complete current packet
  -- can produce a request to act. Authorization and transport errors propagate.
  for p in
    select v.id,v.client_id,v.deal_id,v.document_type,v.status,v.created_at,v.snapshot,count(*) over() as records
    from public.client_document_packets v
    where v.client_id=company and (not p_active_only or v.status='active')
    order by v.created_at desc,v.id limit p_size offset p_from
  loop
    record_count:=p.records;
    id:=p.id;company_id:=p.client_id;deal_id:=p.deal_id;
    document_type:=p.document_type;status:=p.status;created_at:=p.created_at;
    title:=case when jsonb_typeof(p.snapshot->'deal_name')='string' then p.snapshot->>'deal_name' end;
    number:=case when jsonb_typeof(p.snapshot->'number')='string' and btrim(p.snapshot->>'number')<>'' then p.snapshot->>'number' end;
    total:=case when (p.snapshot->>'total') ~ '^[0-9]{1,19}$' then p.snapshot->>'total' end;
    due:=case when (p.snapshot->>'due_date') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then p.snapshot->>'due_date' end;
    stage:=case when status='active' then 'hold' else 'history' end;
    begin
      if due is not null then perform due::date; end if;
      if status='active' and number is not null and total is not null
        and jsonb_typeof(p.snapshot->'lines')='array'
        and (due is not null or (document_type='quotation' and p.snapshot->>'due_date' is null)) then
        if jsonb_array_length(p.snapshot->'lines')>0 then
          live:=public.client_finance_context(id,null);
          if live->>'packet_id'=id::text and live->'current_price'='true'::jsonb then
            stage:=case
              when document_type='quotation' then case
                when live->>'decision'='approved' then 'approved'
                when live->>'decision'='revision_requested' then 'revision'
                when live->'decision'='null'::jsonb then 'reply' else 'hold' end
              when document_type='invoice' then case
                when live->'paid_in_full'='true'::jsonb then 'settled'
                when exists(select from jsonb_array_elements(live->'reports') r where r->>'status'='pending') then 'pending'
                when live->'paid_in_full'='false'::jsonb and jsonb_typeof(live->'reports')='array' then 'invoice'
                else 'hold' end
              else 'hold' end;
          end if;
        end if;
      end if;
    exception
      when datetime_field_overflow or invalid_datetime_format then
        due:=null;
      when invalid_text_representation or numeric_value_out_of_range or invalid_parameter_value then
        -- Known conversion failures in legacy line/amount fields only.
        total:=null;
    end;
    return next;
  end loop;
end $$;
revoke all on function public.phase1_customer_documents(boolean,integer,integer) from public,anon,authenticated;
grant execute on function public.phase1_customer_documents(boolean,integer,integer) to authenticated;
