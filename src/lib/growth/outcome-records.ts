// Server only. The director and the sales owner have independent logins.
// #9 supplies the adopted quote, order, CRM route and corrected work log.
// Those documents alone establish neither a booked sale nor its attribution.
import type { OrderRef } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import type { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { campaignRecordCheck, type CampaignRecords } from './campaign-records'
import type { CaseOutcomeReader } from './case-outcome'
import { connectConfirmedReorder, openChannelHistory } from './channel'
import type { CrmTarget } from './crm'
import { requireActive } from './job-store'
import { readAssignedCosts, type CostSource } from './order-cost'
import { readSalesOrder, type SalesPartnerSource } from './partner-orders'
import type { PartnerRecords } from './partner-outcome'

type Statement=NonNullable<Awaited<ReturnType<CaseOutcomeReader['statement']>>>
type History=NonNullable<Awaited<ReturnType<SalesPartnerSource['history']>>>
type OwnerDb=NonNullable<Awaited<ReturnType<SalesPartnerSource['ownerDb']>>>

type Media=NonNullable<Awaited<ReturnType<NonNullable<CaseOutcomeReader['signedConversion']>>>>['conversion']['media']
type Measurements=Pick<CampaignRecords,'expenses'>

// The accounting edition advances on every correction, including a return
// or reversal at the same price. Its saleRevision refers to the independent
// sales history. Revoke both snapshots on any intervening change, even undo.
// Only the attribution service can verify a signed conversion; no matching
// date, sales channel or order number is a substitute for that decision.
export interface OutcomeRecords extends Pick<SalesPartnerSource,'ownerDb'|'confirmedReorder'>{
  writer:typeof staffForLeads
  history(director:StaffScope,owner:StaffScope,target:CrmTarget):Promise<History|null>
  measurements?:Measurements
  confirmSales?:()=>void
  accounting:Pick<CaseOutcomeReader,'revision'>&{
    statement(...args:Parameters<CaseOutcomeReader['statement']>):
      Promise<Statement&{readonly saleRevision:number}|null>
  }
  attribution?:CaseOutcomeReader['signedConversion']
  // Explicit null keeps the issued-campaign route on hold until #19 can
  // confirm current access. Leave absent only for existing non-issued reads.
  issuedCosts?:CaseOutcomeReader['issuedCosts']
  exclusion?:CaseOutcomeReader['exclusion']
  partner?:PartnerRecords
}

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('担当者と受注・売上計上の現行版を確認してください')
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)

// Use the owner's unmodified CRM history alongside the manager's existing
// campaign measurement. Only the selected row is joined. No approval, cost,
// attribution or receipt is derived from the sale. The posting reader still
// requires separate current accounting, review and appointment records.
export function bindIssuedSalesHistory(sales:Pick<SalesPartnerSource,'history'|'ownerDb'|'confirmedReorder'>,
  campaign:Measurements):Pick<OutcomeRecords,'ownerDb'|'history'|'confirmedReorder'|'measurements'|'confirmSales'>{
  const {history,ownerDb,confirmedReorder}=sales
  const {expenses}=campaign
  const current=()=>check(sales.ownerDb===ownerDb&&sales.history===history&&
    sales.confirmedReorder===confirmedReorder&&campaign.expenses===expenses)
  return {
    confirmedReorder,measurements:campaign,confirmSales:current,
    ownerDb(owner){current();return ownerDb.call(sales,owner)},
    history(director,owner,target){
      current()
      check(typeof window==='undefined'&&director.role==='admin'&&owner.role==='sales'&&director.actorId!==owner.actorId)
      return history.call(sales,owner,target)
    },
  }
}

