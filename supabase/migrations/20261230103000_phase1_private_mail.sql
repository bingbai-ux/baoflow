-- New receipts only. Older deal-images links, files and inbound rows stay in place.
-- Do not run the previous attachment writer in parallel with the new webhook.
create schema bao_files;
revoke all on schema bao_files from public,anon,authenticated;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
 values('bao-case-files','bao-case-files',false,52428800,array['application/octet-stream']);

create table bao_files.receipts (
  id uuid primary key references public.inbound_mails(id),
  fingerprint text not null,
  created_at timestamptz not null default clock_timestamp()
);
create table bao_files.parts (
  id uuid primary key default gen_random_uuid(),
  receipt uuid not null references bao_files.receipts(id),
  position int not null check(position between 1 and 100),
  name text not null check(length(name) between 1 and 200),
  media text not null check(length(media)<=128),
  state text not null default 'pending' check(state in ('pending','held','stored')),
  reason text check(reason in ('limit','size','type','source','integrity')),
  file_id uuid unique references public.deal_design_files(id),
  digest text check(digest~'^[a-f0-9]{64}$'),
  bytes bigint check(bytes between 1 and 26214400),
  stamp jsonb,
  processed_at timestamptz,
  lease uuid, lease_until timestamptz,
  check((lease is null)=(lease_until is null) and (state='pending' or lease is null)),
  unique(receipt,position),
  check((state='held')=(reason is not null)),
  check((state='stored')=(file_id is not null)),
  check(file_id is null or (id=file_id and digest is not null and stamp is not null and bytes is not null))
);
alter table bao_files.receipts enable row level security;
alter table bao_files.parts enable row level security;
revoke all on all tables in schema bao_files from public,anon,authenticated;

create function bao_files.stamp(path text,bytes bigint) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('object',o.id,'generation',o.version)
 from storage.objects o join storage.buckets b on b.id=o.bucket_id and not b.public
 where o.bucket_id='bao-case-files' and o.name=path and nullif(o.version,'') is not null
   and o.metadata->>'size'=bytes::text and to_jsonb(o)->>'archived_at' is null
   and to_jsonb(o)->>'is_delete_marker' is distinct from 'true'
 order by o.updated_at desc,o.id limit 1
$$;

