import { imageFormat } from '@/lib/process/file-preview'
import { createHash } from 'node:crypto'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from '@/lib/actions/deal-access'

export const dynamic='force-dynamic'
const common={
  'Cache-Control':'private, no-store, max-age=0',
  'Referrer-Policy':'no-referrer',
  'X-Robots-Tag':'noindex',
  'X-Content-Type-Options':'nosniff',
  'Content-Security-Policy':"default-src 'none'; sandbox",
}
function fail(status:number) {
  const text=status===404?'添付を確認できません。案件と権限を確認してください。':
    status===409?'添付が登録時と一致しません。原本を照合してください。':'添付を取得できません。通信を確認して再試行してください。'
  return new Response(text,{status,headers:{...common,'Content-Type':'text/plain; charset=utf-8'}})
}

export async function GET(request:Request,{params}:{params:Promise<{id:string}>}) {
  const {id}=await params
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))return fail(404)
  try {
    const db=await createClient()
    if(await requireSalesAccess(db))return fail(404)
    const read=()=>db.rpc('phase1_case_file',{p_id:id})
    const {data:file,error}=await read()
    if(error)return fail(502)
    if(!file)return fail(404)
    if(file.valid!==true||typeof file.name!=='string'||typeof file.path!=='string'||
       !file.path.endsWith('/'+id)||!Number.isSafeInteger(file.bytes)||file.bytes<1||file.bytes>52428800)return fail(409)
    // Use the caller's own storage rights, never redirect to a bearer URL.
    if(!/^[0-9a-f-]{36}\/(mail|work|link)\/[0-9a-f-]{36}$/.test(file.path))return fail(409)
    const bucket=file.path.split('/')[1]==='work'?'bao-work-files':'bao-case-files'
    const download=await db.storage.from(bucket).download(file.path)
    if(download.error||!download.data)return fail(502)
    if(download.data.size!==file.bytes)return fail(409)
    const bytes=new Uint8Array(await download.data.arrayBuffer())
    if(createHash('sha256').update(bytes).digest('hex')!==file.digest)return fail(409)
    const current=await read()
    if(current.error)return fail(502)
    if(!current.data)return fail(404)
    if(current.data.valid!==true||current.data.digest!==file.digest||current.data.path!==file.path)return fail(409)
    if(new URL(request.url).searchParams.get('preview')==='1'){
      const raster=imageFormat(bytes)
      if(!raster)return new Response(null,{status:415,headers:common})
      return new Response(download.data,{headers:{...common,'Content-Type':raster,
        'Content-Disposition':'inline','Cross-Origin-Resource-Policy':'same-origin'}})
    }
    const name=file.name.replace(/[\p{Cc}\p{Cf}\\/]/gu,'_').trim()||'attachment'
    const encoded=encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))
    return new Response(download.data,{headers:{...common,'Content-Type':'application/octet-stream',
      'Content-Disposition':"attachment; filename=\"attachment\"; filename*=UTF-8''"+encoded}})
  } catch {
    return fail(502)
  }
}
