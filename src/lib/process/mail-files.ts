import { createHash, randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

export const MAIL_LIMIT=25*1024*1024
export type AttachmentMeta={name:string;type:string;source:string|null}
export type Reserved={id:string;state:'stored'|'pending'|'held';position:number}
type Part=AttachmentMeta & {href:string;size:number|null}
type Outcome='stored'|'held'|'pending'
const digest=(buf:Uint8Array)=>createHash('sha256').update(buf).digest('hex')

function isObject(value:unknown):value is Record<string,unknown>{
  return value!==null && typeof value==='object' && !Array.isArray(value)
}
export function attachmentList(raw:unknown):Part[]|null{
  if(!Array.isArray(raw)||raw.length>200)return null
  const files:Part[]=[]
  for(const row of raw){
    if(!isObject(row))return null
    if(row.content_disposition==='inline')continue
    const name=typeof row.filename==='string'&&row.filename.trim()?row.filename:'file'
    const type=typeof row.content_type==='string'?row.content_type:''
    if(name.length>200 || type.length>128 || /[\p{Cc}\p{Cf}]/u.test(name+type) ||
      (row.id!=null&&(typeof row.id!=='string'||!row.id||row.id.length>120))||
      (row.size!=null&&(!Number.isSafeInteger(row.size)||Number(row.size)<0)))return null
    files.push({name,type,source:typeof row.id==='string'?row.id:null,href:typeof row.download_url==='string'?row.download_url:'',
      size:row.size==null?null:Number(row.size)})
  }
  if(files.length>100 || new Set(files.map(f=>f.source).filter(Boolean)).size!==files.filter(f=>f.source).length)return null
  return files
}

function approvedLocation(href:string,api:string) {
  try {
    const location=new URL(href)
    if(location.username||location.password||location.hash)return false
    const base=new URL(api)
    if(location.origin===base.origin && (base.protocol==='https:' ||
      (base.hostname==='127.0.0.1'&&base.protocol==='http:')))return true
    // Only explicit HTTPS origins controlled by the mail provider. Do not
    // follow redirects or forward provider authorization to signed file URLs.
    const allow=(process.env.RESEND_ATTACHMENT_ORIGINS||'').split(',').map(x=>x.trim())
    return location.protocol==='https:'&&!location.port&&allow.includes(location.origin)
  } catch {return false}
}

export async function boundedBytes(response:Response,maximum:number) {
  if(!response.ok||!response.body||Number(response.headers.get('content-length'))>maximum){
    await response.body?.cancel()
    throw Error('Unusable response')
  }
  const reader=response.body.getReader()
  const chunks:Uint8Array[]=[]
  let size=0
  try {
    for(;;){
      const {done,value}=await reader.read()
      if(done)break
      size+=value.byteLength
      if(size>maximum){await reader.cancel();throw Error('Too large')}
      chunks.push(value)
    }
  } finally {reader.releaseLock()}
  if(!size)throw Error('Empty response')
  return Buffer.concat(chunks,size)
}

type PartInput={db:SupabaseClient;deal:string;email:string;expected:AttachmentMeta;
  part:Reserved;resources:Part[];api:string;deadline:number}
export async function storeMailPart(input:PartInput):Promise<Outcome>{
  const {db,deal,email,part,deadline}=input
  const lease=randomUUID()
  const claim=(release:boolean)=>db.rpc('phase1_claim_mail_part',{p_email_id:email,p_deal_id:deal,p_id:part.id,
    p_lease:lease,p_release:release})
  for(const delay of [0,70,180,400,800]){
    if(Date.now()+delay>deadline)return 'pending'
    if(delay)await new Promise(done=>setTimeout(done,delay))
    const current=await claim(false)
    if(current.error)return 'pending'
    if(current.data==='stored'||current.data==='held')return current.data
    if(current.data==='busy')continue
    if(current.data!=='acquired')return 'pending'
    let state:Outcome='pending'
    try {
      state=await processClaim(input,lease)
      return state
    } finally {
      if(state==='pending')await claim(true)
    }
  }
  return 'pending'
}
async function processClaim(input:PartInput,lease:string):Promise<Outcome>{
  const {db,deal,email,part,expected,resources,api,deadline}=input
  const finish=async(reason:string|null,bytes:Buffer|null):Promise<Outcome>=>{
    const {data,error}=await db.rpc('phase1_receive_part',{p_lease:lease,p_email_id:email,p_deal_id:deal,p_id:part.id,
      p_hold:reason,p_bytes:bytes?.length??null,p_digest:bytes?digest(bytes):null})
    return error||data!==true?'pending':reason?'held':'stored'
  }
  const a=expected.source?resources.find(item=>item.source===expected.source):resources[part.position-1]
  if(!a||a.name!==expected.name||(expected.type&&a.type!==expected.type))return 'pending'
  if(a.size!==null&&(a.size>MAIL_LIMIT||a.size===0))return finish('size',null)
  if(!approvedLocation(a.href,api))return 'pending'
  const remaining=deadline-Date.now()
  if(remaining<1000)return 'pending'
  try {
    const data=await fetch(a.href,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(Math.min(12000,remaining))})
    const bytes=await boundedBytes(data,MAIL_LIMIT)
    if(a.size!==null && bytes.length!==a.size)return 'pending'
    const path=deal+'/mail/'+part.id
    const bucket=db.storage.from('bao-case-files')
    // Even if an upload times out, the provider may have saved it. The stable
    // slot and readback let a retry recover it without upsert or deletion.
    const {error}=await bucket.upload(path,bytes,{contentType:'application/octet-stream',upsert:false,cacheControl:'0'})
    const current=await bucket.download(path)
    if(current.error||!current.data)return 'pending'
    if(current.data.size!==bytes.length||digest(new Uint8Array(await current.data.arrayBuffer()))!==digest(bytes)){
      return error?'pending':finish('integrity',null)
    }
    return await finish(null,bytes)
  }catch{return 'pending'}
}
