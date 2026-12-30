import {createHash} from 'node:crypto'
import {createClient} from '@/lib/supabase/server'
import {createAdminClient} from '@/lib/supabase/admin'
import {artworkFormat,artworkTypes,artworkDigest,artworkId,MAX_ARTWORK_BYTES} from '@/lib/process/artwork'

export const runtime='nodejs'
const bucket='bao-spec-proofs'
const nonCache={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin'}
const failure=(error:string,status=400)=>Response.json({error},{status,headers:nonCache})
const denied=()=>failure('この版を開けません。案件・宛先・有効期限を確認してください。',403)
const digest=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex')

// The only anonymous operation is a drawing read scoped by an unexpired,
// current confirmation / RFQ. No token is put into the path or query string.
export async function POST(req:Request){
  try {
    const method=req.headers.get('x-bao-file')
    const site=req.headers.get('sec-fetch-site')
    if((site&&site!=='same-origin')||!['read','upload'].includes(method??''))return denied()
    const length=Number(req.headers.get('content-length'))
    if(!Number.isSafeInteger(length)||length<=0||length>(method==='read'?2048:MAX_ARTWORK_BYTES+8192))
      return failure('ファイルは4MBまでです。',413)
    const db=await createClient()
    const service=createAdminClient()
    if(!service)return failure('非公開の書類保管が設定されていません。管理者に連絡してください。',503)
    const objects=service.storage.from(bucket)
    if(method==='read'){
      if(!req.headers.get('content-type')?.startsWith('application/json'))return denied()
      const {id,token=null}=await req.json()
      if(typeof id!=='string'||!artworkId.test(id)||(token!==null&&(typeof token!=='string'||!artworkDigest.test(token))))return denied()
      const actor=token?null:(await db.auth.getUser()).data.user?.id
      if(!token&&!actor)return denied()
      const {data:scope,error}=await service.rpc('phase1_file_path',{p_id:id,p_actor:actor,p_token:token})
      if(error||!scope?.path||!artworkDigest.test(scope.digest))return denied()
      const {data:file,error:missing}=await objects.download(scope.path)
      if(missing||!file||file.size>MAX_ARTWORK_BYTES)return failure('原本を取得できません。保管状態を確認してください。',502)
      const bytes=await file.arrayBuffer()
      const kind=artworkFormat(new Uint8Array(bytes))
      if(!kind||digest(new Uint8Array(bytes))!==scope.digest||!scope.path.endsWith('/'+id+'.'+kind))
        return failure('原本と登録内容が一致しません。承認を中止してください。',409)
      const receipt=await service.rpc('phase1_fetched',{p_id:id,p_actor:actor,p_digest:scope.digest,p_stamp:scope.stamp})
      if(receipt.error||receipt.data!==true)return failure('原本の照合が完了しませんでした。再取得してください。',409)
      return new Response(bytes,{headers:{...nonCache,'Content-Type':artworkTypes[kind],
        'Content-Disposition':`attachment; filename="BAO-${id}.${kind}"`,'Content-Security-Policy':"sandbox; default-src 'none'",
        'X-BAO-Digest':scope.digest}})
    }
    const {data:{user},error:unauthorized}=await db.auth.getUser()
    if(unauthorized||!user||!req.headers.get('content-type')?.startsWith('multipart/form-data'))return denied()
    const form=await req.formData()
    const field=(k:string)=>typeof form.get(k)==='string'?String(form.get(k)).trim():''
    const deal=field('dealId'),variant=field('variantId'),revision=field('revision'),order=field('orderId')||null
    const request=field('requestId'),label=field('version'),file=form.get('file')
    if(![deal,variant,revision,request].every(id=>artworkId.test(id))||(order&&!artworkId.test(order)))return denied()
    if(!label||label.length>80||/:\/\/|[<>]/.test(label))return failure('書類の版を80文字以内で入力してください。')
    if(!(file instanceof File)||file.size>MAX_ARTWORK_BYTES)return failure('4MB以内の原本を選んでください。')
    const args={p_deal_id:deal,p_variant_id:variant,p_revision:revision,p_order_id:order}
    const check=await db.rpc('phase1_upload_scope',args)
    if(check.error||check.data!==true)return denied()
    const bytes=new Uint8Array(await file.arrayBuffer())
    const ext=artworkFormat(bytes,file.type)
    if(!ext)return failure('PDF・PNG・JPEGの原本を選んでください。暗号化や自動実行付きのPDFは登録できません。')
    const sha=digest(bytes)
    // Stable only for an identical retry by this user. The browser never
    // supplies a storage key. Uploads cannot overwrite an existing object.
    const k=digest(JSON.stringify([user.id,deal,variant,revision,order,request,label,sha]))
    const id=`${k.slice(0,8)}-${k.slice(8,12)}-8${k.slice(13,16)}-a${k.slice(17,20)}-${k.slice(20,32)}`
    const path=`${deal}/${variant}/${id}.${ext}`
    const saved=await objects.upload(path,bytes,{upsert:false,contentType:artworkTypes[ext],cacheControl:'0'})
    if(saved.error){
      if(String((saved.error as {statusCode?:string}).statusCode)!=='409')return failure('保管を確認できません。同じ内容で再試行してください。',502)
      const prev=await objects.download(path)
      if(prev.error||!prev.data||digest(new Uint8Array(await prev.data.arrayBuffer()))!==sha)
        return failure('再試行の原本が一致しません。登録履歴を確認してください。',409)
    }
    const result=await service.rpc('phase1_file_register',{...args,p_actor:user.id,p_id:id,p_label:label,p_extension:ext,p_digest:sha})
    if(result.error?.code==='P0001'){
      // A definitive database rejection, never a timeout. Keep an object if
      // another copy of this request registered it in the meantime.
      const discard=await service.rpc('phase1_discard_rejected',{p_id:id})
      if(discard.error)return failure('保管結果を確認できません。登録履歴を確認してください。',502)
      if(discard.data===true){
        const removed=await objects.remove([path])
        if(removed.error)return failure('登録は失敗しました。保管側の照合を管理者に依頼してください。',500)
      }
      return failure(result.error.message,409)
    }
    if(result.error||result.data?.id!==id)return failure('登録結果が不明です。履歴を確認し、同じ内容で再試行してください。',502)
    return Response.json({id,version:label,sha256:sha},{headers:nonCache})
  }catch{
    return failure('書類処理の結果を確認できません。履歴を確認して再試行してください。',502)
  }
}
