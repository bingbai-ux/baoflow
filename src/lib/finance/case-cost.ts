import type { SupabaseClient } from '@supabase/supabase-js'
import type { OrderRef } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import type { InvoiceLine } from '../process/invoice-format'
import { readCostLinks, type SupplierRecords } from './case-accounting'
import { admin, amount, check, id, isoDay, stableSnapshot } from './check'
import { assignedAgreement } from './factory-receipts'

type Period=Readonly<{from:string;through:string}>
type Line=Required<Pick<InvoiceLine,'quote_id'|'price_revision'|'quantity'|'quantity_unit'|'unit_jpy'|'net_jpy'>>
type Posting=Readonly<Line & {bookedJpy:number|null;returnedNetJpy:number;costJpy:number|null}>
type Scope=Readonly<{directorId:string;ref:OrderRef;period:Period;invoiceRevision:string;saleRevision:number}>
type Statement=Scope & Readonly<{ownerId:string;revision:number;operationRevision:number;
  lines:readonly Posting[];invalidated:AbortSignal}>
type Request=[actor:StaffScope,dealId:string,period:Period]

// This is an independent, complete, current cost-of-sales extract, after
// returns and corrections. The publisher must invalidate it on every change.
// It is not an allocation of debits, FX, inventory or case-wide expenses.
export type PostedCosts=Scope & Readonly<{
  companyId:string;officeId:string;statementRevision:number;complete:true;invalidated:AbortSignal
  kind:'cost-of-sales';currency:'JPY';tax:'excluded'
  lines:readonly Readonly<{
    quoteId:string;orderId:string;invoiceId:string;invoiceVersion:number;invoiceDigest:string
    settlementId:string;journalId:string;revision:number;postedOn:string;status:'posted';netJpy:number
  }>[]
}>
export interface CaseCostRecords {
  sales:{
    revision(...args:Request):Promise<number|null>
    statement(...args:Request):Promise<Statement|null>
  }
  costs(...args:Request):Promise<PostedCosts|null>
  supplier(orderId:string):SupplierRecords|null
}

const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
const reason='担当・合意版・売上と発注別の原価、訂正後の仕訳を確認してください'
type Need='assignment'|'sales'|'costs'|'journals'|'mismatch'

// Server-only input to the outcome reader. It still verifies the distinct
// salesperson, sale state, CRM attribution and work log. Do not expose a
// margin here or pass a supplier ID, amount or journal to the sales desk.
export function createCostCheckedAccounting(db:SupabaseClient,records:CaseCostRecords){
  async function assigned(actor:StaffScope,dealId:string,period:Period){
    admin(actor)
    check(typeof window==='undefined'&&isoDay(period.from)&&isoDay(period.through)&&period.from<=period.through,reason)
    const signed=await assignedAgreement(db,dealId,null)
    check(signed.scope.role==='admin'&&signed.scope.actorId===actor.actorId,reason)
    return signed
  }
  async function review(actor:StaffScope,dealId:string,range:Period){
    let need:Need='assignment'
    try{
      const args:Request=[Object.freeze({...actor}),dealId,Object.freeze({...range})]
      const {ref,scope}=await assigned(...args)
      need='sales'
      const revision=await records.sales.revision(...args)
      check(amount(revision,1),reason)
      const sale=await records.sales.statement(...args)
      check(sale&&sale.revision===revision&&sale.directorId===scope.actorId&&same(sale.ref,ref)&&
        id(sale.ownerId)&&sale.ownerId!==scope.actorId&&same(sale.period,args[2])&&
        sale.invoiceRevision===scope.revision&&amount(sale.saleRevision,1)&&amount(sale.operationRevision)&&
        sale.lines.length===scope.lines.length&&sale.invalidated instanceof AbortSignal&&!sale.invalidated.aborted,reason)
      const {invalidated,...statement}=sale
      const snapshot=structuredClone(statement)
      check(snapshot.lines.every(l=>amount(l.returnedNetJpy)&&amount(l.bookedJpy)&&
        l.bookedJpy<=l.net_jpy-l.returnedNetJpy),reason)
      need='costs'
      check(snapshot.lines.every(l=>amount(l.costJpy)),reason)
      const current=await records.costs(...args)
      check(current&&current.complete===true&&current.kind==='cost-of-sales'&&current.currency==='JPY'&&
        current.tax==='excluded'&&current.invalidated instanceof AbortSignal&&!current.invalidated.aborted,reason)
      const {invalidated:costLive,...data}=current
      const costs=structuredClone(data)
      need='mismatch'
      check(costs.directorId===scope.actorId&&same(costs.ref,ref)&&same(costs.period,args[2])&&
        costs.companyId===scope.issuerId&&costs.invoiceRevision===scope.revision&&
        costs.statementRevision===revision&&costs.saleRevision===snapshot.saleRevision&&
        costs.lines.length===snapshot.lines.length,reason)
      need='journals'
      const links=await readCostLinks(db,dealId,args[2].through,id=>records.supplier(id))
      check(links,reason)
      need='mismatch'
      check(links.actorId===scope.actorId&&same(links.ref,ref)&&links.companyId===scope.issuerId&&
        links.invoiceRevision===scope.revision&&links.lines.length===snapshot.lines.length,reason)
      const entries=new Map(costs.lines.map(c=>[c.orderId,c]))
      const used=new Set(links.lines.flatMap(p=>p.versions))
      for(const [i,purchase] of links.lines.entries()){
        const row=snapshot.lines[i],cost=entries.get(purchase.orderId)
        const {quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}=row
        check(same(purchase.line,{quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy})&&
          cost&&cost.quoteId===quote_id&&costs.officeId===purchase.officeId&&cost.invoiceId===purchase.invoiceId&&
          cost.invoiceVersion===purchase.invoiceVersion&&cost.invoiceDigest===purchase.invoiceDigest&&
          cost.settlementId===purchase.settlementId&&id(cost.journalId)&&!used.has(cost.journalId)&&
          cost.status==='posted'&&amount(cost.revision,1)&&cost.netJpy===row.costJpy&&
          isoDay(cost.postedOn)&&cost.postedOn>=args[2].from&&cost.postedOn<=args[2].through,reason)
        entries.delete(cost.orderId)
        used.add(cost.journalId)
      }
      const live=AbortSignal.any([invalidated,costLive,links.invalidated])
      check(!entries.size&&await records.sales.revision(...args)===revision&&
        same(await assigned(...args),{ref,scope})&&same(args,[actor,dealId,range])&&
        sale.invalidated===invalidated&&current.invalidated===costLive&&!live.aborted&&
        same(sale,{...snapshot,invalidated})&&same(current,{...costs,invalidated:costLive}),reason)
      return {state:'matched',need:null,statement:{...snapshot,invalidated:live}} as const
    }catch{return {state:'held',need,statement:null} as const}
  }
  return {
    async revision(...args:Request){
      try{
        const pinned:Request=[Object.freeze({...args[0]}),args[1],Object.freeze({...args[2]})]
        const first=await assigned(...pinned)
        const n=await records.sales.revision(...pinned)
        return amount(n,1)&&same(first,await assigned(...pinned))&&same(args,pinned)?n:null
      }catch{return null}
    },
    async statement(...args:Request){return (await review(...args)).statement},
    async inspect(...args:Request){
      const {state,need}=await review(...args)
      return {state,need}
    },
  }
}
