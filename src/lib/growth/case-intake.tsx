import Link from 'next/link'
import { staffForLeads } from '../leads/repository'
import { PARTY } from '../process/work'
import { createOperationsInbox } from './operations-inbox'
import { canonicalId } from './lead'
import { sources, channels } from '../leads/lead'
import { createPartnerDesk } from './partner'
import { createSalesWorkflow, type SalesRuntime } from './workflow'

// Only an unresolved handoff belongs in case settings. Its link goes
// back to the existing work item and never sends a follow-up.
async function PendingHandoff({dealId,login}:{dealId:string;login:typeof staffForLeads}){
  const result=await createOperationsInbox({},login).next(dealId)
  if(!result.next){
    if(result.status==='hold'&&result.reason!=='access')
      return <p className="hub-note">案件の引き継ぎ状況を確認できません。担当と作業記録を確認してください。</p>
    return null
  }
  const {party,reason,action,path,dueAt,dueOn,zone}=result.next
  const due=dueOn?dueOn+(zone==='Asia/Shanghai'?'（中国時間）':'（日本時間）'):
    dueAt?new Date(dueAt).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'short',timeStyle:'short'})+'（日本時間）':null
  return <details>
    <summary>引き継ぎの確認事項</summary>
    <div className="manual-wait">
      <p>{PARTY[party]}　{reason}{due&&'　期限 '+due}</p>
      <Link href={path} prefetch={false}>{action}</Link>
    </div>
  </details>
}

export async function CaseIntake({dealId,actor,runtime=null}:{dealId:string;actor:string;runtime?:SalesRuntime|null}){
  if(!canonicalId(dealId)||!canonicalId(actor))return null
  const login=async()=>{
    const staff=await staffForLeads()
    return staff?.actor===actor?staff:null
  }
  return <>
    <SalesIntake dealId={dealId} actor={actor} login={login} runtime={runtime}/>
    <PendingHandoff dealId={dealId} login={login}/>
  </>
}

async function SalesIntake({dealId,actor,login,runtime}:{
  dealId:string;actor:string;login:typeof staffForLeads;runtime:SalesRuntime|null
}){
  const confirm=<p className="hub-note">営業担当と連絡の許可をリード一覧で確認してください。</p>
  try{
    const staff=await login()
    if(!staff)return null
    const link=await staff.db.from('sales_lead_deals').select('lead_id').eq('deal_id',dealId).maybeSingle()
    if(link.error)return confirm
    if(!link.data)return null
    const lead=link.data.lead_id
    if(!canonicalId(lead))return confirm
    const assigned=await staff.db.from('sales_lead_queue').select('owner_id,version').eq('id',lead).maybeSingle()
    if(assigned.error)return confirm
    if(assigned.data?.owner_id!==actor)return null
    const result=await createSalesWorkflow(runtime,login).caseTask(dealId)
    const origin=await createPartnerDesk(null,login)(dealId)
    // The visible link must still be this actor's own lead after the reads.
    const latest=await login()
    if(!latest)return null
    const pair=await latest.db.from('sales_lead_deals').select('lead_id').eq('deal_id',dealId).eq('lead_id',lead).maybeSingle()
    const current=await latest.db.from('sales_lead_queue').select('owner_id,version').eq('id',lead).maybeSingle()
    if(pair.error||current.error||!pair.data||current.data?.owner_id!==actor||
      assigned.data.version!==current.data.version)return confirm
    return <details>
      <summary>営業の確認事項</summary>
      <div className="manual-wait">
        {origin.status==='registered'&&<p className="hub-note">相談経路　{sources[origin.source]}　受注経路の登録　{channels[origin.recordedChannel]}</p>}
        <p>{result.note}{result.dueOn&&'　次回予定 '+result.dueOn}</p>
        <p>営業担当　{result.action}</p>
        <Link href={'/leads/'+lead} prefetch={false}>相談記録を確認</Link>
      </div>
    </details>
  }catch{return confirm}
}
