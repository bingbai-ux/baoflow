-- New staff uploads only. Keep legacy URLs, intake/sample/shipment categories
-- and the same design-file index. Never grant a browser a bucket write key.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
 values('bao-work-files','bao-work-files',false,52428800,array['application/octet-stream']);

create table bao_files.staff_parts (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  actor uuid not null references public.profiles(id),
  deal_id uuid not null references public.deals(id),
  client_id uuid,
  attributes jsonb not null,
  file_id uuid unique references public.deal_design_files(id),
  stamp jsonb,
  created_at timestamptz not null default clock_timestamp(),
  registered_at timestamptz,
  withdrawn_at timestamptz,
  withdrawn_by uuid references public.profiles(id),
  previous jsonb,
  restore_by uuid, restore_until timestamptz,
  check(file_id is null or file_id=id),
  check((registered_at is null)=(stamp is null)),
  check((file_id is not null)=(registered_at is not null and withdrawn_at is null)),
  check((withdrawn_at is null)=(withdrawn_by is null) and (withdrawn_at is null)=(previous is null))
);
create index staff_parts_by_case on bao_files.staff_parts(deal_id);
create index withdrawn_case_files on bao_files.staff_parts(deal_id,withdrawn_at desc) where withdrawn_at is not null;
alter table bao_files.staff_parts enable row level security;
revoke all on bao_files.staff_parts from public,anon,authenticated;

create table bao_files.staff_file_events (
  seq bigint generated always as identity primary key,
  part_id uuid not null references bao_files.staff_parts(id),
  happened_at timestamptz not null default clock_timestamp(),
  actor uuid not null references public.profiles(id),
  kind text not null check(kind in ('registered','withdrawn','restored')),
  version_number integer not null,
  unique(part_id,kind,version_number)
);
alter table bao_files.staff_file_events enable row level security;
revoke all on bao_files.staff_file_events from public,anon,authenticated;

-- Writes are performed as the signed-in user. No service key or public
-- fallback is required. The metadata is not trusted as the file digest:
-- the server reads the actual bytes before commit and again at download.
create function bao_files.work_stamp(s bao_files.staff_parts) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('object',o.id,'generation',o.version)
 from storage.objects o join storage.buckets b on b.id=o.bucket_id and not b.public
 where o.bucket_id='bao-work-files' and o.name=s.deal_id::text||'/work/'||s.id::text
   and o.owner_id=s.actor::text and nullif(o.version,'') is not null
   and o.metadata->>'size'=s.attributes->>'size'
   and o.metadata->>'mimetype'='application/octet-stream'
   and o.user_metadata->>'sha256'=s.attributes->>'digest'
   and to_jsonb(o)->>'archived_at' is null and to_jsonb(o)->>'is_delete_marker' is distinct from 'true'
 order by o.updated_at desc,o.id limit 1
$$;

-- The old screens already freeze confirmed evidence. Enforce the same
-- boundary when an upload finishes late or another tab tries to undo it.
-- The caller holds the deal lock shared with the existing step commands.
create function bao_files.editable(d uuid, k text) returns boolean
language plpgsql stable security definer set search_path='' as $$
begin
 if k is null or k in ('spec','quote','photo','contract','other') then return true; end if;
 if k in ('intake_template','intake_artwork') then
   return not exists(select from public.deal_intakes t where t.deal_id=d and
     (t.production_started_at is not null or case k when 'intake_template' then t.template_received_at is not null
       else t.artwork_received_at is not null end));
 end if;
 if k~'^sample(_fix)?_r[1-9][0-9]?$' then
   return not exists(select from public.deal_productions p where p.deal_id=d and p.started_on is not null)
     and exists(select from public.sample_rounds r where r.deal_id=d and r.round=substring(k,'[0-9]+$')::int
       and case when k like 'sample_fix%' then r.result='revise' else r.completed_at is null end
       and not exists(select from public.sample_rounds m where m.deal_id=d and m.round>r.round));
 end if;
 if k in ('ship_done','ship_pack','ship_label') then
   return not exists(select from public.deal_shipments s where s.deal_id=d and (s.shipped_on is not null
     or case k when 'ship_done' then s.completion_received_at is not null else s.packed_at is not null end));
 end if;
 return false;
end $$;

