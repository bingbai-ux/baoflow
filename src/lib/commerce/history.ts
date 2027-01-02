import type { FactoryPacking, Product } from '../contracts/catalog'
import { requireAgreement, type LineSelection, type OfferRef, type OrderRef } from '../contracts/operations'
import type { ClientScope, OperationsPort, SupplyReader } from '../contracts/work'
import type { customerWorkspace } from '../portal/customer-workspace'
import { reselect, reviewCart, sameBuyer, selectionKey, shopFor, stableStamp, type Shop, type Summary } from './checkout'
import { repeatSelection } from './cart-store'
import { assigned, draftReceiver, isRecord, requestNumber, reviewFingerprint, validSelection,
  type CheckedDraft, type DraftBlock, type DraftClient, type DraftReceipt, type DraftTransaction, type ReceiptRef } from './draft'
import { checkoutEntry } from './entry'
import { matchesDisplayedUnit } from './forecast'
import { validDeadline } from './period'
import { canReorder } from './reorder-eligibility'

// Neither the customer workspace nor ApprovedOrder contains a reusable line.
// The exercise supplies this private, version-bound join for a single bulk line.
// Never obtain it (or the session scope) from a browser or shipment history.
export type HistoryBasis = Readonly<{
  ref: OrderRef & OfferRef
  line: LineSelection
  product: Product
  factory: FactoryPacking
  rates: Shop['rates']
  currentFactoryId: string
}>
// Resolve the signed version independently of the reusable history projection.
// Neither an equal total nor the fact that the buyer owns both designs binds a line.
export type AgreedLine = Omit<HistoryBasis,'currentFactoryId'> & Readonly<{
  price: NonNullable<Shop['offer']['price']>
}>
type WorkspaceData = Awaited<ReturnType<typeof customerWorkspace>>
type Workspace = Pick<WorkspaceData, 'actorId' | 'companyId' | 'deals'> & Partial<Pick<WorkspaceData, 'dates'>>
// Stored only inside the existing private draft. Legacy rows or other callers
// may lack this field. Never infer the issuer from the amount or request ID.
type Issue = Readonly<{historyReview:string}>
// The assigned reader must include cancellations and provide the exact count.
// Only use the original proof at issuance, never reconstruct it from today's
// version and the draft. The draft alone does not identify its source order.
export type IssuedReceipt=Readonly<{
  actorId:string;clientId:string;sourceId:string;dealId:string
  status:'accepted'|'cancelled';requestId:string;proof:string
}>
export interface HistoryTransaction extends Omit<DraftTransaction,'byRequest'|'save'>, Pick<OperationsPort,'agreement'>, SupplyReader {
  // Authenticated sessions also bind the approved customer documents to
  // the receipt. Older isolated readers keep their existing proof format.
  readonly deliveryEdition?:string
  // Bound only by the authenticated, locked #9 transaction. In this mode
  // readIssued includes all issuance attempts for the source, even cancelled.
  readonly recordDelivery?:{
    owner:ClientScope; sourceId:string
    cancelIssued(expected:IssuedReceipt):Promise<boolean>
  }
  readonly isolatedDraftRecovery?:true
  // Opt in only when save and readIssued use the same locked transaction.
  readonly issueWithDraft?:true
  confirmDelivery?():Promise<void>
  readIssued?(scope:ClientScope,sourceId:string,dealId:string):Promise<{
    count:number;rows:readonly IssuedReceipt[]
  }|null>
  byRequest(requestId:string): Promise<(ReceiptRef & Partial<Issue>) | null>
  save(draft:CheckedDraft & Issue,issued?:IssuedReceipt): Promise<void>
  workspace(): Promise<Workspace | null>
  basis(scope: ClientScope, dealId: string): Promise<HistoryBasis | null>
  agreedLine(scope: ClientScope, ref: OrderRef & OfferRef): Promise<AgreedLine | null>
}
// As for draftReceiver, the adapter holds all assigned sources through commit
// and rolls back on error. There is no separate history receipt or write path.
export type HistoryTransact = <T>(run: (tx: HistoryTransaction) => Promise<T>) => Promise<T>

