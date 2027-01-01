import type {SupabaseClient} from '@supabase/supabase-js'
import {todayInJapan} from '../process/stages'
import {readCaseFinance} from './customer-receipts'

// Keep the staff panel in place. This is an additional read by the assigned
// administrator. There is no bank reader or accounting action on this page.
export async function SettlementCheck({db,dealId}:{db:SupabaseClient;dealId:string}){
  const {data,error}=await db.auth.getUser()
  if(error||!data.user)return null
  const profile=await db.from('profiles').select('role').eq('id',data.user.id).single()
  if(profile.error||profile.data?.role!=='admin')return null
  const {receipts,review}=await readCaseFinance(db,dealId,todayInJapan(),null)
  if(receipts.state!=='read'||!review)return <p className="hub-note">経理確認には、担当と合意版・入出金記録の照合が必要です。</p>
  const yen=(amount:number)=>amount.toLocaleString('ja-JP')+'円'
  const {customer}=review
  return <details className="factory-history">
    <summary>前払・残額と入出金を照合</summary>
    <p>合意時の前払額 {yen(customer.upfrontJpy)}　残額 {yen(customer.balanceJpy)}</p>
    <p>顧客の差引入金記録 {yen(receipts.customer.netJpy)}　申告の確認待ち {receipts.customer.pendingReports}件</p>
    <p>銀行明細と仕訳は未確認です。</p>
    {review.next&&<p className="hub-note">経理担当　{review.next}</p>}
  </details>
}
