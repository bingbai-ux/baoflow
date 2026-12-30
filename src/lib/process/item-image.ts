import {createHash,randomUUID} from 'node:crypto'
import {imageFormat} from '@/lib/process/file-preview'
import {requireSalesAccess} from '@/lib/actions/deal-access'
import type {createClient} from '@/lib/supabase/server'

type DB=Awaited<ReturnType<typeof createClient>>
export type ImageSource='inventory'|'product'
export const pictureBucket='bao-item-images'
export const imageTable=(kind:ImageSource)=>kind==='inventory'?'inventory_items':'deal_products'
export const imageLink=(kind:ImageSource,id:string,version:string)=>`/api/item-images/${kind}/${id}/${version}`
export const imageObject=(deal:string,kind:ImageSource,id:string,client:string|null|undefined,version:string)=>
  [deal,kind,id,kind==='inventory'&&client?client:'_',version].join('/')

export function pictureType(bytes:Uint8Array,kind:ImageSource) {
  const passive=imageFormat(bytes)
  if(passive||kind==='inventory'||bytes.length<26)return passive
  if(bytes[0]===66&&bytes[1]===77)return 'image/bmp'
  if(String.fromCharCode(...bytes.subarray(4,8))==='ftyp') {
    const brand=String.fromCharCode(...bytes.subarray(8,12))
    if(['heic','heix','hevc','hevx'].includes(brand))return 'image/heic'
    if(['mif1','msf1'].includes(brand))return 'image/heif'
  }
  return null
}

export const checksum=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')

const changed='写真または担当先が変わりました。再読み込みして確認してください。'
const uncertain='保存結果を確認できませんでした。再登録する前に最新の写真を確認してください。'
export async function writeItemImage(db:DB,kind:ImageSource,id:string,file:File,expected?:string|null) {
  const denied=await requireSalesAccess(db)
  if(denied)return {error:denied}
  if(!file||!file.size||typeof file.arrayBuffer!=='function')return {error:'写真を選択してください。'}
  const max=kind==='inventory'?10:50
  if(file.size>max*1024*1024)return {error:`${max}MB以下の画像にしてください。`}
  const bytes=new Uint8Array(await file.arrayBuffer())
  const format=pictureType(bytes,kind)
  if(!format||format!==file.type&&file.type&&file.type!=='application/octet-stream')
    return {error:'画像の内容と形式を確認してください。PNG・JPEG・GIF・WebPに対応しています。'}
  const table=imageTable(kind)
  const select=()=>db.from(table).select(kind==='inventory'?'deal_id,client_id,thumbnail_url':'deal_id,thumbnail_url')
    .eq('id',id).maybeSingle<{deal_id:string|null;client_id?:string|null;thumbnail_url:string|null}>()
  const {data:prior,error}=await select()
  if(error||!prior?.deal_id)return {error:'写真の保存には案件への紐付けが必要です。'}
  if(expected!==undefined && expected!==prior.thumbnail_url)return {error:changed}
  const deal=prior.deal_id
  const check=await db.from('deals').select('id').eq('id',deal).is('archived_at',null).maybeSingle()
  if(check.error||!check.data)return {error:'有効な案件を確認できません。'}
  const digest=checksum(bytes),version=randomUUID()+'_'+digest
  const path=imageObject(deal,kind,id,prior.client_id,version)
  const url=imageLink(kind,id,version)
  const bucket=db.storage.from(pictureBucket)
  const discard=async(reason:string)=>{
    try{
      const result=await bucket.remove([path])
      if(!result.error&&result.data?.some(item=>item.name===path))return {error:reason+' 新しいアップロードを取り消しました。'}
    }catch{}
    return {error:reason+' 非公開の一時画像を取り消せたか確認できません。管理者に確認してください。'}
  }
  try{
    const object=file.slice(0,file.size,'application/octet-stream')
    const uploaded=await bucket.upload(path,object,{upsert:false,cacheControl:'0',contentType:'application/octet-stream',metadata:{sha256:digest}})
    if(uploaded.error)return {error:'非公開の保管先に画像を保存できませんでした。'}
    const stored=await bucket.download(path)
    if(stored.error||!stored.data||stored.data.size!==bytes.length||checksum(new Uint8Array(await stored.data.arrayBuffer()))!==digest){
      return discard('保管した写真と元画像が一致することを確認できません。')
    }
    // Compare the displayed version, not just the item ID. A slow upload
    // must never replace a colleague's more recent selection.
    let update=db.from(table).update({thumbnail_url:url,updated_at:new Date().toISOString()}).eq('id',id).eq('deal_id',deal)
    if(kind==='inventory')update=prior.client_id?update.eq('client_id',prior.client_id):update.is('client_id',null)
    update=prior.thumbnail_url==null?update.is('thumbnail_url',null):update.eq('thumbnail_url',prior.thumbnail_url)
    const written=await update.select('id').maybeSingle()
    const current=await select()
    if(current.error||!current.data)return {error:uncertain}
    if(current.data.deal_id!==deal||current.data.client_id!==prior.client_id||current.data.thumbnail_url!==url){
      if(!written.error && written.data)return {error:changed}
      if(written.error&&!written.error.code)return {error:uncertain}
      return discard(written.error?'写真の登録に失敗しました。':changed)
    }
    return {deal,url,error:null}
  }catch{return {error:uncertain}}
}
