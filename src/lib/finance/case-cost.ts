import type { SupabaseClient } from '@supabase/supabase-js'
import type { OrderRef } from '../contracts/operations'
import type { CostPeriod as Period, OrderCostResult, OrderCostTarget, ReadOrderCosts } from '../contracts/order-cost'
import type { StaffScope } from '../contracts/work'
import type { InvoiceLine } from '../process/invoice-format'
import type { JournalApproval } from './accounting'
import { readCostLinks, type SupplierRecords } from './case-accounting'
import type { CollectionEvidence } from './case-collections'
import { admin, amount, check, id, isoDay, stableSnapshot } from './check'
import { assignedAgreement, confirmedPurchaseCancellation } from './factory-receipts'

type Line=Required<Pick<InvoiceLine,'quote_id'|'price_revision'|'quantity'|'quantity_unit'|'unit_jpy'|'net_jpy'>>
type Posting=Readonly<Line & {bookedJpy:number|null;returnedNetJpy:number;costJpy:number|null}>
type Scope=Readonly<{directorId:string;ref:OrderRef;period:Period;invoiceRevision:string;saleRevision:number}>
type Statement=Scope & Readonly<{ownerId:string;revision:number;operationRevision:number;
  lines:readonly Posting[];invalidated:AbortSignal}>
type Request=[actor:StaffScope,dealId:string,period:Period]

// Complete coverage of the current cost-of-sales records after returns and
// corrections. An explicit null amount remains unknown, never a zero.
// The publisher must invalidate the extract on every change.
// It is not an allocation of debits, FX, inventory or case-wide expenses.
export type PostedCosts=Scope & Readonly<{
  companyId:string;officeId:string;statementRevision:number;complete:true;invalidated:AbortSignal
  kind:'cost-of-sales';currency:'JPY';tax:'excluded'
  lines:readonly Readonly<{
    quoteId:string;orderId:string;invoiceId:string;invoiceVersion:number;invoiceDigest:string
    settlementId:string;journalId:string;revision:number;postedOn:string;status:'posted';netJpy:number|null
  }>[]
}>
// The accounting owner retains the issued publications independently of
// the current extract. The configured issuer is not supplied by a caller.
// Corrections replace whole order postings, including explicit missing amounts.
export type CostOriginals=Omit<PostedCosts,'lines'> & Readonly<{
  publisherId:string
  versions:readonly Readonly<{
    issueId:string;replaces:string|null;status:'issued'|'withdrawn';line:PostedCosts['lines'][number]
  }>[]
}>
export interface CaseCostRecords {
  // Retire the current statement's signal on corrections, loss of the
  // administrator's assignment or withdrawal, even if later restored.
  sales:{
    revision(...args:Request):Promise<number|null>
    statement(...args:Request):Promise<Statement|null>
  }
  costs(...args:Request):Promise<PostedCosts|null>
  // Invalidate the entire publication on correction, withdrawal, reassignment
  // or loss of source access, even on a later restoration of the same amount.
  publisher:Readonly<{id:string;originals(...args:Request):Promise<CostOriginals|null>}>|null
  supplier(orderId:string):SupplierRecords|null
}

const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
const reason='担当・合意版・売上と発注別の原価、訂正後の仕訳を確認してください'
type Need='assignment'|'sales'|'costs'|'journals'|'order-cancelled'|'mismatch'

function capture<T extends {invalidated:AbortSignal}>(value:T|null){
  check(value && value.invalidated instanceof AbortSignal && !value.invalidated.aborted,reason)
  const {invalidated,...data}=value
  return {invalidated,data:structuredClone(data)}
}

// A direct case review and a separately authorised publication must both
// re-read the same accounting owners. Never switch to a replacement reader
// mid-review, even when it returns the same amount and publisher ID.
function costReaders(records:Pick<CaseCostRecords,'publisher'|'costs'>){
  const {publisher,costs}=records
  check(publisher&&id(publisher.id),reason)
  const {id:issuer,originals}=publisher
  const current=()=>records.publisher===publisher&&publisher.id===issuer&&
    publisher.originals===originals&&records.costs===costs
  return {issuer,current,
    costs(...args:Request){check(current(),reason);return costs.call(records,...args)},
    originals(...args:Request){check(current(),reason);return originals.call(publisher,...args)},
  }
}