create function public.phase1_plan_staff_file(p_deal uuid,p_request uuid,p_attributes jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  d public.deals; s bao_files.staff_parts; v jsonb:=p_attributes; path text; observed jsonb;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception 'STAFF_FILE_DENIED';end if;
 if p_request is null or jsonb_typeof(v) is distinct from 'object' or octet_length(v::text)>4096
    or not (v ?& array['name','type','size','digest','category','extension','comment'])
    or v-array['name','type','size','digest','category','extension','comment']<>'{}'::jsonb
    or jsonb_typeof(v->'name')<>'string' or length(v->>'name') not between 1 and 200
    or btrim(v->>'name')='' or v->>'name'~'[[:cntrl:]/\\]'
    or jsonb_typeof(v->'type')<>'string' or length(v->>'type')>128 or v->>'type'~'[[:cntrl:]]'
    or jsonb_typeof(v->'size')<>'number' or v->>'size'!~'^[1-9][0-9]{0,7}$' or (v->>'size')::numeric>52428800
    or jsonb_typeof(v->'digest')<>'string' or v->>'digest'!~'^[0-9a-f]{64}$'
    or jsonb_typeof(v->'extension') not in ('string','null') or length(v->>'extension')>200
    or jsonb_typeof(v->'category') not in ('string','null')
    or jsonb_typeof(v->'comment') not in ('string','null') or length(v->>'comment')>300
 then raise exception 'STAFF_FILE_INPUT';end if;
 select * into d from public.deals where id=p_deal and archived_at is null for update;
 if not found then raise exception 'STAFF_FILE_DENIED';end if;
 select * into s from bao_files.staff_parts where request_id=p_request for update;
 if found then
   if s.deal_id<>d.id or s.client_id is distinct from d.client_id or s.actor<>auth.uid() or s.attributes<>v
     or s.withdrawn_at is not null then raise exception 'STAFF_FILE_CHANGED';end if;
 else
   insert into bao_files.staff_parts(request_id,actor,deal_id,client_id,attributes)
     values (p_request,auth.uid(),d.id,d.client_id,v) returning * into s;
 end if;
 if s.file_id is null and not bao_files.editable(d.id,v->>'category') then raise exception 'STAFF_FILE_LOCKED';end if;
 path:=d.id::text||'/work/'||s.id::text;
 observed:=bao_files.work_stamp(s);
 if s.file_id is not null and observed is distinct from s.stamp then raise exception 'STAFF_FILE_CHANGED';end if;
 return jsonb_build_object('id',s.id,'path',path,'stamp',observed,'actor',s.actor,'complete',s.file_id is not null);
end $$;

-- The server checks bytes and digest with a private download. Recheck the
-- caller, company, locked step and exact storage generation before publishing.
create function public.phase1_commit_staff_file(p_id uuid,p_digest text,p_stamp jsonb,p_restore_version integer default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  d public.deals; s bao_files.staff_parts; v jsonb; path text; ver integer; f public.deal_design_files;
 p_actor uuid:=auth.uid(); p_restore boolean:=p_restore_version is not null;
begin
 if p_actor is null or not coalesce(public.is_staff(),false) then
   raise exception 'STAFF_FILE_DENIED';end if;
 select * into d from public.deals where id=(select deal_id from bao_files.staff_parts where id=p_id)
   and archived_at is null for update;
 if not found then raise exception 'STAFF_FILE_DENIED';end if;
 select * into strict s from bao_files.staff_parts where id=p_id for update;
 if s.client_id is distinct from d.client_id or (not p_restore and s.actor<>p_actor) then
   raise exception 'STAFF_FILE_DENIED';end if;
 v:=s.attributes;
 path:=d.id::text||'/work/'||s.id::text;
 if p_digest is distinct from v->>'digest' or p_stamp is null or
    p_stamp is distinct from bao_files.work_stamp(s) or
    (s.stamp is not null and s.stamp<>p_stamp) then raise exception 'STAFF_FILE_CHANGED';end if;
 if s.file_id is not null then
   select * into strict f from public.deal_design_files where id=s.file_id and deal_id=d.id and storage_path=path;
   return to_jsonb(f);
 end if;
 if p_restore and (s.restore_by is distinct from p_actor or coalesce(s.restore_until<=clock_timestamp(),true)) then
   raise exception 'STAFF_FILE_DENIED';end if;
 if p_restore is distinct from (s.withdrawn_at is not null) or
    (p_restore and (s.previous->>'version_number')::integer is distinct from p_restore_version) then raise exception 'STAFF_FILE_CHANGED';end if;
 if not bao_files.editable(d.id,v->>'category') then raise exception 'STAFF_FILE_LOCKED';end if;
 select greatest(coalesce((select max(version_number) from public.deal_design_files where deal_id=d.id),0),
   coalesce((select max(e.version_number) from bao_files.staff_file_events e join bao_files.staff_parts p on p.id=e.part_id where p.deal_id=d.id),0))+1 into ver;
 insert into public.deal_design_files(id,deal_id,file_url,storage_path,file_name,file_type,file_extension,file_size_bytes,
   version_number,category,comment,uploaded_by_user_id,thumbnail_generated)
 values(s.id,d.id,'/api/case-files/'||s.id::text,path,v->>'name',nullif(v->>'type',''),v->>'extension',(v->>'size')::bigint,
   ver,case when p_restore then s.previous->>'category' else v->>'category' end,
   case when p_restore then s.previous->>'comment' else v->>'comment' end,s.actor,false)
 returning * into f;
 update bao_files.staff_parts set file_id=s.id,stamp=p_stamp,registered_at=coalesce(registered_at,clock_timestamp()),
   withdrawn_at=null,withdrawn_by=null,previous=null,restore_by=null,restore_until=null where id=s.id;
 insert into bao_files.staff_file_events(part_id,actor,kind,version_number)
   values(s.id,p_actor,case when p_restore then 'restored' else 'registered' end,ver);
 return to_jsonb(f);
end $$;

create function public.phase1_withdraw_staff_file(p_id uuid,p_version integer) returns boolean
language plpgsql security definer set search_path='' as $$
declare d public.deals; f public.deal_design_files; s bao_files.staff_parts;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception 'STAFF_FILE_DENIED';end if;
 select * into d from public.deals where id=(select deal_id from bao_files.staff_parts where id=p_id)
   and archived_at is null for update;
 if not found then raise exception 'STAFF_FILE_DENIED';end if;
 select * into strict s from bao_files.staff_parts where id=p_id for update;
 if d.client_id is distinct from s.client_id then raise exception 'STAFF_FILE_DENIED';end if;
 if s.withdrawn_at is not null and p_version=(s.previous->>'version_number')::integer then return true;end if;
 select * into f from public.deal_design_files where id=s.file_id and deal_id=d.id for update;
 if not found or f.version_number is distinct from p_version then raise exception 'STAFF_FILE_CHANGED';end if;
 if f.is_final or not bao_files.editable(d.id,f.category) then raise exception 'STAFF_FILE_LOCKED';end if;
 update bao_files.staff_parts set file_id=null,withdrawn_at=clock_timestamp(),withdrawn_by=auth.uid(),previous=to_jsonb(f)
   where id=p_id;
 insert into bao_files.staff_file_events(part_id,actor,kind,version_number) values(s.id,auth.uid(),'withdrawn',f.version_number);
 delete from public.deal_design_files where id=s.id and deal_id=d.id;
 return true;
end $$;

create function public.phase1_withdrawn_staff_files(p_deal uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception 'STAFF_FILE_DENIED';end if;
 return (select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.attributes->>'name',
   'bytes',(s.attributes->>'size')::bigint,'digest',s.attributes->>'digest','stamp',s.stamp,
   'version',(s.previous->>'version_number')::integer,'at',s.withdrawn_at,
   'editable',bao_files.editable(d.id,s.previous->>'category')) order by s.withdrawn_at desc,s.id),'[]'::jsonb)
   from bao_files.staff_parts s join public.deals d on d.id=s.deal_id and d.client_id is not distinct from s.client_id
   where d.id=p_deal and d.archived_at is null and s.withdrawn_at is not null);
