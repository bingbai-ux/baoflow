import Link from 'next/link'
import { staffForLeads } from '../leads/repository'
import { PARTY } from '../process/work'
import { caseOperationSource } from './case-operations'
import { createCaseNext, type CaseOperations, type SalesOperationSource } from './operations-sales'
import { canonicalId } from './lead'
import { sources, channels } from '../leads/lead'
import type { SalesRuntime } from './workflow'

// Resolve just one existing section. The page supplies its authenticated
// actor; only a server host can supply the dedicated sales connection.
export async function CaseIntake({dealId,actor,runtime=null,operations}:{
  dealId:string;actor:string;runtime?:SalesRuntime|SalesOperationSource|null;operations?:CaseOperations|null
}){
  if(!canonicalId(dealId)||!canonicalId(actor))return null
  const login=async()=>{
    const staff=await staffForLeads()
    return staff?.actor===actor?staff:null
  }
  const result=await createCaseNext(runtime,login,{includeOrigin:true,operations,assignment:caseOperationSource})(dealId)
  const {section}=result
  if(!result.next){
    if(result.status!=='hold'||result.reason==='access'||section?.kind==='missing')return null
    if(section)return <p className="hub-note">営業担当と連絡の許可をリード一覧で確認してください。</p>
    return <p className="hub-note">案件の引き継ぎ状況を確認できません。担当と作業記録を確認してください。</p>
  }
  if(section?.kind==='sales'){
    const {source,channel}=section
    const {reason,action,path,dueOn}=result.next
    return <details>
      <summary>営業の確認事項</summary>
      <div className="manual-wait">
        <p className="hub-note">相談経路　{sources[source]}　受注経路の登録　{channels[channel]}</p>
        <p>{reason}{dueOn&&'　次回予定 '+dueOn}</p>
        <p>営業担当　{action}</p>
        <Link href={path} prefetch={false}>相談記録を確認</Link>
      </div>
    </details>
  }
  const {party,reason,action,path,dueAt,dueOn,zone}=result.next
  const due=dueOn?dueOn+(zone==='Asia/Shanghai'?'（中国時間）':'（日本時間）'):
    dueAt?new Date(dueAt).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'short',timeStyle:'short'})+'（日本時間）':null
  return <details>
    <summary>引き継ぎの確認事項</summary>
    <div className="manual-wait">
      <p>{PARTY[party]}　{reason}{due&&'　期限 '+due}</p>
      {/* The existing panel listens for the browser's hashchange event. */}
      {path==='/deals/'+dealId+'#handoff-'+dealId
        ? <a href={'#handoff-'+dealId}>{action}</a>
        : <Link href={path} prefetch={false}>{action}</Link>}
    </div>
  </details>
}
