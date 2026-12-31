import type { CatalogOffer } from '../contracts/catalog'
import type { Reservation } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { amount, id, isoDay, stableSnapshot } from './check'
import { stockReview } from './stock'
import { orderedMovements, packageFor, sameHolding, type Balance, type WarehouseMonth } from './warehouse'

export type LotKey = Balance['holding'] & Readonly<{lotId:string}>
type Trace = LotKey & Readonly<{evidenceId:string}>
type MovementTrace = Trace & Readonly<{transactionId:string;quantity:number}> & (
  | {kind:'receipt'}
  | {kind:'dispatch';requestId:string}
  | {kind:'return';dispatchId:string;restocked:boolean}
)

type Edition = Readonly<{approvalId:string;revision:number}>
type LotFacts = Edition & Readonly<{
  replaces:Edition|null
  stockUpdatedAt:string
  counts:readonly (Trace & {counted:number;reserved:number})[]
  reservations:readonly (Trace & Reservation)[]
  movements:readonly MovementTrace[]
}>

// The trusted reader supplies the current decision independently of the submitted
// report. #9 alone has no lot assignments or link from a return to its dispatch.
export type LotSource = Readonly<{
  scope:ClientScope
  balance:Balance
  movements:WarehouseMonth['movements']
  report:(LotFacts & Readonly<{source:'synthetic';verified:boolean;fromFirstReceipt:boolean}>) | null
  confirmed:(LotFacts & Readonly<{
    source:'synthetic-decision';status:'approved'|'pending'|'revoked'
  }>) | null
}>

function held(reason:'read'|'scope'|'unmatched'|'conflict'|'shortage'|'return'|'count'){
  return {status:'held',reason,available:null,consumed:null} as const
}

function checkDecision(report:LotFacts,confirmed:LotSource['confirmed']){
  if(!confirmed || confirmed.source!=='synthetic-decision' || confirmed.status!=='approved' ||
    !id(confirmed.approvalId) || !amount(confirmed.revision,1))return held('unmatched')
  const {approvalId,revision,replaces}=confirmed
  if(report.approvalId!==approvalId || report.revision!==revision || report.stockUpdatedAt!==confirmed.stockUpdatedAt ||
    stableSnapshot(report.replaces)!==stableSnapshot(replaces) ||
    (revision===1 ? replaces!==null : !replaces || !id(replaces.approvalId) ||
      replaces.approvalId===approvalId || replaces.revision!==revision-1))return held('conflict')
  // Evidence order may differ. Every receipt, dispatch, return and hold must
  // still match its own decision, even when both lots retain identical totals.
  for(const part of ['counts','reservations','movements'] as const){
    const rows=confirmed[part]
    if(!Array.isArray(rows) || rows.length!==report[part].length)return held('unmatched')
    const byEvidence=new Map(rows.map(row=>[row.evidenceId,stableSnapshot(row)]))
    if(byEvidence.size!==rows.length ||
      report[part].some(row=>byEvidence.get(row.evidenceId)!==stableSnapshot(row)))return held('conflict')
  }
}

