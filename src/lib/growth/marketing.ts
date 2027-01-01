import type { OrderRef } from '../contracts/operations'
import type { JobRequest, StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import { adviseGrowth, type CampaignCosts } from './director'
import { canonicalId } from './lead'
import { requireRecordedSale } from './outcome'
import { SalesFlow, type CampaignCheck } from './sales'

// Server-side read only. Keep the job and day used to select the cost
// revision, and the GROWTH-003 expense evidence. Neither an unkeyed total
// nor a caller's baseline/trial figures identify the costs of a campaign.
type Measurement=ReturnType<CampaignCosts['read']>&Readonly<{
  job:JobRequest; day:string
  expenses:readonly {id:number;basis:'additional'|'inGross';jpy:number|null}[]|null
}>
export type CampaignReceipt=Readonly<{
  flow:SalesFlow;owner:StaffScope;requestId:string;ref:OrderRef
  costs:Pick<CampaignCosts,'revision'>&{read:()=>Measurement}
}>

const restricted={canContact:false,canOrder:false,proposalJpy:null} as const
function requireMatch(ok:unknown):asserts ok{
  if(!ok)throw Error('集客の受付・実績と費用の根拠を照合してください')
}

function checkExpenses(input:Measurement,acquisition:number,seen:Set<number>){
  const {expenses,facts}=input
  requireMatch(Array.isArray(expenses)&&facts.costJpy!==null)
  let extra=0,included=0
  for(const {id,basis,jpy} of expenses){
    requireMatch(Number.isSafeInteger(id)&&id>0&&!seen.has(id)&&Number.isSafeInteger(jpy)&&jpy!==null&&jpy>=0)
    seen.add(id)
    if(basis==='inGross')included+=jpy
    else{
      requireMatch(basis==='additional')
      extra+=jpy
    }
  }
  // The report has already deducted acquisition costs once. This read only
  // reconciles their evidence, never adding expenses already in gross profit.
  requireMatch(extra===acquisition&&included<=facts.costJpy)
}

function selected(receipt:CampaignReceipt){
  const {flow,owner,requestId,ref,costs}=receipt
  const key=stableRecord([owner,requestId,ref])
  return {flow,owner,requestId,ref,costs,unchanged:()=>flow===receipt.flow&&costs===receipt.costs&&
    key===stableRecord([receipt.owner,receipt.requestId,receipt.ref])}
}

async function observe(scope:StaffScope,receipt:ReturnType<typeof selected>,expenses:Set<number>,proofs:Set<string>){
  const {flow,owner,requestId,ref,costs}=receipt
  requireMatch(receipt.unchanged())
  let approval:CampaignCheck|undefined
  const observation=await flow.campaign(owner,requestId,(lead,day)=>{
    const revision=costs.revision()
    requireMatch(revision!==null&&Number.isSafeInteger(revision)&&revision>0)
    const input=costs.read()
    const {job,facts,conditions,invalidated}=input
    requireMatch(input.revision===revision&&invalidated instanceof AbortSignal&&!invalidated.aborted&&
      job.kind==='draft'&&job.request_id===requestId&&job.owner_id===owner.actorId&&
      job.source_id===lead.leadId&&job.revision===lead.version&&input.day===day&&
      stableRecord(facts.ref)===stableRecord(ref)&&facts.state==='recognized'&&facts.returnedNetJpy===0)
    requireRecordedSale(facts,day)
    const stamp=stableRecord(input),authority=facts.referralAuthority
    // Only observed figures for the exact approval. Never read a claimed
    // uplift or use a proposal as evidence of a measured effect.
    const {grossProfitJpy,acquisitionJpy,contributionJpy}=adviseGrowth(scope,lead,facts,{...conditions,comparison:null})
    requireMatch(grossProfitJpy!==null&&acquisitionJpy!==null&&contributionJpy!==null)
    checkExpenses(input,acquisitionJpy,expenses)
    for(const id of [facts.referralReview?.evidenceId,...facts.allocations.flatMap(
      row=>[row.confirmationId,row.scheduleId,row.receiptId])]){
      if(id===undefined)continue
      requireMatch(!proofs.has(id))
      proofs.add(id)
    }
    return {day,values:{grossProfitJpy,acquisitionJpy,contributionJpy},
      verify(){
        requireMatch(authority?.confirms(facts.referralReview)&&costs.revision()===revision)
      },
      unchanged(){
        return !invalidated.aborted&&invalidated===input.invalidated&&authority===input.facts.referralAuthority&&
          stableRecord(input)===stamp&&receipt.unchanged()
      }}
  },undefined,check=>{approval=check})
  requireMatch(approval&&observation.unchanged())
  return {...observation,approval}
}

// Two distinct, independently reviewed receipts, not two groups or a
// counterfactual. Observed differences cannot authorize spending or contact.
export async function compareCampaignResults(actor:StaffScope,baseline:CampaignReceipt,trial:CampaignReceipt){
  try{
    const scope=structuredClone(actor)
    requireMatch(typeof window==='undefined'&&scope.role==='admin'&&canonicalId(scope.actorId))
    for(const entry of [baseline,trial])
      requireMatch(entry.flow instanceof SalesFlow&&entry.owner.role==='sales'&&canonicalId(entry.requestId))
    requireMatch(baseline.flow!==trial.flow&&baseline.costs!==trial.costs&&baseline.requestId!==trial.requestId&&
      baseline.ref.dealId!==trial.ref.dealId&&baseline.ref.agreementId!==trial.ref.agreementId)
    const expenses=new Set<number>(),proofs=new Set<string>()
    const left=selected(baseline),right=selected(trial)
    const previous=await observe(scope,left,expenses,proofs)
    const next=await observe(scope,right,expenses,proofs)
    requireMatch(previous.day===next.day)
    const gross=next.values.grossProfitJpy-previous.values.grossProfitJpy
    const net=next.values.contributionJpy-previous.values.contributionJpy
    requireMatch(Number.isSafeInteger(gross)&&Number.isSafeInteger(net))
    // A stop, revised cost or withdrawn review can arrive while reading
    // the other campaign. Do not fetch a second, potentially different price.
    const checks=await Promise.allSettled([previous.approval.reread(),next.approval.reread()])
    requireMatch(checks.every(check=>check.status==='fulfilled'))
    previous.verify()
    next.verify()
    previous.approval.current()
    next.approval.current()
    requireMatch(previous.unchanged()&&next.unchanged()&&actor.role===scope.role&&actor.actorId===scope.actorId)
    return {...restricted,state:'observed',day:previous.day,baseline:previous.values,trial:next.values,
      grossDifferenceJpy:gross,contributionDifferenceJpy:net} as const
  }catch{
    return {...restricted,state:'hold'} as const
  }
}
