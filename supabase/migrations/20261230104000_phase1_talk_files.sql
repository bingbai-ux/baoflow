-- Factory reply links keep their original URL, expiry and authority. Only
-- a server-authorised slot can be associated with a new post. A retry with
-- the same request returns the prior receipt without any business write.
create table bao_files.replies (
  id uuid primary key,
  link_id uuid not null references public.talk_links(id),
  deal_id uuid not null references public.deals(id),
  fingerprint text not null,
  created_at timestamptz not null default clock_timestamp(),
  message uuid unique references public.deal_communications(id)
);
create index waiting_replies on bao_files.replies(link_id,created_at) where message is null;
create table bao_files.slots (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references bao_files.replies(id),
  ordinal smallint not null check(ordinal between 1 and 5),
  name text not null check(length(name) between 1 and 200),
  media text not null,
  bytes bigint not null check(bytes between 1 and 26214400),
  digest text not null check(digest~'^[a-f0-9]{64}$'),
  stamp jsonb,
  file_id uuid unique references public.deal_design_files(id),
  unique(request_id,ordinal),
  check((stamp is null)=(file_id is null))
);
alter table bao_files.replies enable row level security;
alter table bao_files.slots enable row level security;
revoke all on all tables in schema bao_files from public,anon,authenticated;

