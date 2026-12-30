import {createClient} from '@/lib/supabase/server'
import {imageLink,imageTable,imageObject,pictureType,pictureBucket,checksum} from '@/lib/process/item-image'

export const dynamic='force-dynamic'
const headers={
  'Cache-Control':'private, no-store, max-age=0',
  'Content-Security-Policy':"default-src 'none'; sandbox",
  'X-Content-Type-Options':'nosniff',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Referrer-Policy':'no-referrer',
}
const fail=(status:number)=>new Response(null,{status,headers})
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export async function GET(_request:Request,{params}:{params:Promise<{kind:string;id:string;version:string}>}) {
  const {kind,id,version}=await params
  if((kind!=='inventory'&&kind!=='product')||!uuid.test(id)||version.length!==101||version[36]!=='_'||
     !uuid.test(version.slice(0,36))||!/^[0-9a-f]{64}$/.test(version.slice(37)))return fail(404)
  try{
    const db=await createClient()
    const auth=await db.auth.getUser()
    if(auth.error||!auth.data.user)return fail(404)
    const url=imageLink(kind,id,version)
    const read=()=>db.from(imageTable(kind)).select(kind==='inventory'?'deal_id,client_id':'deal_id')
      .eq('id',id).eq('thumbnail_url',url).maybeSingle<{deal_id:string|null;client_id?:string|null}>()
    const current=await read()
    if(current.error)return fail(502)
    const row=current.data
    if(!row?.deal_id)return fail(404)
    const path=imageObject(row.deal_id,kind,id,row.client_id,version)
    const file=await db.storage.from(pictureBucket).download(path)
    if(file.error||!file.data)return fail(502)
    const bytes=new Uint8Array(await file.data.arrayBuffer())
    if(checksum(bytes)!==version.slice(37))return fail(409)
    const mime=pictureType(bytes,kind)
    if(!mime)return fail(415)
    const again=await read()
    if(again.error)return fail(502)
    if(!again.data||again.data.deal_id!==row.deal_id||again.data.client_id!==row.client_id)return fail(404)
    return new Response(file.data,{headers:{...headers,'Content-Type':mime,'Content-Disposition':'inline'}})
  }catch{return fail(502)}
}
