import type { FactoryPacking, Product } from '../contracts/catalog'
import { requireAgreement, type LineSelection, type OfferRef, type OrderRef } from '../contracts/operations'
import type { ClientScope, OperationsPort, SupplyReader } from '../contracts/work'
import type { customerWorkspace } from '../portal/customer-workspace'
import { reselect, reviewCart, sameBuyer, shopFor, stableStamp, type Shop } from './checkout'
import { assigned, draftReceiver, isRecord, requestNumber, reviewFingerprint, validSelection,
  type DraftBlock, type DraftClient, type DraftTransaction } from './draft'
import { checkoutEntry } from './entry'
import { validDeadline } from './period'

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
type Workspace = Pick<Awaited<ReturnType<typeof customerWorkspace>>, 'actorId' | 'companyId' | 'deals'>
export interface HistoryTransaction extends DraftTransaction, Pick<OperationsPort,'agreement'>, SupplyReader {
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

async function resolveHistory(tx:HistoryTransaction, sourceId:string) {
  const ctx=await tx.current()
  if(!ctx || !assigned(ctx) || !sourceId?.trim() || sourceId===ctx.deal.id) return denied
  const {scope,choices}=ctx
  const visible=await tx.workspace()
  if(!visible || visible.actorId!==scope.actorId || visible.companyId!==scope.clientId ||
    visible.deals.filter(d=>d.id===sourceId).length!==1) return denied
  const basis=await tx.basis(scope,sourceId)
  if(!basis || basis.ref.clientId!==scope.clientId || basis.ref.dealId!==sourceId) return denied
  const {ref,line,product,factory}=basis
  const {clientId,dealId,agreementId,seq}=ref
  const prior=await tx.agreement(scope,{clientId,dealId,agreementId,seq})
  let order
  try { order=requireAgreement(prior,ref,'synthetic') } catch { return denied }
  if(order.offerId!==ref.offerId || order.round!==ref.round) return denied
  const signed=await tx.agreedLine(scope,{clientId,dealId,agreementId,seq,offerId:order.offerId,round:order.round})
  if(!signed || !same(signed.ref,ref) || !same(signed.line,line) ||
    !validSelection(line,scope.clientId) || !line.design || line.delivery.kind!=='bulk') return denied
  if(!same([signed.product,signed.factory,signed.rates],[product,factory,basis.rates])) return changed
  if(!choices.length || !choices.every(c=>sameBuyer(scope,c.scope))) return denied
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
  if(tiers.length!==1 || tiers[0].netJpy!==order.invoice.subtotal_jpy ||
    tiers[0].grossJpy!==order.invoice.total_jpy) return changed
  const selected=reselect(active.shop,line,active.choices)
  // Only the deadline may differ. Do not reprice at a fictitious earlier time.
  if(selected.state==='quote'){
    if(Date.parse(current.price.expiresAt)>nowMs || selected.reason!=='有効な価格を再確認してください') return changed
    return {state:'quote' as const,reason:selected.reason,
      reference:{designRevision:line.design.revision,quantity:line.quantity}}
  }
  if(current.price.expiresAt!==signed.price.expiresAt) return changed
  const summary=reviewCart(active.shop,[selected],'transfer',active.choices)
  if(summary.state!=='summary' || summary.reason || !summary.comparison ||
    summary.comparison.subtotal!==order.invoice.subtotal_jpy || summary.goodsTax!==order.invoice.tax_jpy ||
    summary.comparison.rate!==order.invoice.tax_rate || summary.total!==order.invoice.total_jpy) return changed
  return {state:'ready' as const,ctx:{...ctx,choices:fresh},summary,original:ref,
    binding:stableStamp([scope,ctx.deal.id,order,basis,signed.price,summary.stamp])}
}

class HistoryChanged extends Error {
  constructor(readonly result: DraftBlock) { super(result.reason) }
}

// Isolated server-side review. A ready selection is not a saved draft.
// The existing checkout reserves a new number before handing over its exact
// intent. Do not issue a second number or reuse an old order as a receipt.
export async function reviewHistory(transact:HistoryTransact, sourceId:string) {
  const viewed=await transact(tx=>resolveHistory(tx,sourceId))
  if(viewed.state!=='ready') return viewed
  const {summary,binding}=viewed
  const fingerprint=await reviewFingerprint(summary)
  const recipient=(mode:'accept'|'receipt')=>draftReceiver(run=>transact(tx=>run({
    current:async()=>{
      if(mode==='receipt'){
        // Scope stays tied to the original confirmation, even if the current
        // assignment moved to a different case with identical merchandise.
        const ctx=await tx.current()
        return ctx && sameBuyer(viewed.ctx.scope,ctx.scope) && ctx.deal.id===viewed.ctx.deal.id ? ctx : null
      }
      const latest=await resolveHistory(tx,sourceId)
      if(latest.state!=='ready') throw new HistoryChanged({state:latest.state,reason:latest.reason})
      if(!sameBuyer(viewed.ctx.scope,latest.ctx.scope) || latest.ctx.deal.id!==viewed.ctx.deal.id)
        throw new HistoryChanged(denied)
      if(latest.binding!==binding) throw new HistoryChanged(changed)
      return latest.ctx
    },
    factoryNow:tx.factoryNow?.bind(tx),factoryVersions:tx.factoryVersions?.bind(tx),
    byRequest:id=>tx.byRequest(id),bySelection:(id,key)=>tx.bySelection(id,key),save:draft=>tx.save(draft),
  })))
  const {clientId,dealId,agreementId,offerId}=viewed.original
  let attempted=false
  let readable:string|undefined
  const client:DraftClient={
    async accept(intent,confirmation) {
      if(attempted || !isRecord(intent,['clientId','dealId','requestId','lines']) ||
        intent.clientId!==clientId || intent.dealId!==null || !requestNumber(intent.requestId) ||
        [clientId,dealId,agreementId,offerId,viewed.ctx.deal.id].includes(intent.requestId) ||
        !Array.isArray(intent.lines) || intent.lines.length!==1 || !validSelection(intent.lines[0],clientId) ||
        !same(intent.lines[0],summary.selections[0]) ||
        !isRecord(confirmation,['payment','fingerprint']) ||
        confirmation.payment!=='transfer' || confirmation.fingerprint!==fingerprint) return denied
      attempted=true
      const {requestId}=intent
      try {
        const reply=await recipient('accept').accept({clientId,dealId:null,requestId,lines:summary.selections},
          {payment:'transfer',fingerprint})
        if(reply.state==='review') readable=requestId
        return reply
      } catch(error) {
        if(error instanceof HistoryChanged) return error.result
        readable=requestId
        throw error
      }
    },
    // Read only the number from this confirmation. A lost response never
    // starts another draft or bypasses the recipient's current assignment.
    async status(requestId){
      if(!readable || requestId!==readable) return null
      const receipt=await recipient('receipt').status(requestId)
      return receipt?.fingerprint===fingerprint && receipt.dealId===viewed.ctx.deal.id ? receipt : null
    },
  }
  return {state:'ready' as const,line:structuredClone(summary.selections[0]),totalJpy:summary.total,...client}
}
