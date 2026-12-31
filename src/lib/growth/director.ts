import type { LeadRef, StaffScope } from '../contracts/work'
import { canonicalId } from './lead'
import { requireTool } from './engine'
import { stableRecord } from './archive'
import { projectOutcome, ReferralAuthority, type Outcome } from './outcome'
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

export function adviseGrowth(scope:StaffScope,lead:LeadRef,facts:Outcome,conditions:Conditions){
  return evaluate(scope,lead,facts,conditions,false)
}

// A previously released lead is sufficient for historical accounting only.
// Re-read the approved campaign and the staff-side cost inputs for each proposal.
export async function adviseCurrentGrowth(scope:StaffScope,flow:SalesFlow,owner:StaffScope,requestId:string,
  read:()=>Readonly<{facts:Outcome;conditions:Conditions}>){
  scope=structuredClone(scope)
  if(scope.role!=='admin'||!canonicalId(scope.actorId)||!(flow instanceof SalesFlow))
    throw Error('施策を確認できる担当と集客の審査を照合してください')
  owner=structuredClone(owner)
  await flow.handoff(owner,requestId,'marketing')
  let input:ReturnType<typeof read>
  let authority:Outcome['referralAuthority']
  let stamp:string
  try{
    input=read()
    authority=input.facts.referralAuthority
    stamp=stableRecord(input)
  }catch(error){
    // An unsuccessful cost read can still have coincided with a withdrawal.
    await flow.handoff(owner,requestId,'marketing')
    throw error
  }
  const check=()=>{
    if(authority!==input.facts.referralAuthority || stamp!==stableRecord(input))
      throw Error('取得した費用・紹介条件が変わりました。再照合まで保留です')
  }
  let consulted=false
  try{
    return await flow.campaign(owner,requestId,lead=>{
      check()
      consulted=true
      const result=evaluate(scope,lead,input.facts,input.conditions,true)
      check()
      return result
    })
  }finally{
    // Retire a revoked proof even if the campaign itself was just stopped.
    // This finishes the same staff read without computing or releasing a report.
    if(!consulted && authority instanceof ReferralAuthority)authority.confirms(input.facts.referralReview)
  }
}

function evaluate(scope:StaffScope,lead:LeadRef,facts:Outcome,conditions:Conditions,current:boolean){
  requireTool('director','read-outcomes')
  const c=conditions
  if(scope.role!=='admin' || !canonicalId(scope.actorId) || scope.actorId!==c.directorId ||
      !c.version?.trim() || !c.basis?.trim() || c.agreementId!==facts.ref.agreementId)
    throw Error('施策を確認できる担当・根拠・注文版を照合してください')

  const result=projectOutcome(lead,facts)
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