create function public.phase1_prepare_reply(p_token text,p_request uuid,p_body text,p_files jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare l public.talk_links; r bao_files.replies; pos int:=0; f jsonb; fp text;
begin
 if auth.role() is distinct from 'service_role' or p_request is null or coalesce(length(p_token),0)<32
   or p_body is null or length(p_body)>4000 or jsonb_typeof(p_files) is distinct from 'array'
   or jsonb_array_length(p_files)>5 or (btrim(p_body)='' and p_files='[]') then
   raise exception '返信内容が不正です'; end if;
 select * into strict l from public.talk_links where token=p_token for update;
 if l.status<>'active' or l.expires_at<=clock_timestamp() or
   not exists(select from public.deals where id=l.deal_id and archived_at is null) then
   raise exception '返信ページの期限または対象を確認してください'; end if;
 fp:=encode(sha256(convert_to(jsonb_build_array(p_body,p_files)::text,'UTF8')),'hex');
 select * into r from bao_files.replies where id=p_request;
 if found then
   if r.link_id<>l.id or r.deal_id<>l.deal_id or r.fingerprint<>fp then raise exception '送信内容が一致しません'; end if;
   if r.message is not null then return jsonb_build_object('complete',true,'slots','[]'::jsonb);end if;
   if r.created_at<=clock_timestamp()-interval '2 hours' then raise exception 'アップロードの有効期限切れ';end if;
 else
   if l.post_count>=300 or (select count(*) from bao_files.replies where link_id=l.id and message is null
      and created_at>clock_timestamp()-interval '2 hours')>=10 then raise exception '未確認の送信が上限に達しました';end if;
   insert into bao_files.replies(id,link_id,deal_id,fingerprint) values(p_request,l.id,l.deal_id,fp);
   for f in select * from jsonb_array_elements(p_files) loop
     pos:=pos+1;
     if f->>'name' ~ '[[:cntrl:]/\\]' or f->>'type' !~ '^(image/(jpeg|png|webp|gif|heic)|video/(mp4|quicktime)|application/pdf)$'
       then raise exception 'この添付形式は使用できません';end if;
     insert into bao_files.slots(request_id,ordinal,name,media,bytes,digest)
       values(p_request,pos,f->>'name',f->>'type',(f->>'size')::bigint,f->>'digest');
   end loop;
 end if;
 return jsonb_build_object('complete',false,'slots',coalesce((select jsonb_agg(jsonb_build_object(
   'id',s.id,'path',x.path,'stored',bao_files.stamp(x.path,s.bytes) is not null) order by s.ordinal)
   from bao_files.slots s cross join lateral (select l.deal_id::text||'/link/'||s.id::text as path) x
   where s.request_id=p_request),'[]'::jsonb));
end $$;

create function public.phase1_post_reply(p_token text,p_request uuid,p_body text,p_files jsonb,p_ip text,p_ua text)
returns boolean language plpgsql security definer set search_path='' as $$
declare r bao_files.replies; s bao_files.slots; prepared jsonb; path text; observed jsonb; f uuid;
  items jsonb:='[]'::jsonb; stamps jsonb:='{}'::jsonb; result jsonb;
begin
 if auth.role() is distinct from 'service_role' then raise exception '権限がありません';end if;
 prepared:=public.phase1_prepare_reply(p_token,p_request,p_body,p_files);
 if (prepared->>'complete')::boolean then return true; end if;
 select * into strict r from bao_files.replies where id=p_request for update;
 perform 1 from public.deals where id=r.deal_id and archived_at is null for update;
 if not found then raise exception '返信できない案件です';end if;
 for s in select * from bao_files.slots where request_id=p_request order by ordinal loop
   path:=r.deal_id::text||'/link/'||s.id::text;
   observed:=bao_files.stamp(path,s.bytes);
   if observed is null then raise exception '保存されていない添付があります';end if;
   stamps:=stamps||jsonb_build_object(s.id::text,observed);
   items:=items||jsonb_build_array(jsonb_build_object('name',s.name,'type',s.media,'size',s.bytes,
     'storage_path',path,'url','/api/case-files/'||s.id::text));
 end loop;
 -- Re-check against wall time after waiting on the case lock. Reuse the
 -- canonical transactional writer for history, turn, version and notification.
 if not exists(select from public.talk_links where id=r.link_id and status='active'
    and expires_at>clock_timestamp()) then raise exception '返信期限切れ';end if;
 result:=public.post_talk_link(p_token,p_body,items,p_ip,p_ua);
 if result->>'success' is distinct from 'true' or result->>'communicationId' is null then raise exception '返信未確認';end if;
 for s in select * from bao_files.slots where request_id=p_request loop
   select id into strict f from public.deal_design_files where deal_id=r.deal_id
     and file_url='/api/case-files/'||s.id::text and storage_path=r.deal_id::text||'/link/'||s.id::text;
   update bao_files.slots set stamp=stamps->s.id::text,file_id=f where id=s.id;
 end loop;
 update bao_files.replies set message=(result->>'communicationId')::uuid where id=p_request;
 return true;
end $$;

revoke all on function public.phase1_prepare_reply(text,uuid,text,jsonb),public.phase1_post_reply(text,uuid,text,jsonb,text,text)
  from public,anon,authenticated;
grant execute on function public.phase1_prepare_reply(text,uuid,text,jsonb),public.phase1_post_reply(text,uuid,text,jsonb,text,text)
  to service_role;

-- Same new authenticated entry point for the two incoming channels.
create function bao_files.incoming_file(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare info jsonb;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then return null;end if;
 select jsonb_build_object('path',f.storage_path,'name',s.name,'bytes',s.bytes,'digest',s.digest,
    'valid',coalesce(s.stamp=bao_files.stamp(f.storage_path,s.bytes),false)) into info
 from bao_files.slots s join bao_files.replies r on r.id=s.request_id and r.message is not null
 join public.deal_design_files f on f.id=s.file_id and f.deal_id=r.deal_id
   and f.file_url='/api/case-files/'||s.id::text and f.storage_path=r.deal_id::text||'/link/'||s.id::text
 where s.id=p_id;
 if found then return info;end if;
 return bao_files.mail_file(p_id);
end $$;

revoke all on function bao_files.incoming_file(uuid) from public,anon,authenticated;
create or replace function public.phase1_case_file(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select bao_files.incoming_file(p_id)
$$;

-- Preserve the existing active-link contract. Invalidated links may show the
-- reason, but do not hand over case and factory identifiers to the browser.
create or replace function public.talk_link_by_token(p_token text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare l public.talk_links; code text;
begin
 if coalesce(length(p_token),0)<32 then return jsonb_build_object('found',false);end if;
 select * into l from public.talk_links where token=p_token;
 if not found then return jsonb_build_object('found',false);end if;
 select deal_code into code from public.deals where id=l.deal_id and archived_at is null;
 if not found or l.status<>'active' then return jsonb_build_object('found',true,'status','cancelled');end if;
 if l.expires_at<=statement_timestamp() then return jsonb_build_object('found',true,'status','expired');end if;
 return jsonb_build_object('found',true,'status','active','dealId',l.deal_id,'dealCode',code,
   'factoryName',(select factory_name from public.factories where id=l.factory_id));
end $$;
