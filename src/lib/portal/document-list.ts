import {validDue} from './document-review'
import {handoffId} from '../handoffs/load'
import type { createClient } from '../supabase/server'
import {readPages} from '../supabase/read-pages'

const priority={reply:0,invoice:1,pending:2,revision:3,hold:4,approved:5,settled:6,history:7}
type Stage=keyof typeof priority
export type DocumentPointer={id:string;deal:string;stage:Exclude<Stage,'history'>}
type Summary={
  id:string;company_id:string;deal_id:string;document_type:'quotation'|'invoice';status:'active'|'superseded'|'cancelled'
  created_at:string;record_count:number;title:string|null;number:string|null;total:string|null;due:string|null;stage:Stage
}

export function documentPointer(value:unknown,deal:string):DocumentPointer|null{
  if(value===null)return null
  const raw=value as Partial<DocumentPointer>|undefined
  if(!raw||raw.deal!==deal||typeof raw.id!=='string'||!handoffId.test(raw.id)||
    typeof raw.stage!=='string'||!Object.hasOwn(priority,raw.stage)||String(raw.stage)==='history'){
    throw Error('見積・請求の対応状況を確認できません。再読込してください。')
  }
  return {id:raw.id,deal,stage:raw.stage}
}

const valid=(p:Summary,company:string)=>{
  if(p.company_id!==company||!handoffId.test(p.id)||!handoffId.test(p.deal_id)||
    !['quotation','invoice'].includes(p.document_type)||!['active','superseded','cancelled'].includes(p.status)||
    !Object.hasOwn(priority,p.stage)||(p.status==='active')===(p.stage==='history')||
    (p.number!==null&&(typeof p.number!=='string'||!p.number.trim()))||
    (p.total!==null&&(typeof p.total!=='string'||!/^\d{1,19}$/.test(p.total)))||
    (p.title!==null&&typeof p.title!=='string')||(p.due!==null&&!validDue(p.due)))return false
  if(p.stage==='history'||p.stage==='hold')return true
  if(!p.number||!p.total||(p.document_type==='invoice'&&!p.due))return false
  return p.document_type==='quotation'?['reply','approved','revision'].includes(p.stage):['pending','invoice','settled'].includes(p.stage)
}

export async function documentList(db:Pick<Awaited<ReturnType<typeof createClient>>,'rpc'>,company:string){
  const {rows,error}=await readPages<Summary>(async(from,to)=>{
    const page=await db.rpc('phase1_customer_documents',{p_active_only:false,p_from:from,p_size:to-from+1})
    const data:Summary[]|null=Array.isArray(page.data)?page.data:null
    const total=data?.length?data[0].record_count:0
    const consistent=Number.isSafeInteger(total)&&total>=0&&data&&data.length<=to-from+1&&
      data.every(row=>row.record_count===total)
    return {data,count:consistent?total:null,error:page.error}
  })
  if(error||!rows.every(row=>valid(row,company)))throw Error('共有帳票の一覧を確認できませんでした。')
  return rows.sort((a,b)=>priority[a.stage]-priority[b.stage])
    .map(({id,document_type,status,title,number,total,due,stage})=>({id,document_type,status,title,number,total,due,stage}))
}