const denied = {state:'blocked',reason:'元の注文と担当者を確認してください'} as const
const changed = {state:'quote',reason:'商品・利用権・納品条件と価格を再確認してください'} as const
const same = (a:unknown,b:unknown) => stableStamp([a])===stableStamp([b])

// A portal display is built only from the same read as the decision. The
// private binding and raw offer never become fields of the review response.
type Portal = {
  owner:ClientScope
  inspect:(shop:Shop,line:LineSelection,origin:string,expired:boolean,agreementTag?:string)=>boolean
}

// A device-local duplicate hint only. Never expose agreement identifiers,
// nor rely on this comparison in place of the assigned, signed order.
function agreementTag(owner:ClientScope,ref:OrderRef & OfferRef,edition?:string){
  const {clientId,dealId,agreementId,seq,offerId,round}=ref
  return reviewFingerprint({stamp:stableStamp(['reorder-agreement-v2',owner.actorId,
    clientId,dealId,agreementId,seq,offerId,round,...(edition===undefined?[]:[edition])])})
}
async function visibleSource(tx:HistoryTransaction,scope:ClientScope,sourceId:string,mode:'review'|'reorder'|'receipt'){
  const visible=await tx.workspace()
  if(!visible || visible.actorId!==scope.actorId || visible.companyId!==scope.clientId) return false
  const found=visible.deals.filter(d=>d.id===sourceId)
  if(found.length!==1)return false
  if(mode==='review')return true
  // A change to inspection details can block a new purchase without hiding
  // the outcome of an earlier save for the same assigned, visible delivery.
  if(mode==='receipt')return found[0].simple_status==='delivered'
  return canReorder(found[0],visible.dates)
}

