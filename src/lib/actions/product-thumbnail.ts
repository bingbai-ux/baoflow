'use server'

import { requireSalesAccess } from './deal-access'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { writeItemImage } from '@/lib/process/item-image'

export async function uploadProductThumbnail(
  productId:string,file:File,expected?:string|null
):Promise<{url:string|null;error:string|null}> {
  const result=await writeItemImage(await createClient(),'product',productId,file,expected)
  if(!result.url)return {url:null,error:result.error}
  revalidatePath('/deals')
  revalidatePath(`/deals/${result.deal}`)
  return {url:result.url,error:null}
}

// Only detach the selected version. A legacy public object may also be
// referenced by a document, an RFQ snapshot or another product.
export async function clearProductThumbnail(productId:string,expected?:string|null):Promise<{success:boolean;error?:string}> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if(denied)return {success:false,error:denied}
  const read=()=>db.from('deal_products').select('deal_id,thumbnail_url').eq('id',productId).maybeSingle()
  const previous=await read()
  if(previous.error||!previous.data)return {success:false,error:'商品の情報を確認できません。'}
  const changed='画像が変更されました。再読み込みして確認してください。'
  if(expected!==undefined && expected!==previous.data.thumbnail_url)return {success:false,error:changed}
  if(!previous.data.thumbnail_url)return {success:true}
  const saved=await db.from('deal_products').update({thumbnail_url:null,updated_at:new Date().toISOString()})
    .eq('id',productId).eq('deal_id',previous.data.deal_id).eq('thumbnail_url',previous.data.thumbnail_url).select('id').single()
  if(saved.error||!saved.data)return {success:false,error:changed}
  const current=await read()
  if(current.error||!current.data||current.data.thumbnail_url!==null)return {success:false,error:changed}
  revalidatePath('/deals')
  revalidatePath(`/deals/${previous.data.deal_id}`)
  return {success:true}
}