function matchOriginals(issuer:string,originals:Omit<CostOriginals,'invalidated'>,costs:Omit<PostedCosts,'invalidated'>){
  const {versions,publisherId,...scope}=originals,{lines,...expected}=costs
  check(id(issuer)&&publisherId===issuer&&same(scope,expected)&&Array.isArray(versions),reason)
  const latest=new Map<string,CostOriginals['versions'][number]>()
  const issued=new Set<string>(),journals=new Map<string,string>()
  // A corrected cost can retain its own supplier document and settlement.
  // Neither may support another order, even via a superseded issue. This
  // checks the publication itself without borrowing the seller's PO access.
  const settlements=new Map<string,string>(),documents=new Map<string,string>()
  const editions=new Map<string,string>()
  function retain(owners:Map<string,string>,reference:string,owner:string){
    check(id(reference)&&(!owners.has(reference)||owners.get(reference)===owner),reason)
    owners.set(reference,owner)
  }
  for(const version of [...versions].sort((a,b)=>a.line.revision-b.line.revision)){
    const {line,issueId,replaces,status}=version
    const prior=latest.get(line.orderId)
    check(status==='issued'&&id(issueId)&&!issued.has(issueId)&&replaces===(prior?.issueId??null)&&
      line.revision===(prior?.line.revision??0)+1&&line.status==='posted'&&id(line.orderId)&&
      line.journalId!==line.settlementId&&!settlements.has(line.journalId)&&!journals.has(line.settlementId)&&
      (!prior||prior.line.quoteId===line.quoteId&&prior.line.invoiceId===line.invoiceId)&&
      id(line.invoiceId)&&amount(line.invoiceVersion,1)&&/^[a-f0-9]{64}$/.test(line.invoiceDigest)&&isoDay(line.postedOn)&&
      line.postedOn<=scope.period.through&&(amount(line.netJpy)||line.netJpy===null),reason)
    issued.add(issueId)
    retain(journals,line.journalId,line.orderId)
    retain(settlements,line.settlementId,line.orderId)
    retain(documents,line.invoiceDigest,line.orderId)
    // A cost correction can keep the bill or cite a new edition. It cannot
    // silently replace the file for the same order, invoice and edition.
    retain(editions,stableSnapshot([line.orderId,line.invoiceId,line.invoiceVersion]),line.invoiceDigest)
    latest.set(line.orderId,version)
  }
  check(latest.size===lines.length,reason)
  const remaining=new Set(latest.keys())
  for(const line of lines)check(same(latest.get(line.orderId)?.line,line)&&remaining.delete(line.orderId),reason)
  return latest
}