async function resolveHistory(tx:HistoryTransaction, sourceId:string, owner?:ClientScope, inspect?:Portal['inspect']) {
  const ctx=await tx.current()
  if(!ctx || !assigned(ctx) || !sourceId?.trim() || sourceId===ctx.deal.id) return denied
  const {scope,choices}=ctx
  if((owner && !sameBuyer(owner,scope)) || !await visibleSource(tx,scope,sourceId,owner?'reorder':'review')) return denied
  const basis=await tx.basis(scope,sourceId)
  if(!basis || basis.ref.clientId!==scope.clientId || basis.ref.dealId!==sourceId) return denied
  const {ref,line,product,factory}=basis
  const {clientId,dealId,agreementId,seq}=ref
  const prior=await tx.agreement(scope,{clientId,dealId,agreementId,seq})
  let order
  const record=tx.recordDelivery
  if(record && (!owner || !sameBuyer(record.owner,owner) || record.sourceId!==sourceId ||
    !tx.deliveryEdition || !tx.confirmDelivery || !tx.readIssued || !tx.issueWithDraft || tx.isolatedDraftRecovery))return denied
  try { order=requireAgreement(prior,ref,record?'record':'synthetic') } catch { return denied }
  if(record && inspect){
    // A fresh visit cannot reopen another target for an accepted or cancelled
    // issue. The actual save repeats this check inside the same locked write.
    const previous=await tx.readIssued!({...scope},sourceId,ctx.deal.id)
    if(previous?.count!==0 || !Array.isArray(previous.rows) || previous.rows.length)return denied
  }
  if(order.offerId!==ref.offerId || order.round!==ref.round) return denied
  const signed=await tx.agreedLine(scope,{clientId,dealId,agreementId,seq,offerId:order.offerId,round:order.round})
  if(!signed || !same(signed.ref,ref) || !same(signed.line,line) ||
    !validSelection(line,scope.clientId) || !line.design || line.delivery.kind!=='bulk') return denied
  if(!same([signed.product,signed.factory,signed.rates],[product,factory,basis.rates])) return changed
  const kind=record?'approved':'synthetic'
  if(!choices.length || !choices.every(c=>sameBuyer(scope,c.scope) && c.offer.product.basis?.kind===kind)) return denied
  const current=await tx.offer(scope,{sku:line.sku,specRevision:line.specRevision})
  const nowMs=tx.factoryNow?.()
  if(nowMs===undefined || !Number.isSafeInteger(nowMs) || nowMs<choices[0].nowMs ||
    !choices.every(c=>c.nowMs===choices[0].nowMs)) return changed
  const fresh=choices.map(c=>({...c,nowMs}))
  const active=checkoutEntry({mode:'approved',viewer:scope,shop:fresh[0],choices:fresh})
  if(!active) return changed
  const shop=shopFor(active.shop,line,active.choices)
  if(!shop || !same(shop.design,line.design) || !current?.price || !shop.offer.price ||
    !validDeadline(shop.offer.price.expiresAt) || !validDeadline(current.price.expiresAt) ||
    !validDeadline(signed.price?.expiresAt) || !same(current,shop.offer) || !same(current.product,product) ||
    !same(current.packing,factory.packing) || !factory.factoryId?.trim() ||
    basis.currentFactoryId!==factory.factoryId || !same(shop.rates,basis.rates) ||
    shop.deliveryPriceRevision!==line.priceRevision || shop.invoiceTaxPercent!==order.invoice.tax_rate ||
    current.price.priceRevision!==line.priceRevision || current.packing?.packingRevision!==line.packingRevision ||
    !same({...current.price,expiresAt:signed.price.expiresAt},signed.price)) return changed
  const tiers=signed.price.tiers.filter(t=>t.quantity===line.quantity)
  if(tiers.length!==1 || !matchesDisplayedUnit(line.quantity,tiers[0].unitJpy,tiers[0].netJpy) ||
    tiers[0].netJpy!==order.invoice.subtotal_jpy ||
    tiers[0].grossJpy!==order.invoice.total_jpy) return changed
  const selected=reselect(active.shop,line,active.choices)
  const edition=tx.deliveryEdition
  const origin=stableStamp([scope,ctx.deal.id,order,basis,signed.price,...(edition===undefined?[]:[edition])])
  // Only the deadline may differ. Do not reprice at a fictitious earlier time.
  if(selected.state==='quote'){
    if(Date.parse(current.price.expiresAt)>nowMs || selected.reason!=='有効な価格を再確認してください') return changed
    if(inspect && !inspect(shop,line,origin,true)) return changed
    return {state:'quote' as const,reason:selected.reason,
      reference:{designRevision:line.design.revision,quantity:line.quantity}}
  }
  if(current.price.expiresAt!==signed.price.expiresAt) return changed
  const summary=reviewCart(active.shop,[selected],'transfer',active.choices)
  if(summary.state!=='summary' || summary.reason || !summary.comparison ||
    summary.comparison.subtotal!==order.invoice.subtotal_jpy || summary.goodsTax!==order.invoice.tax_jpy ||
    summary.comparison.rate!==order.invoice.tax_rate || summary.total!==order.invoice.total_jpy) return changed
  if(inspect && !inspect(shop,line,origin,false,await agreementTag(scope,ref,edition))) return changed
  return {state:'ready' as const,ctx:{...ctx,choices:fresh},summary,original:ref,issueWithDraft:tx.issueWithDraft,
    binding:stableStamp([origin,summary.stamp])}
}

export class HistoryChanged extends Error {
  constructor(readonly result: DraftBlock) { super(result.reason) }
}

type Ready = Extract<Awaited<ReturnType<typeof resolveHistory>>,{state:'ready'}>
function priceQuantity(latest:Ready,quantity:number){
  const {choices}=latest.ctx
  const selection={...latest.summary.selections[0],quantity}
  const entry=reselect(choices[0],selection,choices)
  if(entry.state==='quote') return {state:entry.state,reason:entry.reason} as const
  return reviewCart(choices[0],[entry],'transfer',choices)
}

export type ReorderRecovery = Readonly<{requestId:string;fingerprint:string;selection:string;proof:string}>
const digest=(value:unknown):value is string=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)