async function measuredHistory(raw:History,target:CrmTarget,campaign:Measurements,director:StaffScope,
  report:Statement,media:Media,checks:Array<()=>void>,observed?:()=>string|undefined){
  const {ref,costIssue,invoiceRevision,ownerId,directorId}=report
  check(costIssue&&costIssue.mediaEvidenceId===media.evidenceId&&costIssue.costRevision===media.costRevision&&
    (report.partner||report.exclusion))
  const [row,...others]=raw.cases.filter(c=>c.target.dealId===ref.dealId)
  const sale=row?.outcome
  check(!others.length&&sale&&same(row.target,target)&&same(sale.ref,ref)&&same(sale.lead,target.lead)&&
    row.edition?.invoiceRevision===invoiceRevision&&row.edition.saleRevision===costIssue.saleRevision&&
    sale.state==='recognized'&&sale.bookedJpy!==null&&sale.wonOn===costIssue.wonOn)
  const salesSignal=raw.invalidated,stamp=stableRecord(raw)
  requireActive(salesSignal,report.invalidated)
  const original=await campaign.expenses(director,ref.dealId,media.evidenceId)
  check(original&&same(original.ref,ref)&&(!observed||stableRecord(original.execution)===observed()))
  const {execution,costs}=original
  requireActive(original.invalidated,report.invalidated,salesSignal)
  const {placement,costRevision,...edition}=media
  const {medium,mediaRevision,placement:approval,...executionKey}=execution
  check(medium&&same(executionKey,{...edition,directorId,ownerId,dealId:ref.dealId})&&
    same(placement,approval&&{...approval,mediaRevision})&&costs.revision()===costRevision)
  const measurement=costs.read()
  const {facts,expenses:lines,job}=measurement
  check(job.kind==='draft'&&job.owner_id===ownerId&&job.source_id===media.campaignId&&
    job.request_id===media.requestId&&job.revision===media.draftRevision)
  const {costJpy,referralAuthority,referralReview}=facts
  check(measurement.revision===costRevision&&same(measurement.period,
    {executedAt:media.executedAt,observedAt:media.observedAt})&&
    lines&&same(lines,costIssue.expenses)&&costJpy!==null&&
    (row.expenses==null||same(row.expenses,lines))&&(sale.costJpy===null||sale.costJpy===costJpy)&&
    same({...sale,costJpy,referralAuthority,referralReview},facts)&&
    (sale.referralReview===undefined||same(sale.referralReview,referralReview))&&
    (!report.exclusion||referralReview?.kind==='none'&&referralReview.evidenceId===report.exclusion.evidenceId))
  const originalLive=campaignRecordCheck(original),measured=campaignRecordCheck(measurement)
  const confirm=()=>{
    originalLive()
    measured()
    requireActive(salesSignal)
    check(raw.invalidated===salesSignal&&stamp===stableRecord(raw)&&original.costs===costs&&
      costs.revision()===costRevision&&facts.referralAuthority===referralAuthority&&
      (!sale.referralAuthority||sale.referralAuthority.confirms(referralReview))&&
      (!referralReview||referralAuthority?.confirms(referralReview)))
  }
  confirm()
  checks.push(confirm)
  return {...raw,cases:raw.cases.map(c=>c===row?{...row,expenses:lines,
    outcome:{...sale,costJpy,referralReview,referralAuthority}}:c)}
}

// This entry requires a verified administrator-only projection in addition
// to the statement. Never call the CRM login to fetch accounting records,
// infer missing costs or replace a corrected sale with a bank movement.
export function connectCostedAccounting(base:OutcomeRecords['accounting'],costs:CostSource):OutcomeRecords['accounting']{
  return {
    revision:(...args)=>base.revision(...args),
    async statement(actor,dealId,period){
      try{
        check(typeof window==='undefined'&&actor.role==='admin'&&costs)
        const report=await base.statement(actor,dealId,period)
        check(report&&report.directorId===actor.actorId&&report.ref.dealId===dealId&&same(report.period,period))
        const {ref,invoiceRevision,revision,invalidated}=report
        const stamp=stableRecord(report)
        requireActive(invalidated)
        const verified=await readAssignedCosts(costs,actor,{ref,invoiceRevision,period,statementRevision:revision})
        check(verified&&verified.lines.length===report.lines.length&&
          await base.revision(actor,dealId,period)===revision&&report.invalidated===invalidated&&stamp===stableRecord(report))
        requireActive(invalidated,verified.invalidated)
        for(const [i,line] of report.lines.entries()){
          const cost=verified.lines[i]
          check(cost.state==='confirmed'&&cost.quoteId===line.quote_id&&cost.priceRevision===line.price_revision&&
            cost.costJpy===line.costJpy)
        }
        return {...report,invalidated:AbortSignal.any([invalidated,verified.invalidated])}
      }catch{return null}
    },
  }
}

// The accounting owner can reconcile a statement independently. The
// integrated reader must additionally bind the real salesperson before
// reporting attribution or profit. Neither path creates an owner login.
export function connectCostedOutcomeRecords(records:OutcomeRecords,costs:CostSource):CaseOutcomeReader{
  return {...connectOutcomeRecords(records),...connectCostedAccounting(records.accounting,costs)}
}