end $$;

-- No direct edits to the binding of a private file. A normal gallery item's
-- label/comment may still change. Reserved categories cannot be repurposed.
create function bao_files.guard_private_file() returns trigger
language plpgsql set search_path='' as $$
begin
 if old.file_url like '/api/case-files/%' and
    (to_jsonb(new)-array['comment','category','updated_at']<>to_jsonb(old)-array['comment','category','updated_at']
      or (new.category is distinct from old.category and
        (coalesce(new.category,'other') not in ('spec','quote','photo','contract','other') or
         coalesce(old.category,'other') not in ('spec','quote','photo','contract','other'))))
 then raise exception 'STAFF_FILE_LOCKED';end if;
 if old.file_url not like '/api/case-files/%' and new.file_url like '/api/case-files/%'
 then raise exception 'STAFF_FILE_LOCKED';end if;
 return new;
end $$;
create trigger phase1_protect_private_files before update on public.deal_design_files
  for each row execute function bao_files.guard_private_file();
create policy phase1_private_file_registration on public.deal_design_files as restrictive for insert to authenticated
 with check (file_url not like '/api/case-files/%' and coalesce(storage_path,'')!~'^[0-9a-f-]{36}/(work|mail|link)/');
create policy phase1_private_file_removal on public.deal_design_files as restrictive for delete to authenticated
 using (file_url not like '/api/case-files/%');

revoke all on all functions in schema bao_files from public,anon,authenticated;
revoke all on function public.phase1_plan_staff_file(uuid,uuid,jsonb),
 public.phase1_commit_staff_file(uuid,text,jsonb,integer),
 public.phase1_withdraw_staff_file(uuid,integer), public.phase1_withdrawn_staff_files(uuid)
 from public,anon,authenticated;
grant execute on function public.phase1_plan_staff_file(uuid,uuid,jsonb),public.phase1_withdraw_staff_file(uuid,integer),
 public.phase1_withdrawn_staff_files(uuid) to authenticated;