// Keep the random issuer in the existing private draft. This comparison
// alone cannot authorize a read or be substituted for a new login.
function comparison(historyReview:string,binding:string,requestId:string,fingerprint:string){
  return reviewFingerprint({stamp:stableStamp(['reorder-recovery-v1',historyReview,binding,requestId,fingerprint])})
}

function storedReview(row:unknown,scope:ClientScope,dealId:string,requestId:string):row is CheckedDraft & Issue {
  return isRecord(row,['state','requestId','dealId','clientId','actorId','target','lines','payment',
    'selectionKey','fingerprint','historyReview']) && row.state==='checked' && row.payment==='transfer' &&
    row.requestId===requestId && digest(row.fingerprint) && row.target===null &&
    row.dealId===dealId && row.actorId===scope.actorId && row.clientId===scope.clientId &&
    requestNumber(row.historyReview) && row.historyReview!==row.requestId &&
    Array.isArray(row.lines) && row.lines.length===1 && validSelection(row.lines[0],scope.clientId) &&
    row.selectionKey===selectionKey(row.lines)
}

async function issuedProof(tx:HistoryTransaction,owner:ClientScope,sourceId:string,dealId:string){
  if(!tx.deliveryEdition || !tx.readIssued)return null
  return acceptedHistoryProof(await tx.readIssued({...owner},sourceId,dealId),owner,sourceId,dealId)
}

// An accepted receipt only confirms issuance. Its owner must include
// cancellations, and the order channel and completed sale remain separate.
export function acceptedHistoryProof(result:Awaited<ReturnType<NonNullable<HistoryTransaction['readIssued']>>>,
  owner:ClientScope,sourceId:string,dealId:string){
  if(result?.count!==1 || !Array.isArray(result.rows) || result.rows.length!==1)return null
  const row=result.rows[0]
  if(!isRecord(row,['actorId','clientId','sourceId','dealId','status','requestId','proof']) ||
    row.actorId!==owner.actorId || row.clientId!==owner.clientId || row.sourceId!==sourceId ||
    row.dealId!==dealId || row.status!=='accepted' || !requestNumber(row.requestId) || !digest(row.proof))return null
  return {requestId:row.requestId,proof:row.proof}
}

// Construct both halves from the checked server draft and signed source.
// No browser recovery record is an input. An adapter which ignores the second
// argument, loses either write or returns multiple issues must roll back.
async function saveIssued(tx:HistoryTransaction,owner:ClientScope,sourceId:string,dealId:string,
  binding:string,draft:CheckedDraft & Issue){
  const {requestId,historyReview,fingerprint}=draft
  if(!tx.deliveryEdition || !tx.readIssued || !storedReview(draft,owner,dealId,requestId))
    throw new HistoryChanged(denied)
  const before=await tx.readIssued({...owner},sourceId,dealId)
  if(before?.count!==0 || !Array.isArray(before.rows) || before.rows.length)throw new HistoryChanged(denied)
  const proof=await comparison(historyReview,binding,requestId,fingerprint)
  await tx.save(structuredClone(draft),{actorId:owner.actorId,clientId:owner.clientId,sourceId,
    dealId,status:'accepted',requestId,proof})
  const verify=async()=>{
    if(!same(draft,await tx.byRequest(requestId)) ||
      !same({requestId,proof},await issuedProof(tx,owner,sourceId,dealId)))throw new HistoryChanged(denied)
  }
  await verify()
  return verify
}

// Read only, from the newly authenticated transaction. A missing original,
// legacy receipt projection, withdrawn right or expired offer cannot recover.
export async function recoverHistory(transact:HistoryTransact,owner:ClientScope,sourceId:string,
  input:ReorderRecovery):Promise<DraftReceipt|null>{
  if(!owner || owner.role!=='client' || !isRecord(input,['requestId','fingerprint','selection','proof']) ||
    !requestNumber(input.requestId) || ![input.fingerprint,input.selection,input.proof].every(digest)) return null
  return receiptFromSource(transact,owner,sourceId,{...input})
}

// Separate server-only entry. Invalid device inputs can never enter this path.
export function recoverCaseHistory(transact:HistoryTransact,owner:ClientScope,sourceId:string){
  return receiptFromSource(transact,owner,sourceId,null)
}