// Server-only input to the outcome reader. It still verifies the distinct
// salesperson, sale state, CRM attribution and work log. Do not expose a
// margin here or pass a supplier ID, amount or journal to the sales desk.
export function createCostCheckedAccounting(db:SupabaseClient,records:CaseCostRecords){
  // A replacement sales register can have the same statement number and
  // amounts after a return. Keep its identity through the last case read.
  function salesReader(){
    const {sales}=records,{revision,statement}=sales
    const current=()=>records.sales===sales&&sales.revision===revision&&sales.statement===statement
    return {current,
      revision(...args:Request){check(current(),reason);return revision.call(sales,...args)},
      statement(...args:Request){check(current(),reason);return statement.call(sales,...args)},
    }
  }
  async function assigned(actor:StaffScope,dealId:string,period:Period){
    admin(actor)
    check(typeof window==='undefined'&&isoDay(period.from)&&isoDay(period.through)&&period.from<=period.through,reason)
    const signed=await assignedAgreement(db,dealId,null)
    check(signed.scope.role==='admin'&&signed.scope.actorId===actor.actorId,reason)
    return signed
  }
  async function review(actor:StaffScope,dealId:string,range:Period,target?:OrderCostTarget,explain=false,
    invoice?:CollectionEvidence['key']){
    let need:Need='assignment'
    try{
      const requested=target&&structuredClone(target)
      const args:Request=[Object.freeze({...actor}),dealId,Object.freeze({...range})]
      const {ref,scope}=await assigned(...args)
      if(invoice){
        const {actorId,companyId,agreementRevision,invoiceId,approvalId,...parent}=invoice
        check(same(parent,ref)&&actorId===scope.actorId&&companyId===scope.issuerId&&
          agreementRevision===scope.revision&&id(invoiceId)&&id(approvalId),reason)
      }
      const byOrder=!!(requested||invoice)
      if(requested)check(same(requested.ref,ref)&&requested.invoiceRevision===scope.revision&&
        same(requested.period,args[2])&&Array.isArray(requested.orders)&&requested.orders.length===scope.lines.length,reason)
      need='costs'
      const source=costReaders(records),{supplier}=records
      need='sales'
      const sales=salesReader()
      const revision=await sales.revision(...args)
      check(amount(revision,1)&&(!requested||requested.statementRevision===revision),reason)
      const sale=await sales.statement(...args)
      check(sale&&sale.revision===revision&&sale.directorId===scope.actorId&&same(sale.ref,ref)&&
        id(sale.ownerId)&&sale.ownerId!==scope.actorId&&same(sale.period,args[2])&&
        sale.invoiceRevision===scope.revision&&amount(sale.saleRevision,1)&&amount(sale.operationRevision)&&
        sale.lines.length===scope.lines.length&&sale.invalidated instanceof AbortSignal&&!sale.invalidated.aborted,reason)
      const {invalidated,...statement}=sale
      const snapshot=structuredClone(statement)
      check(snapshot.lines.every(l=>amount(l.returnedNetJpy)&&amount(l.bookedJpy)&&
        l.bookedJpy<=l.net_jpy-l.returnedNetJpy),reason)
      need='costs'
      check(snapshot.lines.every(l=>amount(l.costJpy)||(byOrder&&l.costJpy===null)),reason)
      check(sales.current()&&records.supplier===supplier,reason)
      const current=await source.costs(...args)
      check(current&&current.complete===true&&current.kind==='cost-of-sales'&&current.currency==='JPY'&&
        current.tax==='excluded',reason)
      const {invalidated:costLive,data:costs}=capture(current)
      const original=capture(await source.originals(...args))
      need='mismatch'
      check(costs.directorId===scope.actorId&&same(costs.ref,ref)&&same(costs.period,args[2])&&
        costs.companyId===scope.issuerId&&costs.invoiceRevision===scope.revision&&
        costs.statementRevision===revision&&costs.saleRevision===snapshot.saleRevision&&
        costs.lines.length===snapshot.lines.length,reason)
      matchOriginals(source.issuer,original.data,costs)
      need='journals'
      const links=await readCostLinks(db,dealId,args[2].through,id=>{
        check(source.current()&&sales.current()&&records.supplier===supplier,reason)
        return supplier.call(records,id)
      },invoice)
      // A missing settlement alone is not evidence of cancellation. Only
      // the assigned administrator's inspection may explain that hold.
      if(!links&&explain&&await confirmedPurchaseCancellation(db,ref,scope)&&
        same(args,[actor,dealId,range]))need='order-cancelled'
      check(links,reason)
      need='mismatch'
      check(links.actorId===scope.actorId&&same(links.ref,ref)&&links.companyId===scope.issuerId&&
        links.invoiceRevision===scope.revision&&links.lines.length===snapshot.lines.length,reason)
      const entries=new Map(costs.lines.map(c=>[c.orderId,c]))
      const used=new Set(links.lines.flatMap(p=>p.versions))
      const settlements=new Map(links.lines.map(p=>[p.orderId,new Set(p.versions)]))
      check(original.data.versions.every(({line})=>settlements.get(line.orderId)?.has(line.settlementId)&&
        !used.has(line.journalId)),reason)
      const lines:OrderCostResult['lines'][number][]=[]
      const expected=new Map(requested?.orders.map(o=>[o.orderId,o]))
      for(const [i,purchase] of links.lines.entries()){
        const row=snapshot.lines[i],cost=entries.get(purchase.orderId)
        const {quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}=row
        check(same(purchase.line,{quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy})&&
          cost&&cost.quoteId===quote_id&&costs.officeId===purchase.officeId&&cost.invoiceId===purchase.invoiceId&&
          cost.invoiceVersion===purchase.invoiceVersion&&cost.invoiceDigest===purchase.invoiceDigest&&
          cost.settlementId===purchase.settlementId&&id(cost.journalId)&&!used.has(cost.journalId)&&
          cost.status==='posted'&&amount(cost.revision,1)&&
          (amount(cost.netJpy)||(byOrder&&cost.netJpy===null))&&
          isoDay(cost.postedOn)&&cost.postedOn>=args[2].from&&cost.postedOn<=args[2].through,reason)
        const verified={orderId:purchase.orderId,quoteId:purchase.line.quote_id,priceRevision:purchase.line.price_revision}
        if(requested)check(same(expected.get(purchase.orderId),verified)&&expected.delete(purchase.orderId),reason)
        // A missing amount is meaningful only after both owners have
        // identified the same order, invoice and current corrected journal.
        if(row.costJpy===null||cost.netJpy===null){
          check(byOrder,reason)
          lines.push({...verified,state:'missing',costJpy:null})
        }else{
          check(cost.netJpy===row.costJpy,reason)
          lines.push({...verified,state:'confirmed',costJpy:cost.netJpy})
        }
        entries.delete(cost.orderId)
        used.add(cost.journalId)
      }
      // A replacement object may leave the first snapshot unchanged. Read
      // all owners again, retaining every revocation signal for the caller.
      const [updatedSale,updatedCosts,updatedOriginal]=await Promise.all([
        sales.statement(...args),source.costs(...args),source.originals(...args),
      ])
      const nextSale=capture(updatedSale),nextCosts=capture(updatedCosts),nextOriginal=capture(updatedOriginal)
      const live=AbortSignal.any([invalidated,costLive,links.invalidated,original.invalidated,
        nextSale.invalidated,nextCosts.invalidated,nextOriginal.invalidated])
      check(!entries.size&&!expected.size&&same(snapshot,nextSale.data)&&same(costs,nextCosts.data)&&
        same(original.data,nextOriginal.data)&&await sales.revision(...args)===revision&&
        same(await assigned(...args),{ref,scope})&&same(args,[actor,dealId,range])&&
        (!requested||same(requested,target))&&
        source.current()&&sales.current()&&records.supplier===supplier&&
        sale.invalidated===invalidated&&current.invalidated===costLive&&!live.aborted&&
        same(sale,{...snapshot,invalidated})&&same(current,{...costs,invalidated:costLive}),reason)
      const orders:OrderCostResult={directorId:scope.actorId,ref,period:{from:range.from,through:range.through},
        invoiceRevision:scope.revision,statementRevision:revision,currency:'JPY',tax:'excluded',invalidated:live,lines}
      const active=()=>!live.aborted&&source.current()&&sales.current()&&records.supplier===supplier
      return {state:'matched',need:null,statement:{...snapshot,invalidated:live},orders,active} as const
    }catch{return {state:'held',need,statement:null} as const}
  }
  const orderCosts:ReadOrderCosts=async(actor,target)=>{
    try{
      const result=await review(actor,target.ref.dealId,target.period,target)
      return result.state==='matched'&&!result.orders.invalidated.aborted?result.orders:null
    }catch{return null}
  }
  return {
    orderCosts,
    // The assigned invoice supplies the identity, never an incoming order
    // list. Keep the journals private and recheck after the last login read.
    async forInvoice(key:CollectionEvidence['key'],period:Period){
      const invoice=Object.freeze({...key})
      const result=await review({role:'admin',actorId:invoice.actorId},invoice.dealId,period,undefined,false,invoice)
      if(result.state!=='matched')return null
      const {currency,tax,lines,statementRevision}=result.orders
      return ()=>result.active()&&same(invoice,key)?{currency,tax,statementRevision,period:result.orders.period,
        lines:lines.map(({orderId,state,costJpy})=>({orderId,state,costJpy}))}:null
    },
    async revision(...args:Request){
      try{
        const pinned:Request=[Object.freeze({...args[0]}),args[1],Object.freeze({...args[2]})]
        const first=await assigned(...pinned)
        const sales=salesReader()
        const n=await sales.revision(...pinned)
        return amount(n,1)&&same(first,await assigned(...pinned))&&same(args,pinned)&&sales.current()?n:null
      }catch{return null}
    },
    async statement(...args:Request){return (await review(...args)).statement},
    async inspect(...args:Request){
      const {state,need}=await review(...args,undefined,true)
      return {state,need}
    },
  }
}

