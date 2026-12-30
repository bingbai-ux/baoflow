-- Never rewrite or delete an existing public link in this migration. The
-- old mapping stays usable until a separate, approved migration of originals.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('bao-item-images','bao-item-images',false,52428800,array['application/octet-stream']);

-- Bind the exact version, parent case and (for inventory) customer to the
-- object. The original URL can neither name a new customer nor a new item.
create function public.phase1_image_access(object_name text,operation text)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare
  parts text[]:=string_to_array(object_name,'/'); deal uuid; subject uuid;
  customer uuid; link text; active boolean; staff boolean; current_image boolean;
begin
  if auth.uid() is null or object_name is null or length(object_name)>300 or
    cardinality(parts)<>5 or parts[2] not in ('inventory','product') or
    parts[1]!~'^[a-f0-9-]{36}$' or parts[3]!~'^[a-f0-9-]{36}$'
    or parts[5]!~'^[a-f0-9-]{36}_[a-f0-9]{64}$'
  then return false; end if;
  deal:=parts[1]::uuid; subject:=parts[3]::uuid;
  if parts[1]<>deal::text or parts[3]<>subject::text or split_part(parts[5],'_',1)<>(split_part(parts[5],'_',1)::uuid)::text
  then return false; end if;
  staff:=public.is_staff();
  if parts[2]='inventory' then
    select i.client_id,i.thumbnail_url,d.archived_at is null into customer,link,active
    from public.inventory_items i join public.deals d on d.id=i.deal_id
    where i.id=subject and d.id=deal and i.client_id is not distinct from d.client_id;
    if not found or parts[4]<>coalesce(customer::text,'_') or
      not (staff or coalesce(customer=any(bao_warehouse.client_ids()),false)) then return false; end if;
  else
    if not staff or parts[4]<>'_' then return false; end if;
    select p.thumbnail_url,d.archived_at is null into link,active
    from public.deal_products p join public.deals d on d.id=p.deal_id where p.id=subject and d.id=deal;
    if not found then return false; end if;
  end if;
  current_image:=link is not distinct from '/api/item-images/'||parts[2]||'/'||parts[3]||'/'||parts[5];
  if operation='insert' then return staff and active and not current_image; end if;
  if operation='read' and current_image then return true; end if;
  if operation in ('read','discard') and staff and active and not current_image then
    -- The author can inspect an upload before registration or remove it on
    -- a confirmed save failure. They cannot discard a linked image.
    return exists(select from storage.objects where bucket_id='bao-item-images' and name=object_name
      and owner_id=auth.uid()::text and created_at>statement_timestamp()-interval '10 minutes');
  end if;
  return false;
exception when invalid_text_representation then return false;
end $$;
revoke all on function public.phase1_image_access(text,text) from public,anon,authenticated;
grant execute on function public.phase1_image_access(text,text) to authenticated;
create policy phase1_item_photo_read on storage.objects for select to authenticated
 using(bucket_id='bao-item-images' and public.phase1_image_access(name,'read'));
create policy phase1_item_photo_insert on storage.objects for insert to authenticated
 with check(bucket_id='bao-item-images' and public.phase1_image_access(name,'insert'));
create policy phase1_item_photo_discard on storage.objects for delete to authenticated
 using(bucket_id='bao-item-images' and public.phase1_image_access(name,'discard'));
create policy phase1_item_photo_restrict_read on storage.objects as restrictive for select to authenticated
 using(case when bucket_id='bao-item-images' then public.phase1_image_access(name,'read') else true end);
create policy phase1_item_photo_restrict_write on storage.objects as restrictive for insert to authenticated
 with check(case when bucket_id='bao-item-images' then public.phase1_image_access(name,'insert') else true end);
create policy phase1_item_photo_restrict_delete on storage.objects as restrictive for delete to authenticated
 using(case when bucket_id='bao-item-images' then public.phase1_image_access(name,'discard') else true end);
create policy phase1_item_photo_no_replacement on storage.objects as restrictive for update to authenticated
 using(bucket_id<>'bao-item-images') with check(bucket_id<>'bao-item-images');
create policy phase1_item_photo_no_anon on storage.objects as restrictive for all to anon
 using(bucket_id<>'bao-item-images') with check(bucket_id<>'bao-item-images');
