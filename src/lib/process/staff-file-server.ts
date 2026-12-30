import { createHash, randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from '@/lib/actions/deal-access'
import { getExtension } from '@/lib/utils/file-classify'
import type { DesignFileRow } from '@/lib/actions/designs'

export type StaffFile = {
  name:string; type:string; size:number; digest:string; category:string|null; comment?:string|null
}
type Registered = Omit<DesignFileRow,'file_category'>
type Database = Awaited<ReturnType<typeof createClient>>
type Slot = {id:string;path:string;stamp:null|{object:string;generation:string};complete?:boolean}
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const digest=/^[a-f0-9]{64}$/
const kinds=/^(?:spec|quote|photo|contract|other|intake_(?:template|artwork)|sample(?:_fix)?_r[1-9]\d?|ship_(?:done|pack|label))$/
const retry='登録を確認できません。同じファイルを選んでもう一度お試しください。'
const changed='登録時のファイルと一致しません。原本と案件を確認してください。'
const denied='この案件の添付を操作できません。担当とログイン状態を確認してください。'
export function fileProblem(reason?:string){
  if(reason==='STAFF_FILE_LOCKED')return 'この工程は確定済みです。工程の記録を確認してください。'
  if(reason==='STAFF_FILE_DENIED')return denied
  if(reason==='STAFF_FILE_CHANGED')return changed
  if(reason==='STAFF_FILE_INPUT')return 'ファイル名・種類・サイズを確認してください。'
  return retry
}
export async function staffStorage(){
  const db=await createClient()
  const error=await requireSalesAccess(db)
  if(error)return {error} as const
  return {db} as const
}
function validSlot(deal:string,s:Slot | null):s is Slot {
  return !!s && uuid.test(s.id) && s.path===deal+'/work/'+s.id &&
    (s.stamp===null || (!!s.stamp && uuid.test(s.stamp.object) && typeof s.stamp.generation==='string' && !!s.stamp.generation))
}

export async function reserve(deal:string,request:string,file:StaffFile):Promise<
  {db:Database;slot:Slot;error?:never}|{db?:never;slot?:never;error:string}
>{
  const access=await staffStorage()
  if(!access.db)return {error:access.error}
  if(!uuid.test(deal)||!uuid.test(request)||!file||typeof file.name!=='string'||!file.name.trim()||
    file.name.length>200||/[\p{Cc}\p{Cf}\\/]/u.test(file.name)||typeof file.type!=='string'||file.type.length>128||
    !Number.isSafeInteger(file.size)||file.size<1||file.size>52428800||typeof file.digest!=='string'||!digest.test(file.digest)||
    (file.category!==null&&(typeof file.category!=='string'||!kinds.test(file.category)))||
    (file.comment!=null&&(typeof file.comment!=='string'||file.comment.length>300)))return {error:fileProblem('STAFF_FILE_INPUT')}
  const {data,error}=await access.db.rpc('phase1_plan_staff_file',{p_deal:deal,p_request:request,p_attributes:{
    name:file.name,type:file.type,size:file.size,digest:file.digest,category:file.category,
    extension:getExtension(file.name)||null,comment:file.comment??null,
  }})
  if(error||!validSlot(deal,data)||typeof data.complete!=='boolean')return {error:fileProblem(error?.message)}
  return {db:access.db,slot:data}
}

// Never accept a path from the browser. Both reads use the caller's storage
// permissions. A missing or changed object cannot become usable evidence.
export async function verifyAndCommit(db:Database,deal:string,slot:Slot,expected:string,size:number,restoreVersion:number|null=null):
  Promise<{data:Registered;error:null}|{data:null;error:string}>{
  if(!validSlot(deal,slot)||!slot.stamp||!digest.test(expected)||!Number.isSafeInteger(size)||size<1||size>52428800)
    return {data:null,error:retry}
  const download=await db.storage.from('bao-work-files').download(slot.path)
  if(download.error||!download.data)return {data:null,error:retry}
  if(download.data.size!==size||createHash('sha256').update(new Uint8Array(await download.data.arrayBuffer())).digest('hex')!==expected)
    return {data:null,error:changed}
  const {data,error}=await db.rpc('phase1_commit_staff_file',{
    p_id:slot.id,p_digest:expected,p_stamp:slot.stamp,p_restore_version:restoreVersion,
  })
  if(error||data?.id!==slot.id||data.deal_id!==deal||data.storage_path!==slot.path||
    data.file_url!=='/api/case-files/'+slot.id||data.file_size_bytes!==size)
    return {data:null,error:fileProblem(error?.message)}
  refreshFiles(deal)
  return {data,error:null}
}

export function refreshFiles(deal:string){
  revalidatePath('/deals/'+deal)
  revalidatePath('/deals/'+deal+'/designs')
}

// Compatibility path for the older gallery and an in-flight intake upload.
export async function storeStaffFile(deal:string, file:File, comment?:string|null, category?:string|null, request:string=randomUUID()){
  const meta={name:file.name,type:file.type,size:file.size,comment,category:category??null,
    digest:createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex')}
  let plan=await reserve(deal,request,meta)
  if(!plan.db)return {data:null,error:plan.error}
  if(!plan.slot.stamp){
    const object=file.slice(0,file.size,'application/octet-stream')
    const up=await plan.db.storage.from('bao-work-files').upload(plan.slot.path,object,{
      cacheControl:'0',upsert:false,metadata:{sha256:meta.digest},contentType:'application/octet-stream',
    })
    if(up.error)return {data:null,error:'添付を保存できませんでした。'+retry}
    plan=await reserve(deal,request,meta)
    if(!plan.db)return {data:null,error:plan.error}
  }
  return verifyAndCommit(plan.db,deal,plan.slot,meta.digest,file.size)
}

export async function restoreFile(deal:string,id:string,version:number){
  const access=await staffStorage()
  if(!access.db)return {error:access.error}
  if(!uuid.test(deal)||!uuid.test(id)||!Number.isSafeInteger(version)||version<1)return {error:denied}
  const {data,error}=await access.db.rpc('phase1_begin_file_restore',{p_deal:deal,p_id:id,p_version:version})
  if(error||data?.id!==id)return {error:fileProblem(error?.message)}
  const saved=await verifyAndCommit(access.db,deal,data,data.digest,data.bytes,version)
  return {error:saved.error}
}
