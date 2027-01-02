import React from 'react'
import Link from 'next/link'
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayInJapan } from '../process/stages'
import type { ReplenishmentReader } from './replenishment'
import { readCurrentOrderSupply } from './delivery-balance'
import { readCaseSupply, readPurchaseSupply, type PurchaseSupplyRecords, type StockResolver } from './supply-records'
import { readCurrentStorageEstimateByPurchase, readStorageBillByPurchase } from './storage-bill'

type StockSupply=Readonly<{from:string;records:PurchaseSupplyRecords} |
  {from:string;forOrder:(id:string)=>PurchaseSupplyRecords|null}>
// A missing server configuration retains the register-only view. A configured
// owner that cannot identify this purchase must not fall back to another plan.
const stockSupply:StockResolver|null=null
const held={state:'held'} as const

async function suppliedStock(db:SupabaseClient,dealId:string,orderId:string,supply:StockSupply|{resolve:StockResolver}){
  if('records' in supply && supply.records.declaration===undefined){
    // Keep item-specific POS and dispatch observations independent. Older
    // usage readers may also return an all-sites rate. Never display that
    // projection without a fresh check of the entire case.
    const one=await readPurchaseSupply(db,dealId,orderId,supply.from,supply.records)
    if(one.state!=='read'||one.replenishment?.usage.source!=='declared-estimate')return one
  }
  const result='resolve' in supply?await readCaseSupply(db,dealId,{orderId,resolve:supply.resolve}):
    await readCaseSupply(db,dealId,supply.from,'records' in supply?(id:string)=>id===orderId?supply.records:null:supply.forOrder)
  if(result.state!=='read')return held
  const selected=result.orders.filter(row=>row.orderId===orderId)
  if(selected.length!==1||('records' in supply&&selected[0].replenishment?.usage.source!=='declared-estimate'))return held
  return selected[0]
}

// The previous calendar month is an issued company bill. This month's
// carton-based reference is neither an invoice nor the cost of this PO.
export async function PurchaseStock({db,dealId,orderId,open,reader,supply,resolve=stockSupply}:{
  db:SupabaseClient;dealId:string;orderId:string;open:boolean;reader?:ReplenishmentReader
  supply?:StockSupply;resolve?:StockResolver|null
}){
  if(!open)return <Link className="ux-text-action inline-flex min-h-11 items-center" prefetch={false}
    href={'/deals/'+dealId+'/production?order='+orderId+'&check=stock#company-stock'}>在庫・保管料を確認</Link>
  const asOf=todayInJapan()
  const month=asOf.slice(0,7)
  const dayBefore=(date:string)=>new Date(Date.parse(date)-86400000).toISOString().slice(0,10)
  const previous=dayBefore(month+'-01').slice(0,7)
  // Only the server chooses a source and period. An ambiguous request
  // must never read the synthetic plan or fall back to a different PO.
  const blocked=typeof window!=='undefined' || (reader!==undefined && supply!==undefined) ||
    (resolve!==null && (typeof resolve!=='function'||reader!==undefined||supply!==undefined)) ||
    (reader!==undefined && (!reader || (reader.source!==undefined && reader.source!=='synthetic'))) ||
    (supply!==undefined && (!supply?.from || 'resolve' in supply || ('records' in supply?
      !supply.records || 'forOrder' in supply:typeof supply.forOrder!=='function')))
  const selected=resolve?{resolve}:supply
  const [preview,bill,estimate]=blocked?[held,held,held] as const:await Promise.all([
    selected?held:readCurrentOrderSupply(db,dealId,orderId,reader),
    readStorageBillByPurchase(db,dealId,orderId,previous),
    readCurrentStorageEstimateByPurchase(db,dealId,orderId,month),
  ])
  // Finish the consent and stock recheck last, after both billing reads.
  const view=!blocked && selected?await suppliedStock(db,dealId,orderId,selected):preview
  const yen=(n:number)=>n.toLocaleString('ja-JP')+'円'
  if(asOf!==todayInJapan())return <p role="alert">日付が変わりました。再度確認してください。</p>
  const stock=view.state==='read'?view.stock:null
  const delivery=view.state==='read'?view.deliveryReview:null
  const plan=view.state==='read'?view.replenishment:null
  const review=stock?.dispatchReview
  const gap=review&&'timing' in review?review.timing?.firstDatedGap:null
  return <section id="company-stock" aria-label="在庫・保管料" className="factory-history">
    <h2 className="font-semibold">在庫・保管料</h2>
    {stock&&view.state==='read'?<>
      <p>帳簿 {stock.onHand}{view.unit}　確保済み {stock.reserved}{view.unit}　利用可能 {stock.available}{view.unit}</p>
      {delivery&&<p>{delivery.direct.planned>0?
        <>直送検収 {delivery.direct.accepted}{view.unit}／{delivery.direct.planned}{view.unit}</>:'直送なし'}　入庫 {delivery.stock.received}{view.unit}　倉庫出庫 {delivery.stock.outbound}{view.unit}
        {delivery.stock.outbound>0&&'（顧客の検収は未確認）'}</p>}
      {gap&&<p>{gap.desiredDate}までの依頼に対して {gap.bookShortfall}{view.unit}不足しています。</p>}
      {review&&'inTransit' in review&&review.inTransit?.map((item,index)=>
        <p key={index}>未入庫 {item.quantity}{view.unit}　到着予定 {item.eta??'未確認'}</p>)}
      {plan?<p>試算用データ　実棚 {plan.counted}{plan.unit}　{plan.usage.source==='pos'?'実消費':'推計消費'} {plan.usage.consumed??plan.usage.estimated}{plan.unit}（{plan.usage.days}日間）
        {plan.stockoutOn&&<>　欠品見込み {plan.stockoutOn}</>}
        {plan.reorderBy&&<>　確認期限 {plan.reorderBy}</>}
        {plan.quantity!==null&&<>　補充の目安 {plan.quantity}{plan.unit}</>}</p>:
        <p>実棚と消費は未確認です。出庫数から補充量は決められません。</p>}
      <p className="hub-note">営業担当　{plan?'使用量と入荷予定を確認してください。':review?.next.action??'実棚と出荷依頼を照合してください。'}</p>
    </>:<p>この発注に対応する在庫を確認できません。入庫と出荷依頼を確認してください。</p>}
    <p>{previous} 法人の保管・入出庫請求（税込）　{bill.state==='read'?yen(bill.issued.totalJpy):'未確認'}</p>
    <p>{month} 法人の保管料目安　{estimate.state==='reference'?yen(estimate.storageJpy):'未確認'}</p>
    <p className="hub-note">保管料目安は現在の箱数に基づきます。発注別の費用と入金は未確認です。</p>
  </section>
}