// A manager who is not the assigned seller cannot use the direct accounting
// path above. A distinct, already issued cost statement may be read only for
// the exact campaign and accounting period for which access was verified.
// Never fall back to this path when a direct read fails.
type PublicationTarget=Omit<OrderCostTarget,'orders'> & Readonly<{companyId:string}>
type Release=PublicationTarget & Readonly<{
  ownerId:string;directorId:string;publisherId:string;officeId:string;saleRevision:number
  evidenceId:string;revision:number
}>
type Retained<T>=Readonly<{release:Release;invalidated:AbortSignal} & T>
type ReleasedLine=OrderCostTarget['orders'][number] & Readonly<{issueId:string;costJpy:number|null}>
type ReadPublication<T>=(actor:StaffScope,scope:PublicationTarget)=>Promise<Retained<T>|null>

// Only trusted server owners can supply these records. Authorization checks
// the exact historical decision and the viewer's current direct or delegated
// inspection right. The accounting owner retains the approved mapping and
// per-order issue IDs. All sources must revoke on any change, including expiry.
export interface CostPublications extends Pick<CaseCostRecords,'publisher'|'costs'> {
  access:ReadPublication<{purpose:'case-contribution';atDecision:'matched';asOf:'matched'
    proof:Readonly<Pick<JournalApproval,'approvalId'>&{approvedMs:number;fromMs:number;untilMs:number}>}>
  publication:ReadPublication<{state:'issued';orders:readonly ReleasedLine[]}>
}
// Only the director's private projection retains the exclusive read deadline
// for the remaining asynchronous checks, never the approval or office record.
type PublishedResult=OrderCostResult & Pick<Release,'companyId'|'evidenceId'|'revision'|'ownerId'|'saleRevision'> &
  Readonly<{accessUntilMs:number}>

