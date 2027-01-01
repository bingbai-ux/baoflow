import type {SupabaseClient} from '@supabase/supabase-js'
import {todayInJapan} from '../process/stages'
import {readCaseCollections,type CaseCollectionSource} from './case-collections'

// The customer invoice can precede the first factory order. Bind the
// receiving-side evidence on the server only. An absent provider must
// not turn a customer's payment report into a matching bank credit.
export async function SettlementCheck({db,dealId,source=null}:{
  db:SupabaseClient;dealId:string;source?:CaseCollectionSource|null
}){
  const {data,error}=await db.auth.getUser()
  if(error||!data.user)return null
  const profile=await db.from('profiles').select('role').eq('id',data.user.id).single()
  if(profile.error||profile.data?.role!=='admin')return null
  const {invoice,payment,next}=await readCaseCollections(db,dealId,todayInJapan(),source)
  if(!invoice)return <p className="hub-note">経理確認には、担当と合意版・入出金記録の照合が必要です。</p>
  const yen=(amount:number)=>amount.toLocaleString('ja-JP')+'円'
  return <details className="factory-history">
    <summary>前払・残額と入出金を照合</summary>
    <p>合意時の前払額 {yen(invoice.upfrontJpy)}　残額 {yen(invoice.balanceJpy)}</p>
    <p>顧客の差引入金記録 {yen(invoice.netJpy)}　申告の確認待ち {invoice.pendingReports}件</p>
    {invoice.refundedJpy>0&&<p>返金記録 {yen(invoice.refundedJpy)}</p>}
    <p>{payment?.bank?'銀行明細と仕訳の照合額 '+yen(payment.bank.netJpy):'銀行明細と仕訳は未確認です。'}</p>
    {next&&<p className="hub-note">経理担当　{next}</p>}
  </details>
}