function receiptFromSource(transact:HistoryTransact,owner:ClientScope,sourceId:string,
  pending:ReorderRecovery|null):Promise<DraftReceipt|null>{
  return transact(async tx=>{
    const matched=await matchingDraft(tx,owner,sourceId,pending)
    if(!matched)return null
    const {requestId,dealId,fingerprint}=matched.row
    return {state:'review',requestId,dealId,fingerprint}
  })
}

// Only the isolated synthetic exercise predating authenticated delivery can
// verify a device proof against its own draft alone. A missing reader on a
// customer session must never downgrade the session to this compatibility path.
function isolatedDraftOnly(tx:HistoryTransaction){
  return tx.isolatedDraftRecovery===true && tx.issueWithDraft===undefined && tx.deliveryEdition===undefined &&
    tx.confirmDelivery===undefined && tx.readIssued===undefined
}

// A device proof can narrow the match but can never override a cancellation.
async function matchingDraft(tx:HistoryTransaction,owner:ClientScope,sourceId:string,
  pending:ReorderRecovery|null,original?:{requestId:string;binding:string}){
  const viewed=await resolveHistory(tx,sourceId,owner)
  if(viewed.state!=='ready' || original && viewed.binding!==original.binding)return null
  const dealId=viewed.ctx.deal.id
  const checkIssuer=!pending || !isolatedDraftOnly(tx)
  const issued=checkIssuer?await issuedProof(tx,owner,sourceId,dealId):pending
  if(!issued)return null
  const {requestId,proof}=issued
  if(original && original.requestId!==requestId ||
     pending && (pending.requestId!==requestId || pending.proof!==proof))return null
  const row=structuredClone(await tx.byRequest(requestId))
  if(!storedReview(row,owner,dealId,requestId))return null
  const {fingerprint}=row
  if(pending && fingerprint!==pending.fingerprint)return null
  const summary=priceQuantity(viewed,row.lines[0].quantity)
  if(summary.state!=='summary' || summary.reason || summary.total===null || summary.comparison?.difference!==0 ||
    !same(row.lines,summary.selections) || summary.sources[0].offer.price?.factoryReviewId!==undefined ||
    await reviewFingerprint(summary)!==fingerprint ||
    await comparison(row.historyReview,viewed.binding,requestId,fingerprint)!==proof)return null
  // Recompute the version from the signed source. Old pending confirmations
  // also require a valid proof binding that exact agreement and issuer.
  if(pending){
    const tag=await agreementTag(owner,viewed.original,tx.deliveryEdition)
    if(await repeatSelection(sourceId,row.lines,tag)!==pending.selection &&
      await repeatSelection(sourceId,row.lines)!==pending.selection)return null
  }
  // A cancellation may arrive while the customer's documents and login are
  // being rechecked. Reread both records after that wait, in the same transaction.
  if(checkIssuer)await tx.confirmDelivery?.()
  if(!same(row,await tx.byRequest(requestId)))return null
  if(checkIssuer && !same(issued,await issuedProof(tx,owner,sourceId,dealId)))return null
  const latest=await resolveHistory(tx,sourceId,owner)
  if(latest.state!=='ready' || latest.binding!==viewed.binding ||
    latest.ctx.choices[0].nowMs<viewed.ctx.choices[0].nowMs)return null
  const until=latest.summary.sources[0].offer.price?.expiresAt
  const now=tx.factoryNow?.()
  if(!until || now===undefined || !Number.isSafeInteger(now) ||
    now<latest.ctx.choices[0].nowMs || now>=Date.parse(until))return null
  return {row,issued,binding:viewed.binding}
}