// The case view has already selected its medium and media revision. Match
// the entire execution, including fields outside the accounting signature.
export function connectOutcomeRecords(records:OutcomeRecords,observed?:()=>string|undefined):CaseOutcomeReader{
  const reorder=connectConfirmedReorder(records)
  return {
    get issuedCosts(){return records.issuedCosts},
    get exclusion(){return records.exclusion},
    revision:(...args)=>records.accounting.revision(...args),
    statement:(...args)=>records.accounting.statement(...args),
    async signedConversion(...args){
      return records.attribution?records.attribution(...args):null
    },
    bindSales(director,report,media){
      const {ownerId,ref,invoiceRevision}=report
      check(typeof window==='undefined'&&director.role==='admin'&&director.actorId===report.directorId&&
        'saleRevision' in report&&typeof report.saleRevision==='number'&&
        Number.isSafeInteger(report.saleRevision)&&report.saleRevision>0)
      const owner=Object.freeze({actorId:ownerId,role:'sales'} as const)
      const checks:Array<()=>void>=[]
      const {measurements,history:read,ownerDb,confirmSales}=records
      const expenses=measurements?.expenses
      const connected=()=>{
        check(records.measurements===measurements&&measurements?.expenses===expenses&&
          records.history===read&&records.ownerDb===ownerDb&&records.confirmSales===confirmSales)
        confirmSales?.()
      }
      const stamps=new Map<string,string>()
      let db:OwnerDb|null=null,history:History|null=null,target:CrmTarget|null=null
      async function load(key:CrmTarget){
        connected()
        const rows=await records.history(director,owner,structuredClone(key))
        connected()
        if(rows&&'period' in rows)check(same(rows.period,report.period))
        if(measurements===undefined)return reorder.attach(rows,director,owner,key)
        check(rows&&media&&measurements)
        const selected=await measuredHistory(rows,key,measurements,director,report,media,checks,observed)
        connected()
        return reorder.attach(selected,director,owner,key)
      }
      async function login(){
        const session=await records.writer()
        check(session&&session.actor===ownerId)
        const profile=await session.db.from('profiles').select('role').eq('id',ownerId).single()
        check(!profile.error&&profile.data?.role==='sales')
      }
      async function document(connection:OwnerDb,data:History,key:OrderRef){
        const row=data.cases.find(c=>c.target.dealId===key.dealId)
        check(row&&same(row.outcome?.ref,key)&&key.clientId===ref.clientId&&
          (same(key,ref)||same(key,data.acquisition)))
        const current=await readSalesOrder(connection,ownerId,row,key,same(key,ref)?report.lines.map(
          ({quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy})=>
            ({quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy})):undefined)
        check(current)
        return current
      }
      return {
        partner:records.partner,
        async ownerDb(id){
          check(id===ownerId&&!db)
          await login()
          db=await records.ownerDb(ownerId)
          return db
        },
        async history(actor,key){
          check(db&&!history&&same(actor,owner)&&key.dealId===ref.dealId&&key.lead.clientId===ref.clientId)
          target=structuredClone(key)
          history=await load(target)
          check(history&&history.cases.every(c=>c.target.lead.clientId===ref.clientId))
          requireActive(history.invalidated,report.invalidated)
          const selected=history.cases.find(c=>c.target.dealId===ref.dealId)
          check(selected?.edition?.invoiceRevision===invoiceRevision&&selected.edition.saleRevision===report.saleRevision)
          return history
        },
        async agreement(actor,key){
          check(db&&history&&same(actor,owner)&&!stamps.has(key.dealId))
          const {stamp,order}=await document(db,history,key)
          stamps.set(key.dealId,stamp)
          return order
        },
        async recheck(){
          check(target&&history&&stamps.has(ref.dealId))
          await login()
          const current=await records.ownerDb(ownerId)
          check(current)
          const latest=await load(target)
          check(latest&&same(latest,history))
          const {history:checked,confirm}=openChannelHistory(latest,target)
          const live=checked.invalidated
          requireActive(live,history.invalidated,report.invalidated)
          for(const [dealId,previous] of stamps){
            const key=dealId===ref.dealId?ref:latest.acquisition
            check(key&&key.dealId===dealId&&previous===(await document(current,checked,key)).stamp)
          }
          return ()=>{confirm();connected();check(reorder.current());for(const verify of checks)verify()}
        },
      }
    },
  }
}
