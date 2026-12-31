import type { LeadRef, StaffScope } from '../contracts/work'
import { canonicalId } from './lead'
import { requireTool } from './engine'
import { projectOutcome, type Outcome } from './outcome'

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
  requireTool('director','read-outcomes')
  const c=conditions
  if(scope.role!=='admin' || !canonicalId(scope.actorId) || scope.actorId!==c.directorId ||
      !c.version?.trim() || !c.basis?.trim() || c.agreementId!==facts.ref.agreementId)
    throw Error('施策を確認できる担当・根拠・注文版を照合してください')

  const result=projectOutcome(lead,facts)
  const fees=result.referralStatus==='none'?0:result.referralStatus==='allocated'
    ? sum(result.shares.map(row=>row.state==='confirmed'||row.state==='paid'||row.state==='scheduled'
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
  return {
    bookedJpy:result.bookedJpy,grossProfitJpy:result.grossProfitJpy,
    referralJpy:fees,acquisitionJpy:acquisition,contributionJpy:contribution,
    observedLiftJpy:lift,reasons,proposalJpy:reasons.length?null:amount,
    next:reasons.length?'施策の拡大を保留':'追加施策を責任者に提案',
  } as const
}
