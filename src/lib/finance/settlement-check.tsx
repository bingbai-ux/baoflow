import React from 'react'
import type {SupabaseClient} from '@supabase/supabase-js'
import {readTodaysCaseCollections,type CaseCollectionSource} from './case-collections'
import {bindProviderCollections,type ProviderCollectionReader} from './provider-collections'
import {currentCollectionSource,issuedCaseCollections,type CollectionOwners,type CurrentCollectionRecords} from './issued-collections'
import {readSupplierAccounting} from './case-accounting'

type Suppliers=Parameters<typeof readSupplierAccounting>[3]
type Owners=CollectionOwners|CurrentCollectionRecords
type Invoice=Parameters<CaseCollectionSource['read']>[0]
export type SettlementResolver=(key:Invoice,day:string,db:SupabaseClient)=>Owners|null|Promise<Owners|null>
export type SupplierResolver=(key:Invoice,day:string,db:SupabaseClient)=>Suppliers|Promise<Suppliers>

// Server configuration only. Never resolve by deal alone or share a previous
// invoice's sources across requests. No production owner is configured yet.
const settlementOwners:SettlementResolver|null=null
const supplierOwners:SupplierResolver|null=null

function mixed(owners:Owners|null|undefined){
  return owners?.bank&&'statements' in owners.bank&&
    ('credits' in owners.bank||'accounting' in owners||'closing' in owners)
}
function collectionSource(owners:Owners|null,db:SupabaseClient){
  return owners&&'accounting' in owners?currentCollectionSource(owners,db):issuedCaseCollections(owners)
}

function supplierStatus({orders}:Awaited<ReturnType<typeof readSupplierAccounting>>){
  if(!orders?.length)return '未確認'
  const verified=orders.filter(row=>row.journals?.length===1&&row.journals[0].state==='active')
  const corrected=verified.filter(row=>row.journals![0].versions.some(v=>v.action==='correct')).length
  const cancelled=orders.filter(row=>row.journals?.some(j=>j.state==='cancelled')).length
  const pending=orders.length-verified.length-cancelled
  return [verified.length&&verified.length+'件照合済み'+(corrected?'（訂正反映 '+corrected+'件）':''),
    cancelled&&'仕訳取消 '+cancelled+'件',pending&&'未確認 '+pending+'件'].filter(Boolean).join('　')
}

// The customer invoice can precede the first factory order. Bind the
// receiving-side evidence on the server only. An absent provider must
// not turn a customer's payment report into a matching bank credit.
export async function SettlementCheck({db,dealId,source=null,provider=null,owners,resolve=settlementOwners,
  supplierRecords,resolveSupplier=supplierOwners}:{
  db:SupabaseClient;dealId:string;source?:CaseCollectionSource|null;provider?:ProviderCollectionReader|null
  owners?:Owners|null;resolve?:SettlementResolver|null
  supplierRecords?:Suppliers;resolveSupplier?:SupplierResolver|null
}){
  if(typeof window!=='undefined')return null
  const {data,error}=await db.auth.getUser()
  if(error||!data.user)return null
  const profile=await db.from('profiles').select('role').eq('id',data.user.id).single()
  if(profile.error||profile.data?.role!=='admin')return null
  const actorId=data.user.id
  let ambiguous=[!!resolve,owners!==undefined,!!provider,!!source].filter(Boolean).length>1||!!mixed(owners)
  // readTodaysCaseCollections first checks the current assignment and invoice,
  // then repeats that check after the independent payment and bank reads.
  const records:CaseCollectionSource|null=resolve?{async read(key,day){
    if(key.actorId!==actorId||key.dealId!==dealId)return null
    const selected=await resolve(Object.freeze({...key}),day,db)
    if(!selected)return null
    if(mixed(selected)){ambiguous=true;return null}
    return collectionSource(selected,db).read(key,day)
  }}:owners!==undefined?collectionSource(owners,db):provider?bindProviderCollections(provider):source
  const supplier:{authorized:boolean;guard?:AbortSignal;status:string}={authorized:false,status:'未確認'}
  const checkSupplier=!!(supplierRecords||resolveSupplier)
  // Read both sides inside the same invoice check. Only a summary of
  // approved order histories reaches the page, never supplier amounts.
  const joined:CaseCollectionSource|null=checkSupplier?{async read(key,day){
    if(key.actorId!==actorId||key.dealId!==dealId)return null
    supplier.authorized=true
    const received=await records?.read({...key},day).catch(()=>null)
    // An ambiguous or unavailable factory source cannot erase an independently
    // verified customer receipt. Never retry against the other source.
    if(resolveSupplier&&supplierRecords!==undefined)return received??null
    try{
      const selected=resolveSupplier?await resolveSupplier(Object.freeze({...key}),day,db):supplierRecords
      if(selected){
        const result=await readSupplierAccounting(db,dealId,day,selected,{
          invoice:key,watch(signal){supplier.guard=signal},
        })
        supplier.status=supplierStatus(result)
      }
    }catch{supplier.guard=undefined}
    return received??null
  }}:records
  const {invoice,payment,next}=await readTodaysCaseCollections(db,dealId,ambiguous?null:joined)
  if(!invoice||ambiguous||(checkSupplier&&!supplier.authorized))
    return <p className="hub-note">経理確認には、担当と合意版・入出金記録の照合が必要です。</p>
  const yen=(amount:number)=>amount.toLocaleString('ja-JP')+'円'
  const receipt=payment?.checkoutReceipt
  const adjustment=payment?.adjustments??(receipt&&(receipt.refundJpy||receipt.disputedJpy)?receipt:null)
  return <details className="factory-history">
    <summary>前払・残額と入出金を照合</summary>
    <p>合意時の前払額 {yen(invoice.upfrontJpy)}　残額 {yen(invoice.balanceJpy)}</p>
    <p>顧客の差引入金記録 {yen(invoice.netJpy)}　申告の確認待ち {invoice.pendingReports}件</p>
    {(invoice.refundedJpy>0||adjustment)&&<p>返金記録 {yen(invoice.refundedJpy)}
      {adjustment&&<>　{payment?.adjustments?'決済元':'オンライン受付分'}の返金 {yen(adjustment.refundJpy)}　異議 {yen(adjustment.disputedJpy)}</>}</p>}
    <p>{((payment?.checkout??0)>0||(owners!==undefined||!!provider||!!resolve)&&!payment)&&(receipt?'オンライン決済の受付額 '+yen(receipt.paidJpy)+'　':'オンライン決済の受付は未確認です。')}
      {payment?.bank?'銀行明細と仕訳の照合額 '+yen(payment.bank.netJpy):'銀行明細と仕訳は未確認です。'}</p>
    {checkSupplier&&<p>工場への支払い・仕訳　{supplier.guard&&!supplier.guard.aborted?supplier.status:'未確認'}</p>}
    {next&&<p className="hub-note">経理担当　{next}</p>}
  </details>
}
