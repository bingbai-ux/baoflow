// Browser → the signed-in staff member's reserved object. File bytes never
// enter a Next action body, nor are they copied to a public media bucket.
import { createClient } from '@/lib/supabase/client'
import { prepareStaffFile, finishStaffFile } from '@/lib/actions/staff-files'
import { persistentRequestId, workflowRequestKey } from '@/lib/utils/request-key'

export const PROCESS_FILE_MAX_BYTES = 52428800
const fingerprint = async (bytes:ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
  b=>b.toString(16).padStart(2,'0')).join('')

export async function uploadProcessFiles(dealId:string, category:string|null, files:File[]):Promise<number> {
  const supabase=createClient()
  const {data,error}=await supabase.auth.getUser()
  if(error||!data.user)throw Error('ログインを確認してからもう一度お試しください。')
  const keys=new Set<string>()
  for(const file of files){
    if(file.size>PROCESS_FILE_MAX_BYTES)throw Error(`${file.name} は50MBを超えています。`)
    if(file.size===0)throw Error(`${file.name} は空のファイルです。`)
    const meta={name:file.name,size:file.size,type:file.type,category,digest:await fingerprint(await file.arrayBuffer())}
    const hash=await fingerprint(new TextEncoder().encode(JSON.stringify(meta)).buffer)
    const key=workflowRequestKey(data.user.id,`work-file:${dealId}:${hash}`)
    if(keys.has(key))continue
    let request:string
    try{request=await persistentRequestId(sessionStorage,key,meta)}
    catch{throw Error('前回の保存結果を照合できません。ブラウザの保存設定と添付一覧を確認してください。')}
    keys.add(key)
    const plan=await prepareStaffFile(dealId,request,meta)
    if(plan.error||!plan.path)throw Error(file.name+'　'+(plan.error||'登録先を確認できません。'))
    if(!plan.stored){
      // Use application/octet-stream even for SVG/HTML. The raw name,
      // type and size live in the protected database entry only.
      const object=file.slice(0,file.size,'application/octet-stream')
      const up=await supabase.storage.from('bao-work-files').upload(plan.path,object,{
        upsert:false,cacheControl:'0',contentType:'application/octet-stream',metadata:{sha256:meta.digest},
      })
      if(up.error)throw Error(file.name+' の保存結果を確認できません。同じファイルを選び直してください。')
    }
    const result=await finishStaffFile(dealId,request,meta)
    if(result.error)throw Error(file.name+'　'+result.error)
  }
  // A partial batch retry reuses the already registered items too.
  keys.forEach(key=>sessionStorage.removeItem(key))
  return keys.size
}
