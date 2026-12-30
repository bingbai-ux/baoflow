import {handoffId} from '../handoffs/load'
import type { createClient } from '../supabase/server'
import {readPages} from '../supabase/read-pages'

const priority={reply:0,invoice:1,pending:2,revision:3,hold:4,approved:5,settled:6,history:7}
type Stage=keyof typeof priority
export type DocumentPointer={id:string;deal:string;stage:Exclude<Stage,'history'>}
type Summary={
  id:string;company_id:string;deal_id:string;document_type:'quotation'|'invoice';status:'active'|'superseded'|'cancelled'
  created_at:string;title:string|null;number:string;total:string;due:string|null;stage:Stage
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

function validDue(value:unknown){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value))return false
  const day=new Date(value+'T00:00:00Z')
  return Number.isFinite(day.valueOf())&&day.toISOString().slice(0,10)===value
}

const valid=(p:Summary,company:string)=>{
  if(p.company_id!==company||!handoffId.test(p.id)||!handoffId.test(p.deal_id)||
    !['quotation','invoice'].includes(p.document_type)||!['active','superseded','cancelled'].includes(p.status)||
    !Object.hasOwn(priority,p.stage)||(p.status==='active')===(p.stage==='history')||
    typeof p.number!=='string'||!p.number.trim()||typeof p.total!=='string'||!/^\d{1,19}$/.test(p.total)||
    (p.title!==null&&typeof p.title!=='string')||(p.due!==null&&!validDue(p.due)))return false
  if(p.stage==='history'||p.stage==='hold')return true
  return p.document_type==='quotation'?['reply','approved','revision'].includes(p.stage):['pending','invoice','settled'].includes(p.stage)
}

export async function documentList(db:Pick<Awaited<ReturnType<typeof createClient>>,'rpc'>,company:string){
  const {rows,error}=await readPages<Summary>(async(from,to)=>{
    const page=await db.rpc('phase1_customer_documents',{p_active_only:false},{count:'exact'})
      .order('created_at',{ascending:false}).order('id').range(from,to)
    return {data:Array.isArray(page.data)?page.data:null,count:page.count,error:page.error}
  })
  if(error||!rows.every(row=>valid(row,company)))throw Error('共有帳票の一覧を確認できませんでした。')
  return rows.sort((a,b)=>priority[a.stage]-priority[b.stage])
    .map(({id,deal_id,document_type,status,title,number,total,due,stage})=>({id,deal_id,document_type,status,title,number,total,due,stage}))
}
