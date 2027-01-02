// Server only. The request supplies the case number. The accounting owner
// selects the company, order, period and edition independently of the media.
import { dateInJapan } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { campaignRecordCheck, type CampaignRecords } from './campaign-records'
import type { CaseCreativeStore } from './case-creative'
import type { CreativeApprovalReader } from './creative-approval'
import type { CreativeAssetReader } from './creative-assets'
import { createCaseCreativeHandoff } from './creative-handoff'
import { canonicalId } from './lead'
import { connectOutcomeRecords, type OutcomeRecords } from './outcome-records'

type Selection=Parameters<NonNullable<OutcomeRecords['issuedCosts']>>[1]
export type CampaignOutcomeSource=Readonly<{
  scope:Selection
  store:CaseCreativeStore
  records:Omit<CampaignRecords,'accounting'|'keepChecks'>
  outcome:OutcomeRecords
  approval:CreativeApprovalReader
  assets?:CreativeAssetReader
}>

const same=(left:unknown,right:unknown)=>stableRecord(left)===stableRecord(right)
const hold={state:'hold',observation:null,costs:null,canPublish:false,canContact:false,
  canSpend:false,canOrder:false,canApprove:false} as const

type Matched=Extract<Awaited<ReturnType<ReturnType<typeof createCaseCreativeHandoff>['reconcile']>>,{state:'matched'}>
type KeepDisplay=(current:()=>boolean,accessUntilMs:number)=>void
type Evidence={
  statement?:Pick<NonNullable<Awaited<ReturnType<OutcomeRecords['accounting']['statement']>>>,'partner'|'costIssue'>
  selected?:Pick<NonNullable<Awaited<ReturnType<OutcomeRecords['history']>>>['cases'][number],'contracts'|'outcome'>
  medium?:string
}

// One case read. The ordinary handoff verifies both the current manager
// and the placement before consulting any media, accounting or fee source.
async function readSelected<T>(dealId:string,source:CampaignOutcomeSource|null,identify:typeof staffForLeads,
  present:(result:Matched,scope:Selection,evidence:Evidence)=>T,keep?:KeepDisplay){
  try{
    if(typeof window!=='undefined'||!source||!canonicalId(dealId))return hold
    const {store,records,outcome,approval,assets}=source
    const scope=structuredClone(source.scope)
    const {ref,companyId,period,statementRevision}=scope
    const {issuedCosts,attribution,accounting,partner,exclusion,writer,ownerDb,history,measurements}=outcome
    if(measurements!==undefined&&measurements!==records)return hold
    const {drafts,media,expenses,attribution:conversion}=records
    if(ref.dealId!==dealId||!canonicalId(companyId)||!issuedCosts||!attribution||!drafts)return hold
    const current=()=>source.store===store&&source.records===records&&source.outcome===outcome&&
      source.approval===approval&&source.assets===assets&&same(source.scope,scope)&&
      records.media===media&&records.attribution===conversion&&records.expenses===expenses&&
      outcome.writer===writer&&outcome.ownerDb===ownerDb&&outcome.history===history&&outcome.measurements===measurements&&
      outcome.issuedCosts===issuedCosts&&outcome.attribution===attribution&&
      outcome.accounting===accounting&&outcome.partner===partner&&outcome.exclusion===exclusion&&records.drafts===drafts

    // No unissued, direct or preassembled accounting fallback. Check the
    // selection before opening the owner's history or partner statements.
    let execution:string|undefined
    const posted=connectOutcomeRecords(outcome,()=>execution)
    if(!('bindSales' in posted)||!posted.signedConversion)return hold
    const signed=posted.signedConversion
    // Keep the actual posting check through the final login. Its independent
    // partner approvals and payments can lapse without a change to the bill.
    const checks:Array<()=>void>=[]
    function retain<T extends {readonly invalidated:AbortSignal}|null>(row:T):T{
      if(keep&&row)checks.push(campaignRecordCheck(row))
      return row
    }
    // Keep only the earliest deadline checked by the accounting owner.
    // It can shorten an open display, never authorize a new read.
    let until:number|undefined
    const readIssue:typeof issuedCosts=async(...args)=>{
      if(!current())return null
      const row=await issuedCosts(...args)
      if(row)until=until===undefined?row.accessUntilMs:Math.min(until,row.accessUntilMs)
      return current()?row:null
    }
    const evidence:Evidence={}
    let placement:(()=>void)|undefined
    let posting:(()=>void)|undefined
    const selected:CampaignRecords={
      keepChecks(confirm){placement=confirm},
      accounting:{
        ...posted,
        keepPosting(confirm){posting=confirm},
        bindSales(...args){
          const sales=posted.bindSales(...args)
          return {...sales,async history(...key){
            const history=await sales.history(...key)
            evidence.selected=history?.cases.find(row=>same(row.outcome?.ref,ref))
            return history
          }}
        },
        get issuedCosts(){return current()?readIssue:null},
        async signedConversion(...args){return retain(await signed(...args))},
        get exclusion(){return current()?exclusion:null},
        async revision(actor,id,range){
          if(!current()||id!==dealId||!same(range,period))return null
          const version=await posted.revision(actor,id,range)
          return version===statementRevision?version:null
        },
        async statement(actor,id,range){
          if(!current()||id!==dealId||!same(range,period))return null
          const row=await posted.statement(actor,id,range)
          if(!row||!same(scope,{ref:row.ref,period:row.period,companyId:row.costIssue?.companyId,
            invoiceRevision:row.invoiceRevision,statementRevision:row.revision}))return null
          evidence.statement=row
          return row
        },
      },
      async media(...args){
        if(!current())return null
        const row=await records.media(...args)
        if(!row)return null
        execution=stableRecord(row.execution)
        evidence.medium=row.execution.medium
        const {executedAt,observedAt}=row.execution
        return dateInJapan(new Date(executedAt))===period.from&&
          dateInJapan(new Date(observedAt))===period.through?row:null
      },
      async attribution(...args){
        const row=await records.attribution(...args)
        return row&&same(row.ref,ref)?row:null
      },
      drafts:(...args)=>drafts.call(records,...args),
      expenses:(...args)=>records.expenses(...args),
    }
    const guarded:CaseCreativeStore=keep?{
      current:(...args)=>store.current(...args),commit:(...args)=>store.commit(...args),
      async resolve(...args){
        const scope=await store.resolve(...args)
        if(!scope?.planning)return scope
        const {actor,reader}=scope.planning
        return {...scope,planning:{actor,reader:{
          plan:async(...key)=>retain(await reader.plan(...key)),
          permit:async(...key)=>retain(await reader.permit(...key)),
        }}}
      },
    }:store
    const desk=createCaseCreativeHandoff(guarded,identify,selected,assets,approval)
    const result=await desk.reconcile(dealId)
    if(!current()||result.state!=='matched'||!placement||!posting)return hold
    const verify=placement,confirm=posting
    confirm()
    if(until===undefined||!Number.isSafeInteger(until)||until<=Date.now())return hold
    keep?.(()=>{
      if(!current())return false
      verify()
      confirm()
      for(const check of checks)check()
      return true
    },until)
    return present(result,scope,evidence)
  }catch{return hold}
}

