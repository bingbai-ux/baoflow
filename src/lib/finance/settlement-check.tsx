import React from 'react'
import type {SupabaseClient} from '@supabase/supabase-js'
import {todayInJapan} from '../process/stages'
import {readCaseCollections,type CaseCollectionSource} from './case-collections'
import {bindProviderCollections,type ProviderCollectionReader} from './provider-collections'

// The customer invoice can precede the first factory order. Bind the
// receiving-side evidence on the server only. An absent provider must
// not turn a customer's payment report into a matching bank credit.
export async function SettlementCheck({db,dealId,source=null,provider=null}:{
  db:SupabaseClient;dealId:string;source?:CaseCollectionSource|null;provider?:ProviderCollectionReader|null
}){
  if(typeof window!=='undefined')return null
  const {data,error}=await db.auth.getUser()
  if(error||!data.user)return null
  const profile=await db.from('profiles').select('role').eq('id',data.user.id).single()
  if(profile.error||profile.data?.role!=='admin')return null
  const asOf=todayInJapan()
  const records=provider?bindProviderCollections(provider):source
  const {invoice,payment,next}=await readCaseCollections(db,dealId,asOf,provider&&source?null:records)
  if(!invoice||asOf!==todayInJapan()||(provider&&source))return <p className="hub-note">経理確認には、担当と合意版・入出金記録の照合が必要です。</p>
  const yen=(amount:number)=>amount.toLocaleString('ja-JP')+'円'
  const receipt=payment?.checkoutReceipt
  const adjustment=payment?.adjustments??(receipt&&(receipt.refundJpy||receipt.disputedJpy)?receipt:null)
  return <details className="factory-history">
    <summary>前払・残額と入出金を照合</summary>
    <p>合意時の前払額 {yen(invoice.upfrontJpy)}　残額 {yen(invoice.balanceJpy)}</p>
    <p>顧客の差引入金記録 {yen(invoice.netJpy)}　申告の確認待ち {invoice.pendingReports}件</p>
    {(invoice.refundedJpy>0||adjustment)&&<p>返金記録 {yen(invoice.refundedJpy)}
      {adjustment&&<>　{payment?.adjustments?'決済元':'オンライン受付分'}の返金 {yen(adjustment.refundJpy)}　異議 {yen(adjustment.disputedJpy)}</>}</p>}
    <p>{((payment?.checkout??0)>0||!!provider&&!payment)&&(receipt?'オンライン決済の受付額 '+yen(receipt.paidJpy)+'　':'オンライン決済の受付は未確認です。')}
      {payment?.bank?'銀行明細と仕訳の照合額 '+yen(payment.bank.netJpy):'銀行明細と仕訳は未確認です。'}</p>
    {next&&<p className="hub-note">経理担当　{next}</p>}
  </details>
}