-- Serialize on provider identity, independently of the proposed destination.
-- Reuse the existing single writer for the conversation, notification and turn.
create function public.phase1_receive_mail(p_email_id text,p_deal_id uuid,p_party text,p_from text,p_to text,
 p_subject text,p_body text,p_attachments jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.inbound_mails; a jsonb; result jsonb; old text; fp text; seq integer:=0;
begin
 if auth.role() is distinct from 'service_role' or p_email_id is null or p_email_id!~'^[A-Za-z0-9_-]{8,80}$'
   or p_deal_id is null or p_party is null or p_party not in ('client','factory')
   or jsonb_typeof(p_attachments) is distinct from 'array' or jsonb_array_length(p_attachments)>100
   then raise exception '受信元または添付が不正です'; end if;
 perform pg_advisory_xact_lock(359627,hashtext(p_email_id));
 fp:=encode(sha256(convert_to(jsonb_build_array(p_deal_id,p_party,p_from,p_subject,p_body,p_attachments)::text,'UTF8')),'hex');
 if not exists(select from public.inbound_mails where email_id=p_email_id) then
   perform 1 from public.deals where id=p_deal_id and archived_at is null for update;
   if not found then
     if exists(select from public.deals where id=p_deal_id) then raise exception '保管済み案件への新しいメールです';end if;
     return jsonb_build_object('success',false,'reason','deal_not_found');
   end if;
 end if;
 result:=public.record_inbound_mail(p_email_id,p_deal_id,p_party,p_from,p_to,p_subject,p_body,p_attachments);
 if (result->>'success')::boolean is not true then return result; end if;
 select * into strict m from public.inbound_mails where email_id=p_email_id for update;
 if m.deal_id<>p_deal_id or m.party<>p_party or m.from_address is distinct from left(p_from,320)
    or m.communication_id is null then raise exception '受信先または原記録が一致しません'; end if;
 if (result->>'already')::boolean then
   select fingerprint into old from bao_files.receipts where id=m.id;
   if not found then
     -- A legacy receipt may contain a mix of successful and failed files.
     -- Its identity and ordering have to be reconciled, never manufactured.
     if exists(select from jsonb_array_elements(m.attachments) x where x->>'saved' is distinct from 'true')
       then raise exception '移行前の未保存添付があります'; end if;
     return result||jsonb_build_object('legacy',true,'parts','[]'::jsonb);
   end if;
   if old<>fp then raise exception '同じ受信番号で内容が異なります'; end if;
 else
   insert into bao_files.receipts(id,fingerprint) values(m.id,fp);
   for a in select * from jsonb_array_elements(p_attachments) loop
     seq:=seq+1;
     insert into bao_files.parts(receipt,position,name,media,state,reason)
      values(m.id,seq,a->>'name',coalesce(a->>'type',''),case when seq>10 then 'held' else 'pending' end,
        case when seq>10 then 'limit' end);
   end loop;
 end if;
 return result||jsonb_build_object('parts',coalesce((select jsonb_agg(
   jsonb_build_object('id',p.id,'position',p.position,'state',p.state) order by p.position)
   from bao_files.parts p where p.receipt=m.id),'[]'::jsonb));
end $$;

-- The provider can deliver the same receipt in parallel. Only one request
-- may touch each blob at a time. An interrupted process cannot hold it forever.
create function public.phase1_claim_mail_part(p_email_id text,p_deal_id uuid,p_id uuid,p_lease uuid,p_release boolean)
returns text language plpgsql security definer set search_path='' as $$
declare a bao_files.parts;
begin
 if auth.role() is distinct from 'service_role' or p_lease is null then raise exception '権限がありません';end if;
 select p.* into strict a from bao_files.parts p join public.inbound_mails m on m.id=p.receipt
   where p.id=p_id and m.email_id=p_email_id and m.deal_id=p_deal_id for update of p;
 if a.state<>'pending' then return a.state;end if;
 if p_release then
   update bao_files.parts set lease=null,lease_until=null where id=a.id and lease=p_lease;
   return 'pending';
 end if;
 if a.lease is not null and a.lease<>p_lease and a.lease_until>clock_timestamp() then return 'busy';end if;
 update bao_files.parts set lease=p_lease,lease_until=clock_timestamp()+interval '50 seconds' where id=a.id;
 return 'acquired';
end $$;
revoke all on function public.phase1_claim_mail_part(text,uuid,uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.phase1_claim_mail_part(text,uuid,uuid,uuid,boolean) to service_role;

-- Retry only missing parts. A known receipt never overwrites existing bytes.
create function public.phase1_receive_part(p_email_id text,p_deal_id uuid,p_id uuid,p_lease uuid,
 p_bytes bigint,p_digest text,p_hold text) returns boolean
language plpgsql security definer set search_path='' as $$
declare m public.inbound_mails; a bao_files.parts; path text; observed jsonb; v integer;
begin
 if auth.role() is distinct from 'service_role' then raise exception '権限がありません'; end if;
 perform 1 from public.deals where id=p_deal_id for update;
 select * into strict m from public.inbound_mails where email_id=p_email_id and deal_id=p_deal_id for update;
 select * into strict a from bao_files.parts where id=p_id and receipt=m.id for update;
 path:=p_deal_id::text||'/mail/'||a.id::text;
 if a.state<>'pending' then
   if a.digest is distinct from p_digest or a.bytes is distinct from p_bytes or a.reason is distinct from p_hold
     then raise exception '保存内容が一致しません'; end if;
   return true;
 end if;
 if a.lease is null or a.lease is distinct from p_lease or a.lease_until<=clock_timestamp() then
   raise exception '添付処理の有効期限切れ';end if;
 if p_hold is not null then
   if p_digest is not null or p_bytes is not null then raise exception '保留データが不正です'; end if;
   update bao_files.parts set state='held',lease=null,lease_until=null,reason=p_hold,processed_at=clock_timestamp() where id=a.id;
 else
   if p_digest is null or p_bytes is null or p_bytes not between 1 and 26214400 then raise exception '添付が不正です'; end if;
   observed:=bao_files.stamp(path,p_bytes);
   if observed is null then raise exception 'ファイル保管未確認'; end if;
   select coalesce(max(version_number),0)+1 into v from public.deal_design_files where deal_id=m.deal_id;
   insert into public.deal_design_files(id,deal_id,file_url,file_name,file_type,file_size_bytes,version_number,category,comment)
     values(a.id,m.deal_id,'/api/case-files/'||a.id::text,a.name,nullif(a.media,''),p_bytes,v,'mail_in',
       case m.party when 'client' then '顧客' else '工場' end||'からのメールに添付・送信者未確認');
   update bao_files.parts set state='stored',lease=null,lease_until=null,digest=p_digest,bytes=p_bytes,file_id=id,stamp=observed,processed_at=clock_timestamp()
     where id=a.id;
 end if;
 update public.inbound_mails set attachments=(
   select jsonb_agg(jsonb_build_object('name',part.name,'type',part.media,'size',part.bytes,'state',part.state,
     'saved',part.state='stored','url',f.file_url) order by part.position)
   from bao_files.parts part left join public.deal_design_files f on f.id=part.file_id where part.receipt=m.id)
 where id=m.id;
 return true;
end $$;

create function public.phase1_mail_progress(p_deal_id uuid)
returns table(id uuid,message uuid,ordinal int,name text,state text,reason text,file_id uuid)
language plpgsql stable security definer set search_path='' as $$
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '権限がありません'; end if;
 return query select p.id,m.communication_id,p.position,p.name,
   case when p.state='stored' and p.stamp is distinct from bao_files.stamp(
     m.deal_id::text||'/mail/'||p.id::text,p.bytes) then 'held' else p.state end,
   p.reason,p.file_id from public.inbound_mails m
   join bao_files.parts p on p.receipt=m.id where m.deal_id=p_deal_id and m.communication_id is not null
   order by m.received_at desc,m.id,p.position;
end $$;

create function bao_files.mail_file(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare info jsonb;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then return null; end if;
 select jsonb_build_object('path',x.path,'name',p.name,'bytes',p.bytes,'digest',p.digest,
   'valid',coalesce(p.stamp=bao_files.stamp(x.path,p.bytes),false)) into info
 from bao_files.parts p join public.inbound_mails m on m.id=p.receipt
 join public.deal_design_files f on f.id=p.file_id and f.deal_id=m.deal_id
   and f.file_url='/api/case-files/'||p.id::text
 cross join lateral (select m.deal_id::text||'/mail/'||p.id::text as path) x
 where p.id=p_id and p.state='stored' and m.communication_id is not null;
 return info;
end $$;
create function public.phase1_case_file(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select bao_files.mail_file(p_id)
$$;
revoke all on all functions in schema bao_files from public,anon,authenticated;
revoke all on function public.phase1_receive_mail(text,uuid,text,text,text,text,text,jsonb),
 public.phase1_receive_part(text,uuid,uuid,uuid,bigint,text,text),public.phase1_mail_progress(uuid),
 public.phase1_case_file(uuid) from public,anon,authenticated;
grant execute on function public.phase1_receive_mail(text,uuid,text,text,text,text,text,jsonb),
 public.phase1_receive_part(text,uuid,uuid,uuid,bigint,text,text) to service_role;
grant execute on function public.phase1_mail_progress(uuid),public.phase1_case_file(uuid) to authenticated;

-- No anonymous or external access, even if another permissive object policy exists.
create function public.phase1_can_read_case_object(path text) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare data jsonb;
begin
 if path is null or path!~'^[0-9a-f-]{36}/(mail|link)/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return false; end if;
 data:=public.phase1_case_file(split_part(path,'/',3)::uuid);
 return coalesce(data->>'path'=path and (data->>'valid')::boolean,false);
end $$;
revoke all on function public.phase1_can_read_case_object(text) from public,anon,authenticated;
grant execute on function public.phase1_can_read_case_object(text) to authenticated;
create policy phase1_case_file_read on storage.objects for select to authenticated
 using (bucket_id='bao-case-files' and public.phase1_can_read_case_object(name));
create policy phase1_case_file_staff_only on storage.objects as restrictive for select to authenticated
 using (case when bucket_id='bao-case-files' then public.phase1_can_read_case_object(name) else true end);
create policy phase1_case_file_no_anon on storage.objects as restrictive for all to anon
 using (bucket_id<>'bao-case-files') with check (bucket_id<>'bao-case-files');
create policy phase1_case_file_no_edit on storage.objects as restrictive for update to authenticated
 using (bucket_id<>'bao-case-files') with check (bucket_id<>'bao-case-files');
create policy phase1_case_file_no_delete on storage.objects as restrictive for delete to authenticated
 using (bucket_id<>'bao-case-files');
create policy phase1_case_file_no_insert on storage.objects as restrictive for insert to authenticated
 with check (bucket_id<>'bao-case-files');