type Inspection=Pick<JournalApproval,'approvalId'> & Readonly<{actor:StaffScope;purpose:'case-contribution'}>
export interface CostAccessOriginals {
  // The two owners resolve a unique cost inspection approval and its direct
  // right. A journal or supplier payment approval is never a substitute.
  decision:ReadPublication<Inspection & Pick<JournalApproval,'status'> & {approvedMs:number}>
  current:ReadPublication<Inspection & {direct:boolean;complete:true;checkedMs:number
    fromMs:number;untilMs:number;withdrawnMs:number|null}>
}

function publicationTarget(requested:PublicationTarget){
  const {ref:{clientId,agreementId,dealId,seq},invoiceRevision,period,companyId,statementRevision}=requested
  check([clientId,agreementId,dealId,invoiceRevision,companyId].every(id)&&amount(seq,1)&&
    amount(statementRevision,1)&&isoDay(period.from)&&isoDay(period.through)&&period.from<=period.through&&
    same(requested,{ref:{clientId,agreementId,dealId,seq},invoiceRevision,period:{from:period.from,through:period.through},
      companyId,statementRevision}),reason)
}

function matchesRelease(release:Release,director:StaffScope,requested:PublicationTarget){
  const {directorId,ownerId,publisherId,officeId,saleRevision,evidenceId,revision,...scope}=release
  return directorId===director.actorId&&id(ownerId)&&directorId!==ownerId&&id(publisherId)&&
    id(officeId)&&amount(saleRevision,1)&&id(evidenceId)&&!/\s/.test(evidenceId)&&
    amount(revision,1)&&same(scope,requested)
}

