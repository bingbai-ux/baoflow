// Server only. The request supplies the case number. The accounting owner
// selects the company, order, period and edition independently of the media.
import { dateInJapan } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import type { CampaignRecords } from './campaign-records'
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
  records:Omit<CampaignRecords,'accounting'>
  outcome:OutcomeRecords
  approval:CreativeApprovalReader
  assets?:CreativeAssetReader
}>

const same=(left:unknown,right:unknown)=>stableRecord(left)===stableRecord(right)
const hold={state:'hold',observation:null,costs:null,canPublish:false,canContact:false,
  canSpend:false,canOrder:false,canApprove:false} as const

// One case read. The ordinary handoff verifies both the current manager
// and the placement before consulting any media, accounting or fee source.
export async function readCampaignOutcome(dealId:string,source:CampaignOutcomeSource|null,identify=staffForLeads){
  try{
    if(typeof window!=='undefined'||!source||!canonicalId(dealId))return hold
    const {store,records,outcome,approval,assets}=source
    const scope=structuredClone(source.scope)
    const {ref,companyId,period,statementRevision}=scope
    const {issuedCosts,attribution,accounting,partner}=outcome
    const {drafts}=records
    if(ref.dealId!==dealId||!canonicalId(companyId)||!issuedCosts||!attribution||!drafts)return hold
    const current=()=>source.store===store&&source.records===records&&source.outcome===outcome&&
      source.approval===approval&&source.assets===assets&&same(source.scope,scope)&&
      outcome.issuedCosts===issuedCosts&&outcome.attribution===attribution&&
      outcome.accounting===accounting&&outcome.partner===partner&&records.drafts===drafts

    // No unissued, direct or preassembled accounting fallback. Check the
    // selection before opening the owner's history or partner statements.
    const posted=connectOutcomeRecords(outcome)
    const selected:CampaignRecords={
      accounting:{
        ...posted,
        get issuedCosts(){return current()?issuedCosts:null},
        async revision(actor,id,range){
          if(!current()||id!==dealId||!same(range,period))return null
          const version=await posted.revision(actor,id,range)
          return version===statementRevision?version:null
        },
        async statement(actor,id,range){
          if(!current()||id!==dealId||!same(range,period))return null
          const row=await posted.statement(actor,id,range)
          return row&&same(scope,{ref:row.ref,period:row.period,companyId:row.costIssue?.companyId,
            invoiceRevision:row.invoiceRevision,statementRevision:row.revision})?row:null
        },
      },
      async media(...args){
        if(!current())return null
        const row=await records.media(...args)
        if(!row)return null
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
    const desk=createCaseCreativeHandoff(store,identify,selected,assets,approval)
    const result=await desk.reconcile(dealId)
    return current()?result:hold
  }catch{return hold}
}