grant execute on function public.phase1_commit_staff_file(uuid,text,jsonb,integer) to authenticated;

-- Authorised, immutable snapshot lookups for the existing download endpoint.
create or replace function public.phase1_case_file(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare info jsonb;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then return null;end if;
 select jsonb_build_object('path',f.storage_path,'name',s.attributes->>'name',
   'bytes',(s.attributes->>'size')::bigint,'digest',s.attributes->>'digest',
   'valid',coalesce(s.stamp=bao_files.work_stamp(s),false))
 into info from bao_files.staff_parts s
 join public.deals d on d.id=s.deal_id and d.client_id is not distinct from s.client_id
 join public.deal_design_files f on f.id=s.file_id and f.deal_id=d.id
   and f.file_url='/api/case-files/'||s.id::text and f.storage_path=d.id::text||'/work/'||s.id::text
 where s.id=p_id;
 if found then return info;end if;
 return bao_files.incoming_file(p_id);
end $$;

-- A withdrawn object has no general read path. Only the staff member
-- explicitly restoring this version can read it for the two-minute check.
create function public.phase1_begin_file_restore(p_deal uuid,p_id uuid,p_version integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s bao_files.staff_parts; d public.deals;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception 'STAFF_FILE_DENIED';end if;
 select * into d from public.deals where id=p_deal and archived_at is null for update;
 if not found then raise exception 'STAFF_FILE_DENIED';end if;
 select * into s from bao_files.staff_parts where id=p_id and deal_id=d.id and client_id is not distinct from d.client_id
   and withdrawn_at is not null and (previous->>'version_number')::integer=p_version for update;
 if not found or s.stamp is distinct from bao_files.work_stamp(s) then raise exception 'STAFF_FILE_CHANGED';end if;
 if not bao_files.editable(d.id,s.previous->>'category') then raise exception 'STAFF_FILE_LOCKED';end if;
 update bao_files.staff_parts set restore_by=auth.uid(),restore_until=clock_timestamp()+interval '2 minutes' where id=p_id;
 return jsonb_build_object('id',p_id,'path',d.id::text||'/work/'||p_id::text,'stamp',s.stamp,
   'digest',s.attributes->>'digest','bytes',(s.attributes->>'size')::bigint);
end $$;

create function public.phase1_work_access(path text,writing boolean) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare s bao_files.staff_parts; d public.deals;
begin
 if auth.uid() is null or not coalesce(public.is_staff(),false) or writing is null or path is null
   or path!~'^[0-9a-f-]{36}/work/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return false;end if;
 select * into s from bao_files.staff_parts where id=split_part(path,'/',3)::uuid;
 if not found or path<>s.deal_id::text||'/work/'||s.id::text then return false;end if;
 select * into d from public.deals where id=s.deal_id and client_id is not distinct from s.client_id;
 if not found then return false;end if;
 if s.registered_at is null then
   return d.archived_at is null and s.actor=auth.uid() and bao_files.editable(d.id,s.attributes->>'category');
 end if;
 if writing or s.stamp is distinct from bao_files.work_stamp(s) then return false;end if;
 if s.withdrawn_at is not null then
   return coalesce(s.restore_by=auth.uid() and s.restore_until>statement_timestamp() and d.archived_at is null,false);
 end if;
 return coalesce((public.phase1_case_file(s.id)->>'valid')::boolean,false);
end $$;

revoke all on function public.phase1_work_access(text,boolean),public.phase1_begin_file_restore(uuid,uuid,integer)
  from public,anon,authenticated;
grant execute on function public.phase1_work_access(text,boolean),public.phase1_begin_file_restore(uuid,uuid,integer) to authenticated;
create policy phase1_work_read on storage.objects for select to authenticated
 using (bucket_id='bao-work-files' and public.phase1_work_access(name,false));
create policy phase1_work_write on storage.objects for insert to authenticated
 with check (bucket_id='bao-work-files' and public.phase1_work_access(name,true));
create policy phase1_work_restrict_read on storage.objects as restrictive for select to authenticated
 using (case when bucket_id='bao-work-files' then public.phase1_work_access(name,false) else true end);
create policy phase1_work_restrict_write on storage.objects as restrictive for insert to authenticated
 with check (case when bucket_id='bao-work-files' then public.phase1_work_access(name,true) else true end);
create policy phase1_work_no_anon on storage.objects as restrictive for all to anon
 using (bucket_id<>'bao-work-files') with check (bucket_id<>'bao-work-files');
create policy phase1_work_no_edit on storage.objects as restrictive for update to authenticated
 using (bucket_id<>'bao-work-files') with check (bucket_id<>'bao-work-files');
create policy phase1_work_no_delete on storage.objects as restrictive for delete to authenticated
 using (bucket_id<>'bao-work-files');
