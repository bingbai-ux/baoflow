import type { ApprovedOrder } from '../contracts/operations'
import type { LeadRef, StaffScope } from '../contracts/work'
import { canonicalId } from './lead'
import { requireTool } from './engine'
import { stableRecord } from './archive'
import { projectOutcome, requireRecordedSale, type Outcome } from './outcome'
import { SalesFlow } from './sales'

// Loaded by the staff-side reader for the exact agreement. None of these
// fields are client-entered or authority to spend the proposed amount.
export type Conditions = Readonly<{
  directorId:string; agreementId:string; version:string; basis:string
  paidMediaJpy:number|null; modelJpy:number|null
  availableBudgetJpy:number|null; proposedJpy:number|null
  capacity:boolean|null; onTime:boolean|null; cashAvailable:boolean|null
  comparison:Readonly<{evidence:string; baselineGrossJpy:number; trialGrossJpy:number}>|null
}>

// A staff-side revision of the underlying source, independent of the
// displayed terms. Replacing or restoring any input advances this number.
// Each revision owns a local signal that must be invalidated by the writer
// when it changes. A remote source needs an atomic revision check at commit.
export type CampaignCosts = Readonly<{
  revision:()=>number|null
  read:()=>Readonly<{revision:number;invalidated:AbortSignal;facts:Outcome;conditions:Conditions}>
}>

function costRevision(source:CampaignCosts){
  const hold='費用原本の現行版を照合できません。施策の拡大を保留します'
  let version
  try{version=source.revision()}catch{throw Error(hold)}
  if(version===null || !Number.isSafeInteger(version) || version<1 || typeof source.read!=='function')throw Error(hold)
  return version
}

function money(n:number|null){
  if(n!==null && (!Number.isSafeInteger(n)||n<0))throw Error('費用・予算の金額を確認してください')
  return n
}
function sum(values:(number|null)[]) {
  let result=0
  for(const value of values){
    if(value===null)return null
    result+=value
    if(!Number.isSafeInteger(result))throw Error('集計額を確認してください')
  }
  return result
}

export function adviseGrowth(scope:StaffScope,lead:LeadRef,facts:Outcome,conditions:Conditions,order?:ApprovedOrder){
  return evaluate(scope,lead,facts,conditions,false,order)
}

// A previously released lead is sufficient for historical accounting only.
// Re-read the approved campaign and the staff-side cost inputs for each proposal.
export async function adviseCurrentGrowth(scope:StaffScope,flow:SalesFlow,owner:StaffScope,requestId:string,
  costs:CampaignCosts){
  scope=structuredClone(scope)
  if(scope.role!=='admin'||!canonicalId(scope.actorId)||!(flow instanceof SalesFlow))
    throw Error('施策を確認できる担当と集客の審査を照合してください')
  owner=structuredClone(owner)
  let confirmed:(()=>boolean)|undefined
  let invalidated:AbortSignal|undefined
  const hold='費用原本の有効な版を再照合するまで保留です'
  // Read the independent cost source once, inside the same synchronous
  // decision as the current referral. No cost snapshot crosses a queue wait.
  const advice=await flow.campaign(owner,requestId,(lead,day)=>{
    const version=costRevision(costs)
    const input=costs.read()
    if(input?.revision!==version)throw Error('費用原本と取得した版を再照合するまで保留です')
    invalidated=input.invalidated
    if(!(invalidated instanceof AbortSignal) || invalidated.aborted)throw Error(hold)
    requireRecordedSale(input.facts,day)
    const authority=input.facts.referralAuthority
    const stamp=stableRecord(input)
    const result=evaluate(scope,lead,input.facts,input.conditions,true)
    const unchanged=()=>version===costRevision(costs) && authority===input.facts.referralAuthority &&
      invalidated===input.invalidated && stamp===stableRecord(input)
    if(!unchanged())throw Error('取得した費用・紹介条件が変わりました。再照合まで保留です')
    // Only archived decisions wait again. Revalidate the evidence for a
    // known fee (including zero) before checking the enclosing revision.
    confirmed=()=>{
      if(result.referralJpy!==null && !authority?.confirms(input.facts.referralReview))return false
      return unchanged()
    }
    return result
  },()=>confirmed?.()===true)
  // The last clock or permission read can itself trigger a correction.
  // Observe revocation locally after both saved and unsaved decisions.
  // Do not call another reader here or recompute the proposal.
  if(!invalidated || invalidated.aborted)throw Error(hold)
  return advice
}

function evaluate(scope:StaffScope,lead:LeadRef,facts:Outcome,conditions:Conditions,current:boolean,order?:ApprovedOrder){
  requireTool('director','read-outcomes')
  const c=conditions
  if(scope.role!=='admin' || !canonicalId(scope.actorId) || scope.actorId!==c.directorId ||
      !c.version?.trim() || !c.basis?.trim() || c.agreementId!==facts.ref.agreementId)
    throw Error('施策を確認できる担当・根拠・注文版を照合してください')

  const result=projectOutcome(lead,facts,order)
  const fees=result.referralStatus==='none'?0:result.referralStatus==='allocated'
    ? sum(result.shares.map(row=>row.active===true && (row.state==='confirmed'||row.state==='paid'||row.state==='scheduled')
      ? row.whole : null))
    : null
  const acquisition=sum([fees,money(c.paidMediaJpy),money(c.modelJpy)])
  const contribution=result.grossProfitJpy===null||acquisition===null ? null
    : sum([result.grossProfitJpy,-acquisition])
  const budget=money(c.availableBudgetJpy),amount=money(c.proposedJpy)
  const trial=c.comparison
  if(trial && (!trial.evidence?.trim() || !Number.isSafeInteger(trial.baselineGrossJpy) ||
      !Number.isSafeInteger(trial.trialGrossJpy)))throw Error('比較した施策と対照の根拠を確認してください')
  const lift=trial ? sum([trial.trialGrossJpy,-trial.baselineGrossJpy]) : null
  const reasons:string[]=[]
  if(facts.state!=='recognized')reasons.push('売上未確定・取消')
  if(fees===null)reasons.push('紹介条件と配分を確認')
  if(contribution===null)reasons.push('粗利または費用が未確定')
  else if(contribution<=0)reasons.push('費用を回収できていない')
  if(c.capacity!==true)reasons.push('供給余力を確認')
  if(c.onTime!==true)reasons.push('納期を確認')
  if(c.cashAvailable!==true)reasons.push('運転資金を確認')
  if(budget===null || amount===null || !amount || amount>budget)reasons.push('予算枠と提案額を確認')
  if(lift===null)reasons.push('比較する実績が不足')
  else if(amount!==null && lift<=amount)reasons.push('追加粗利が提案額以下')
  if(!current && !reasons.length)reasons.push('集客の許可と独立審査を再確認')
  return {
    bookedJpy:result.bookedJpy,grossProfitJpy:result.grossProfitJpy,
    referralJpy:fees,acquisitionJpy:acquisition,contributionJpy:contribution,
    observedLiftJpy:lift,reasons,proposalJpy:reasons.length?null:amount,
    next:reasons.length?'施策の拡大を保留':'追加施策を責任者に提案',
  } as const
}
