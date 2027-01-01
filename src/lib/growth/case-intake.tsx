import Link from 'next/link'
import { staffForLeads } from '../leads/repository'
import { canonicalId } from './lead'
import { createSalesWorkflow } from './workflow'

// Part of the existing case settings. Only the current salesperson can see
// the source link. A permission or identity change strips the detail.
export async function CaseIntake({dealId,actor}:{dealId:string;actor:string}){
  if(!canonicalId(dealId)||!canonicalId(actor))return null
  const confirm=<p className="hub-note">営業担当と連絡の許可をリード一覧で確認してください。</p>
  try{
    const login=async()=>{
      const staff=await staffForLeads()
      return staff?.actor===actor?staff:null
    }
    const staff=await login()
    if(!staff)return null
    const link=await staff.db.from('sales_lead_deals').select('lead_id').eq('deal_id',dealId).maybeSingle()
    if(link.error)return confirm
    if(!link.data)return null
    const lead=link.data.lead_id
    if(!canonicalId(lead))return confirm
    const assigned=await staff.db.from('sales_lead_queue').select('owner_id').eq('id',lead).maybeSingle()
    if(assigned.error)return confirm
    if(assigned.data?.owner_id!==actor)return null
    const result=await createSalesWorkflow(null,login).inbox.accountTask(dealId)
    if(!result.next)return confirm
    return <details>
      <summary>営業の確認事項</summary>
      <div className="manual-wait">
        <p>営業担当　{result.next}</p>
        <Link href={'/leads/'+lead} prefetch={false}>相談記録を確認</Link>
      </div>
    </details>
  }catch{return confirm}
}