export function readCampaignOutcome(dealId:string,source:CampaignOutcomeSource|null,identify=staffForLeads){
  return readSelected(dealId,source,identify,result=>result)
}

// Project only this completed read. A posted fee is not proof of payment
// or of a causal lift. Never infer a fee by subtracting other categories.
function display({observation,costs}:Matched,{companyId,period}:Selection,{statement,selected,medium}:Evidence){
  const issue=statement?.costIssue
  const {values,accounting,executedOn,observedOn,impressions,clicks,visits,discussions}=observation
  if(!issue||!medium||!values||!accounting||!selected?.outcome||
    executedOn!==period.from||observedOn!==period.through||
    impressions===null||clicks===null||visits==null||discussions==null)return hold
  const charges=new Map(issue.expenses.map(line=>[line.id,line]))
  const split=(total:number,extra:number)=>({additionalJpy:extra,inGrossJpy:total-extra})
  const referral=split(0,0)
  const support:Partial<Record<'appointment'|'closing',typeof referral>>={}
  if(!statement.partner&&selected.outcome.referralReview?.kind!=='none')return hold
  for(const entry of statement.partner?.entries??[]){
    const service=selected.contracts?.find(c=>c.contractId===entry.contractId)?.service
    const line=charges.get(entry.expenseId)
    if(!service||!line||line.basis!==entry.basis||!charges.delete(entry.expenseId))return hold
    const fee=service==='referral'?referral:(support[service]??=split(0,0))
    if(line.basis==='additional')fee.additionalJpy+=line.jpy
    else fee.inGrossJpy+=line.jpy
  }
  const {grossProfitJpy,acquisitionJpy,contributionJpy}=values
  // Keep measured traffic separate from attribution. Work is the corrected
  // time within this period, never a lifetime total or an inferred zero.
  const {bookedJpy,returnedNetJpy,caseMinutes}=accounting
  return {state:'matched',companyId,period:{from:period.from,through:period.through},
    measurement:{executedOn,observedOn,impressions,clicks,visits,discussions},
    attribution:{basis:'signed',medium,wonOn:issue.wonOn},
    actual:{bookedJpy,returnedNetJpy,caseMinutes,grossProfitJpy,acquisitionJpy,contributionJpy},estimate:null,
    costs:{media:split(costs.mediaJpy,costs.additionalMediaJpy),
      production:split(costs.productionJpy,costs.additionalProductionJpy),referral,...support}} as const
}

export function readCampaignDisplay(dealId:string,source:CampaignOutcomeSource|null,identify=staffForLeads,keep?:KeepDisplay){
  return readSelected(dealId,source,identify,display,keep)
}
