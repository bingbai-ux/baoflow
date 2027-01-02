import type { createClient } from '../supabase/server'

export const deliveryFilters={all:'すべて',unknown:'結果不明',rejected:'受付拒否',pending:'処理中'} as const
export const deliverySources={
  talk:'トークのメール', rfq:'工場への見積依頼', sample:'試作費請求', invoice:'請求書', quotation:'見積書',
  terms:'顧客向け書類', storage:'保管料請求', shipping:'配送・検収',
  confirmation:'商品内容の確認', offer:'見積の提示', agreement:'請求・契約の依頼',
  confirmation_reply:'商品確認の回答通知', offer_reply:'見積の回答通知',
  agreement_reply:'契約成立の社内通知', agreement_buyer:'顧客への契約成立通知',
  receipt:'受領確認の依頼', delivery_note:'受領後の納品書', dispatch:'発送のお知らせ', resend:'自分が再送した書類',
} as const
export const deliveryRoute='/analytics/operations/delivery'
export type ReviewFilter=keyof typeof deliveryFilters
type Entry={
  status:'unknown'|'rejected'|'attempting'|'reserved'
  kind:keyof typeof deliverySources; owner:string|null; started:string
  dealId:string|null; code:string|null; number:string|null
  talkFactory?:string|null;archived:boolean; inactive:boolean; orderId:string|null; planId:string|null; storageDocument:string|null
}
export type DeliveryReview={asOf:string;counts:Record<ReviewFilter,number>;rows:Entry[]}
export const reviewSize=25
const instant=(v:unknown)=>typeof v==='string'&&Number.isFinite(Date.parse(v))
const uuid=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const identifier=(v:unknown)=>v===null||typeof v==='string'&&uuid.test(v)
const group=(status:Entry['status'])=>status==='attempting'||status==='reserved'?'pending':status
export function reviewTarget(r:Entry){
  if(r.kind==='storage')return r.storageDocument?'/inventory?tab=fees&invoice='+r.storageDocument:null
  if(!r.dealId)return null
  const deal='/deals/'+r.dealId
  if(r.kind==='talk')return deal+'?panel=talk'+(r.talkFactory?'&forFactory='+r.talkFactory:'')
  if(r.archived)return deal
  if(r.kind==='confirmation'||r.kind==='confirmation_reply')return deal+'?step=3'
  if(r.kind==='offer'||r.kind==='offer_reply')return deal+'?step=6'
  if(r.kind==='agreement'||r.kind==='agreement_reply'||r.kind==='agreement_buyer')return deal+'?step=8'
  if(r.kind==='dispatch')return deal+'?step=11'
  if(r.kind==='receipt'||r.kind==='delivery_note')return deal+'?step=12'
  if(r.kind==='shipping'){
    if(!r.orderId||!r.planId)return deal
    return deal+'/shipping?order='+r.orderId+'&plan='+r.planId
  }
  return deal+(r.kind==='rfq'?'?step=3':r.kind==='sample'?'/samples':'/settlement')
}
export function deliveryQuery(filter:unknown,page:unknown){
  if(typeof filter!=='string'||!Object.hasOwn(deliveryFilters,filter)||
    typeof page!=='string'||! /^[1-9]\d{0,7}$/.test(page))return null
  const offset=(Number(page)-1)*reviewSize
  return offset<=2147483647?{filter:filter as ReviewFilter,offset}:null
}
export function deliveryUrl(filter:ReviewFilter,page:number){
  return deliveryRoute+'?filter='+filter+'&page='+page
}
function validRow(r:Entry,filter:ReviewFilter){
  return r&&typeof r.kind==='string'&&Object.hasOwn(deliverySources,r.kind)&&instant(r.started)&&
    ['unknown','rejected','attempting','reserved'].includes(r.status)&&(filter==='all'||group(r.status)===filter)&&
    typeof r.archived==='boolean'&&typeof r.inactive==='boolean'&&
    [r.code,r.owner,r.number].every(v=>v===null||typeof v==='string')&&
    [r.dealId,r.orderId,r.planId,r.storageDocument].every(identifier)&&
    (r.kind==='talk'?identifier(r.talkFactory):r.talkFactory==null)&&
    (r.kind==='shipping'||(!r.orderId&&!r.planId))&&
    (r.kind==='storage'?!r.dealId:!r.storageDocument)
}

type DB=Pick<Awaited<ReturnType<typeof createClient>>,'rpc'>
export async function deliveryReview(db:DB,query:NonNullable<ReturnType<typeof deliveryQuery>>):Promise<DeliveryReview|null>{
  const {filter,offset}=query
  try{
    const {data,error}=await db.rpc('phase1_delivery_review',{p_filter:filter,p_offset:offset})
    if(error||!data||!instant(data.asOf)||!data.counts||!Array.isArray(data.rows))return null
    const {all,unknown,rejected,pending}=data.counts
    if(![all,unknown,rejected,pending].every(n=>Number.isSafeInteger(n)&&n>=0)||all!==unknown+rejected+pending)return null
    const counts={all,unknown,rejected,pending}
    if(data.rows.length!==Math.max(0,Math.min(reviewSize,counts[filter]-offset)))return null
    const seen={unknown:0,rejected:0,pending:0}
    const rows: Entry[]=[]
    for(const row of data.rows){
      if(!validRow(row,filter))return null
      const {status,kind,owner,started,dealId,code,number,archived,inactive,orderId,planId,storageDocument}=row as Entry
      const key=group(status)
      if(++seen[key]>counts[key])return null
      rows.push({status,kind,owner,started,dealId,code,number,archived,inactive,orderId,planId,storageDocument,
        ...(kind==='talk'?{talkFactory:row.talkFactory}:{})})
    }
    return {asOf:data.asOf,counts,rows}
  }catch{return null}
}