// Server adapter for an already issued, direct inspection right. The
// approval ID and exact release revision identify the retained decision.
// Both readers must revoke on correction, reassignment or expiry, even
// after reinstatement. No delegation policy, signing or transfer authority.
export function publishedCostAccess(records:CostAccessOriginals|null):CostPublications['access']{
  const decision=records?.decision,current=records?.current
  return async(actor,target)=>{
    if(typeof window!=='undefined'||!records||!decision||!current)return null
    try{
      admin(actor)
      const director=Object.freeze({...actor}),requested=structuredClone(target)
      publicationTarget(requested)
      const bound=()=>records.decision===decision&&records.current===current
      check(bound()&&!Object.is(decision,current),reason)
      const saved=await decision.call(records,director,structuredClone(requested))
      const prior=capture(saved)
      const {actor:viewer,approvalId,approvedMs,status,release,purpose}=prior.data
      check(bound()&&same(viewer,director)&&purpose==='case-contribution'&&status==='approved'&&
        id(approvalId)&&amount(approvedMs)&&matchesRelease(release,director,requested),reason)
      const live=capture(await current.call(records,director,structuredClone(requested)))
      const right=live.data
      const {fromMs,untilMs,checkedMs}=right,now=Date.now()
      check(right.direct===true&&right.complete===true&&right.withdrawnMs===null&&
        right.purpose===purpose&&right.approvalId===approvalId&&same(right.actor,viewer)&&same(right.release,release)&&
        amount(fromMs)&&fromMs<=approvedMs&&amount(checkedMs,approvedMs)&&checkedMs<=now&&
        amount(untilMs)&&now<untilMs&&bound()&&same(director,actor)&&same(requested,target)&&
        saved?.invalidated===prior.invalidated&&same(capture(saved).data,prior.data),reason)
      const invalidated=AbortSignal.any([prior.invalidated,live.invalidated])
      check(!invalidated.aborted,reason)
      // The outer reader compares this private proof across its two reads.
      // Only its explicitly projected cost lines leave the reader.
      return {release,purpose,atDecision:'matched',asOf:'matched',invalidated,
        proof:{approvalId,approvedMs,fromMs,untilMs}}
    }catch{return null}
  }
}

