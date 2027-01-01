// Server only. The director and the sales owner have independent logins.
// #9 supplies the adopted quote, order, CRM route and corrected work log.
// Those documents alone establish neither a booked sale nor its attribution.
import type { OrderRef } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import type { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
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

// The accounting edition advances on every correction, including a return
// or reversal at the same price. Its saleRevision refers to the independent
// sales history. Revoke both snapshots on any intervening change, even undo.
// Only the attribution service can verify a signed conversion; no matching
// date, sales channel or order number is a substitute for that decision.
export interface OutcomeRecords extends Pick<SalesPartnerSource,'ownerDb'|'confirmedReorder'>{
  writer:typeof staffForLeads
  history(director:StaffScope,owner:StaffScope,target:CrmTarget):Promise<History|null>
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

export function connectOutcomeRecords(records:OutcomeRecords):CaseOutcomeReader{
  const reorder=connectConfirmedReorder(records)
  return {
    get issuedCosts(){return records.issuedCosts},
    get exclusion(){return records.exclusion},
    revision:(...args)=>records.accounting.revision(...args),
    statement:(...args)=>records.accounting.statement(...args),
    async signedConversion(...args){
      return records.attribution?records.attribution(...args):null
    },
    bindSales(director,report){
      const {ownerId,ref,invoiceRevision}=report
      check(typeof window==='undefined'&&director.role==='admin'&&director.actorId===report.directorId&&
        'saleRevision' in report&&typeof report.saleRevision==='number'&&
        Number.isSafeInteger(report.saleRevision)&&report.saleRevision>0)
      const owner=Object.freeze({actorId:ownerId,role:'sales'} as const)
      const stamps=new Map<string,string>()
      let db:OwnerDb|null=null,history:History|null=null,target:CrmTarget|null=null
      async function load(key:CrmTarget){
        const rows=await records.history(director,owner,structuredClone(key))
        return reorder.attach(rows,director,owner,key)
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
          return ()=>{confirm();check(reorder.current())}
        },
      }
    },
  }
}