// Cancel an existing draft receipt only. No action on the delivered original,
// shipments, purchase orders, or the customer's local cart. A mismatched
// cancellation must roll back before the adapter can return a result.
export function cancelCaseHistory(transact:HistoryTransact,owner:ClientScope,sourceId:string,requestId:string){
  return transact(async tx=>{
    if(!tx.recordDelivery || !tx.readIssued || !tx.confirmDelivery || !requestNumber(requestId))return null
    const match=await matchingDraft(tx,owner,sourceId,null)
    if(!match || match.row.requestId!==requestId)return null
    const {row,issued}=match
    const expected:IssuedReceipt={actorId:owner.actorId,clientId:owner.clientId,sourceId,
      dealId:row.dealId,requestId,proof:issued.proof,status:'accepted'}
    if(await tx.recordDelivery.cancelIssued({...expected})!==true)throw new HistoryChanged(denied)
    await tx.confirmDelivery()
    const latest=await resolveHistory(tx,sourceId,owner)
    const current=await tx.readIssued({...owner},sourceId,row.dealId)
    if(latest.state!=='ready' || latest.binding!==match.binding || current?.count!==1 || !same(current.rows,[{...expected,status:'cancelled'}]) ||
      !same(row,await tx.byRequest(requestId)))throw new HistoryChanged(denied)
    return {state:'cancelled' as const,requestId}
  })
}