// One authorized read per review, including the other lots of the SAME item.
// Only the requested lot's totals leave the reconciliation.
export function reviewStockLot(buyer:ClientScope,offer:CatalogOffer,target:LotKey,
  readCurrent:(scope:ClientScope,key:LotKey)=>LotSource|null){
  if(buyer?.role!=='client' || !id(buyer.actorId) || !id(buyer.clientId) ||
    target?.clientId!==buyer.clientId || !id(target.lotId))return held('scope')
  let current:LotSource|null
  try {current=readCurrent({...buyer},{...target})} catch {return held('read')}
  if(!current)return held('read')
  try {
    const {scope,balance,movements,report}=current
    if(scope?.role!=='client' || scope.actorId!==buyer.actorId || scope.clientId!==buyer.clientId ||
      !sameHolding(target,balance.holding) || balance.stock.id!==target.itemId ||
      balance.stock.unit!==target.unit || balance.stock.client_id!==buyer.clientId)return held('scope')
    packageFor(target,offer,balance.master)
    if(!report || report.source!=='synthetic' || report.verified!==true || report.fromFirstReceipt!==true ||
      ![movements,balance.dispatches,balance.reservations,report.movements,report.counts,report.reservations].every(Array.isArray) ||
      !amount(balance.counted))return held('unmatched')
    const through=report.stockUpdatedAt
    if(through!==balance.stock.updated_at || typeof through!=='string' || !isoDay(through.slice(0,10)) ||
      !/T(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?Z$/.test(through) || !Number.isFinite(Date.parse(through)))return held('conflict')
    const evidence=new Set<string>()
    for(const trace of [...report.counts,...report.reservations,...report.movements]){
      if(!id(trace?.lotId) || !id(trace.evidenceId))return held('unmatched')
      if(!sameHolding(target,trace) || evidence.has(trace.evidenceId))return held('conflict')
      evidence.add(trace.evidenceId)
    }
    const lots=new Map(report.counts.map(row=>[row.lotId,{
      counted:row.counted,onHand:0,reserved:0,received:0,dispatched:0,returned:0
    }]))
    if(lots.size!==report.counts.length)return held('conflict')
    const selected=lots.get(target.lotId)
    if(!selected)return held('unmatched')

    // #9 groups lines per request and item. A split delivery uses separate requests.
    const reservations=new Map(report.reservations.map(row=>[row.requestId,row]))
    const transactions=new Map(report.movements.map(row=>[row.transactionId,row]))
    const dispatches=new Map(balance.dispatches.map(row=>[row.id,row]))
    if(reservations.size!==report.reservations.length || transactions.size!==report.movements.length ||
      dispatches.size!==balance.dispatches.length)return held('conflict')
    const shipped=new Map<string,string>()
    for(const row of balance.reservations){
      const proof=reservations.get(row.requestId)
      if(!proof || proof.state!==row.state || proof.quantity!==row.quantity)return held('conflict')
      const lot=lots.get(proof.lotId)
      if(!lot)return held('unmatched')
      if(row.state==='held')lot.reserved+=row.quantity
      if(row.state==='shipped')shipped.set(row.requestId,proof.lotId)
      reservations.delete(row.requestId)
    }
    if(reservations.size)return held('conflict')
    const returnable=new Map<string,{lotId:string;remaining:number}>()
    for(const row of orderedMovements(target,movements,through)){
      const proof=transactions.get(row.id)
      if(!proof)return held('unmatched')
      const lot=lots.get(proof.lotId)
      if(!lot)return held('unmatched')
      const quantity=Math.abs(row.quantity_delta)
      if(proof.quantity!==quantity || row.occurred_on>through.slice(0,10))return held('conflict')
      if((proof.kind!=='dispatch' && 'requestId' in proof) ||
        (proof.kind!=='return' && ('dispatchId' in proof || 'restocked' in proof)))return held('conflict')
      if(row.tx_type==='outbound'){
        const dispatch=dispatches.get(row.id)
        if(proof.kind!=='dispatch' || !dispatch || dispatch.requestId!==proof.requestId ||
          shipped.get(proof.requestId)!==proof.lotId || dispatch.quantity_delta!==row.quantity_delta ||
          dispatch.occurred_on!==row.occurred_on)return held('conflict')
        shipped.delete(proof.requestId)
        dispatches.delete(row.id)
        lot.dispatched+=quantity
        returnable.set(row.id,{lotId:proof.lotId,remaining:quantity})
      }else if(proof.kind==='return'){
        const original=returnable.get(proof.dispatchId)
        if(proof.restocked!==true || !original || original.lotId!==proof.lotId ||
          quantity>original.remaining)return held('return')
        original.remaining-=quantity
        lot.returned+=quantity
      }else if(proof.kind==='receipt'){
        lot.received+=quantity
      }else return held('conflict')
      transactions.delete(row.id)
      lot.onHand+=row.quantity_delta
      if(!amount(lot.onHand))return held('shortage')
    }
    if(transactions.size || dispatches.size || shipped.size)return held('conflict')
    let counted=0
    // Compare the reported warehouse hold count as well as the item total.
    // Moving a live reservation between lots can leave the latter unchanged.
    for(const row of report.counts){
      const lot=lots.get(row.lotId)
      if(!lot || !amount(row.reserved))return held('unmatched')
      if(!Object.values(lot).every(value=>amount(value)) || lot.counted!==lot.onHand)return held('count')
      if(lot.reserved>lot.onHand)return held('shortage')
      if(lot.reserved!==row.reserved)return held('conflict')
      counted+=lot.counted
    }
    const total=stockReview(buyer,balance.stock,balance.reservations,balance.dispatches,balance.counted)
    if(counted!==balance.counted || total.available===null)return held('count')
    const issue=checkDecision(report,current.confirmed)
    if(issue)return issue
    return {status:'reviewed',lotId:target.lotId,unit:target.unit,...selected,
      available:selected.onHand-selected.reserved,consumed:null} as const
  } catch {
    // Invalid ledger rows or an unresolved item-level conflict cannot yield usable stock.
    return held('conflict')
  }
}