export function publishedOrderCosts(db:SupabaseClient,records:CostPublications|null){
  return async function read(actor:StaffScope,target:PublicationTarget):Promise<PublishedResult|null>{
    if(typeof window!=='undefined'||!records)return null
    try{
      admin(actor)
      const director=Object.freeze({...actor}),requested=structuredClone(target)
      const {ref,invoiceRevision,period,companyId,statementRevision}=requested
      const {clientId,agreementId,dealId,seq}=ref
      publicationTarget(requested)
      const {access,publication}=records
      check(!Object.is(access,publication),reason)
      const readers=costReaders(records)
      const current=()=>records.access===access&&records.publication===publication&&readers.current()
      async function authorize(){
        const login=await db.auth.getUser()
        check(!login.error&&login.data.user?.id===director.actorId,reason)
        const profile=await db.from('profiles').select('id,role').eq('id',director.actorId).single()
        check(!profile.error&&profile.data?.id===director.actorId&&profile.data.role==='admin'&&current(),reason)
        const grant=capture(await access.call(records,director,structuredClone(requested)))
        const {release,purpose,atDecision,asOf,proof}=grant.data
        // The retained right may expire while reading the active deal and
        // agreement, even on the final pass before the issuer signals expiry.
        function active(){
          if(!current()||grant.invalidated.aborted)return false
          const now=Date.now()
          return !!proof&&id(proof.approvalId)&&amount(proof.fromMs)&&amount(proof.approvedMs,proof.fromMs)&&
            proof.approvedMs<=now&&amount(proof.untilMs)&&now<proof.untilMs
        }
        const {ownerId,publisherId}=release
        check(purpose==='case-contribution'&&atDecision==='matched'&&asOf==='matched'&&
          publisherId===readers.issuer&&matchesRelease(release,director,requested)&&active(),reason)
        const deal=await db.from('deals').select('id,client_id,sales_user_id,archived_at').eq('id',dealId).single()
        check(!deal.error&&deal.data?.id===dealId&&deal.data.client_id===clientId&&
          deal.data.sales_user_id===ownerId&&deal.data.archived_at===null&&active(),reason)
        const bill=await db.from('order_agreements')
          .select('id,deal_id,seq,status,issuer:snapshot->issuer->>id,revision:snapshot->>revision,lines:snapshot->lines')
          .eq('deal_id',dealId).eq('status','agreed').single()
        const a=bill.data
        check(!bill.error&&a?.id===agreementId&&a.deal_id===dealId&&a.seq===seq&&a.status==='agreed'&&
          a.issuer===companyId&&a.revision===invoiceRevision&&Array.isArray(a.lines)&&a.lines.length&&
          active(),reason)
        return {grant,active,lines:structuredClone(a.lines) as Line[]}
      }
      const first=await authorize()
      const {release}=first.grant.data
      const readPublication=async()=>capture(await publication.call(records,director,structuredClone(requested)))
      const issue=await readPublication()
      check(first.active()&&same(issue.data.release,release)&&
        issue.data.state==='issued'&&issue.data.orders.length===first.lines.length,reason)
      const args:Request=[director,dealId,Object.freeze({...period})]
      const [extract,history]=await Promise.all([readers.costs(...args),readers.originals(...args)])
      const ledger=capture(extract),source=capture(history)
      const {lines:entries,...binding}=ledger.data
      const {directorId,officeId,saleRevision,evidenceId,revision,ownerId}=release
      check(same(binding,{...requested,directorId,officeId,saleRevision,complete:true,
        kind:'cost-of-sales',currency:'JPY',tax:'excluded'})&&entries.length===first.lines.length,reason)
      const versions=matchOriginals(readers.issuer,source.data,ledger.data)
      const byQuote=new Map(issue.data.orders.map(line=>[line.quoteId,line]))
      const lines:OrderCostResult['lines'][number][]=[]
      for(const signed of first.lines){
        const adopted=byQuote.get(signed.quote_id)
        check(adopted&&byQuote.delete(signed.quote_id)&&id(adopted.quoteId)&&id(adopted.priceRevision)&&
          adopted.priceRevision===signed.price_revision,reason)
        const {orderId,quoteId,priceRevision}=adopted
        const latest=versions.get(orderId)
        check(latest&&versions.delete(orderId)&&latest.issueId===adopted.issueId&&latest.line.quoteId===quoteId&&
          latest.line.postedOn>=period.from&&latest.line.netJpy===adopted.costJpy,reason)
        lines.push(adopted.costJpy===null?{orderId,quoteId,priceRevision,state:'missing',costJpy:null}:
          {orderId,quoteId,priceRevision,state:'confirmed',costJpy:adopted.costJpy})
      }
      check(first.active(),reason)
      const [second,newCosts,newHistory]=await Promise.all([
        readPublication(),readers.costs(...args),readers.originals(...args),
      ])
      const nextLedger=capture(newCosts),nextSource=capture(newHistory)
      const last=await authorize()
      const invalidated=AbortSignal.any([first.grant.invalidated,issue.invalidated,ledger.invalidated,source.invalidated,
        second.invalidated,nextLedger.invalidated,nextSource.invalidated,last.grant.invalidated])
      check(!invalidated.aborted&&!byQuote.size&&!versions.size&&same(first.lines,last.lines)&&
        same(first.grant.data,last.grant.data)&&same(issue.data,second.data)&&same(director,actor)&&same(requested,target)&&
        same(nextLedger.data,ledger.data)&&same(nextSource.data,source.data)&&
        same(ledger.data,capture(extract).data)&&same(source.data,capture(history).data)&&
        first.active()&&last.active(),reason)
      return {directorId,ref,period,invoiceRevision,statementRevision,currency:'JPY',tax:'excluded',
        companyId,evidenceId,revision,ownerId,saleRevision,accessUntilMs:first.grant.data.proof.untilMs,lines,invalidated}
    }catch{return null}
  }
}