// Isolated server-side review. A ready selection is not a saved draft.
// The existing checkout reserves a new number before handing over its exact
// intent. Do not issue a second number or reuse an old order as a receipt.
export async function reviewHistory(transact:HistoryTransact, sourceId:string, portal?:Portal) {
  const viewed=await transact(tx=>resolveHistory(tx,sourceId,portal?.owner,portal?.inspect))
  if(viewed.state!=='ready') return viewed
  const {binding,issueWithDraft}=viewed
  if(issueWithDraft!==undefined && (issueWithDraft!==true || !portal))return denied
  const owner={...viewed.ctx.scope}
  const target=viewed.ctx.deal.id
  const {clientId,dealId,agreementId,offerId}=viewed.original
  const reread=async(tx:HistoryTransaction)=>{
    const latest=await resolveHistory(tx,sourceId,portal?.owner)
    if(latest.state!=='ready') return {state:latest.state,reason:latest.reason} as const
    if(!sameBuyer(owner,latest.ctx.scope) || latest.ctx.deal.id!==target || latest.issueWithDraft!==issueWithDraft) return denied
    if(latest.binding!==binding) return changed
    return latest
  }
  // A prior receipt for the same number and selection has no agreement
  // version. Only a new save that passed every post-save check can qualify.
  let preparedId:string|undefined
  const recipient=(mode:'accept'|'receipt',historyReview:string,lines:readonly LineSelection[])=>draftReceiver(run=>transact(async tx=>{
    if(mode==='accept') preparedId=undefined
    let stagedId:string|undefined
    let verifyIssued:(()=>Promise<void>)|undefined
    const result=await run({
      current:async()=>{
        if(mode==='receipt'){
          // Scope stays tied to the original confirmation, even if the current
          // assignment moved to a different case with identical merchandise.
          const ctx=await tx.current()
          if(!ctx || !sameBuyer(owner,ctx.scope) || ctx.deal.id!==target) return null
          if(portal && !await visibleSource(tx,ctx.scope,sourceId,'receipt')) return null
          return ctx
        }
        const latest=await reread(tx)
        if(latest.state!=='ready') throw new HistoryChanged(latest)
        return latest.ctx
      },
      factoryNow:tx.factoryNow?.bind(tx),factoryVersions:tx.factoryVersions?.bind(tx),
      byRequest:async id=>{
        const row=mode==='receipt' && !isolatedDraftOnly(tx)
          ?(await matchingDraft(tx,owner,sourceId,null,{requestId:id,binding}))?.row??null
          :await tx.byRequest(id)
        if(mode!=='receipt' || !row)return row
        if(row.historyReview!==historyReview || row.target!==null || row.selectionKey!==selectionKey(lines) ||
          ('lines' in row && !same(row.lines,lines)) || ('state' in row && row.state!=='checked') ||
          ('payment' in row && row.payment!=='transfer'))return null
        const {requestId,dealId,clientId,actorId,target,fingerprint}=row
        return {requestId,dealId,clientId,actorId,target,selectionKey:row.selectionKey,fingerprint}
      },
      bySelection:(id,key)=>tx.bySelection(id,key),
      save:async draft=>{
        const row={...draft,historyReview}
        if(issueWithDraft)verifyIssued=await saveIssued(tx,owner,sourceId,target,binding,row)
        else await tx.save(row)
        stagedId=draft.requestId
      },
    })
    // A change while waiting for the final login and document checks must
    // roll back both staged records before this attempt can yield a receipt.
    if(verifyIssued && tx.confirmDelivery){
      await tx.confirmDelivery()
      await verifyIssued()
    }
    // Callback completion only enables a lookup. After a rollback a later
    // draft with the same request number must carry a different issuer.
    if(stagedId && isRecord(result,['state','requestId','dealId','fingerprint']) &&
      result.state==='review' && result.requestId===stagedId) preparedId=stagedId
    return result
  }))
  // All quantities share one attempt. Only the view that made it may read a receipt.
  let generation=0
  let attempted=false
  async function present(summary:Summary,version:number){
    if(summary.reason || summary.total===null || summary.comparison?.difference!==0) return changed
    const fingerprint=await reviewFingerprint(summary)
    if(attempted || version!==generation) return denied
    const historyReview=crypto.randomUUID()
    const allowed=(id:string)=>requestNumber(id) && ![historyReview,clientId,dealId,agreementId,offerId,target].includes(id)
    let reserved:string|undefined
    async function prepareRecovery(requestId:string,expected:string){
      if(!portal || attempted || version!==generation || !allowed(requestId) || expected!==fingerprint ||
        reserved && reserved!==requestId)return null
      reserved=requestId
      const proof=await comparison(historyReview,binding,requestId,fingerprint)
      return attempted || version!==generation ? null : proof
    }
    let readable:string|undefined
    const client:DraftClient={
      async accept(intent,confirmation) {
        if(attempted || version!==generation || !isRecord(intent,['clientId','dealId','requestId','lines']) ||
          intent.clientId!==clientId || intent.dealId!==null || !allowed(intent.requestId) ||
          (reserved!==undefined && intent.requestId!==reserved) ||
          !Array.isArray(intent.lines) || intent.lines.length!==1 || !validSelection(intent.lines[0],clientId) ||
          !same(intent.lines[0],summary.selections[0]) ||
          !isRecord(confirmation,['payment','fingerprint']) ||
          confirmation.payment!=='transfer' || confirmation.fingerprint!==fingerprint) return denied
        attempted=true
        const {requestId}=intent
        try {
          const reply=await recipient('accept',historyReview,summary.selections).accept({clientId,dealId:null,requestId,lines:summary.selections},
            {payment:'transfer',fingerprint})
          if(reply.state==='review'){
            if(preparedId!==requestId) return denied
            readable=requestId
          }
          return reply
        } catch(error) {
          if(error instanceof HistoryChanged) return error.result
          if(preparedId===requestId) readable=requestId
          throw error
        }
      },
      async status(requestId){
        if(!readable || requestId!==readable) return null
        const receipt=await recipient('receipt',historyReview,summary.selections).status(requestId)
        return receipt?.fingerprint===fingerprint && receipt.dealId===target ? receipt : null
      },
    }
    return {state:'ready' as const,line:structuredClone(summary.selections[0]),totalJpy:summary.total,prepareRecovery,...client}
  }

  async function revise(quantity:number){
    if(attempted) return denied
    // Invalidate the previous choice before any await, even if the new quantity
    // needs a quote. A slower earlier response must not replace the latest one.
    const version=++generation
    try {
      // Price the new quantity while the same assigned originals are held.
      const result=await transact(async tx=>{
        const latest=await reread(tx)
        if(latest.state!=='ready') return latest
        return priceQuantity(latest,quantity)
      })
      if(version!==generation) return denied
      if(result.state!=='summary') return {state:result.state,reason:result.reason} as const
      return await present(result,version)
    } catch {
      return {state:'blocked',reason:'元の注文と現在の条件を読み直してください'} as const
    }
  }
  const first=await present(viewed.summary,generation)
  return first.state==='ready'?{...first,revise}:first
}
