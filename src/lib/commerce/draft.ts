import type { CheckoutIntent, LineSelection } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { validQuantity } from '../process/offer-format'
import { isQuantityUnit } from '../process/package-spec'
import { reselect, reviewCart, sameBuyer, selectionKey, stableStamp, type CartEntry, type Payment, type Shop } from './checkout'

// Synthetic handoff only. None of these types confers rights to execute an order.
type FactoryAssignment = Readonly<{scope:ClientScope;dealId:string}>
export type DraftContext = Readonly<{
  scope: ClientScope
  assignment: Readonly<{ actorId: string; clientId: string; dealId: string }>
  deal: Readonly<{ id: string; client_id: string; simple_status: string; archived_at: string | null }>
  choices: readonly Shop[]
  readFactoryOffer?: (factoryReviewId: string, assigned: FactoryAssignment) => Promise<Shop['offer'] | null>
}>
export type Confirmation = Readonly<{ payment: Payment; fingerprint: string }>
export type DraftReceipt = Readonly<{ state: 'review'; requestId: string; dealId: string; fingerprint: string }>
export type DraftBlock = Readonly<{ state: 'quote' | 'blocked'; reason: string }>
export interface DraftClient {
  accept(intent: CheckoutIntent, confirmation: Confirmation): Promise<DraftReceipt | DraftBlock>
  // Read only. A missing receipt never authorizes another attempt.
  status(requestId: string): Promise<DraftReceipt | null>
}

export function validPayment(value: unknown): value is Payment {
  return value === 'card' || value === 'transfer' || value === 'split'
}
export function isRecord(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value, k))
}
function ref(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0
}
export function requestNumber(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
}

// Browser storage and messages are both untrusted, including nested fields and enum values.
export function validSelection(line: unknown, clientId: string): line is LineSelection {
  if (!isRecord(line, ['sku','specRevision','packingRevision','priceRevision','unit','quantity','design','delivery']) ||
    ![line.sku,line.specRevision,line.packingRevision,line.priceRevision].every(ref) ||
    !isQuantityUnit(line.unit) || typeof line.quantity !== 'number' || !validQuantity(line.quantity)) return false
  const { design, delivery } = line
  if (!isRecord(design, ['sku','specRevision','clientId','id','revision','rights']) ||
    !ref(design.id) || !ref(design.revision) || design.clientId !== clientId ||
    design.sku !== line.sku || design.specRevision !== line.specRevision || design.rights !== 'cleared') return false
  return isRecord(delivery, ['kind','addressId']) && delivery.kind === 'bulk' && ref(delivery.addressId) ||
    isRecord(delivery, ['kind','addressId','planId','planRevision']) && delivery.kind === 'store' &&
    [delivery.addressId, delivery.planId, delivery.planRevision].every(ref)
}

export async function reviewFingerprint({ stamp }: { stamp: string }) {
  // Equality check for the displayed terms, never proof of authority.
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stamp))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}

export function assigned({ scope, assignment, deal }: DraftContext) {
  return scope.role === 'client' && ref(scope.actorId) && ref(scope.clientId) &&
    scope.actorId === assignment.actorId && scope.clientId === assignment.clientId &&
    scope.clientId === deal.client_id && ref(deal.id) && deal.id === assignment.dealId &&
    deal.archived_at === null && deal.simple_status === 'quoting'
}

const denied = { state: 'blocked', reason: '担当者と案件の情報を確認してください' } as const
const factoryQuote = { state:'quote', reason:'工場回答と現在の見積条件を照合できません。再見積が必要です' } as const
const storageQuote = { state:'quote', reason:'保管枠と契約料金を再確認してください' } as const
const catalogQuote = { state:'quote', reason:'現在の見積・納品・支払条件を再確認してください' } as const

// Called within the recipient's transaction. The receiver reads the current session,
// assignment, catalog, lender terms and time independently of the browser.
async function prepareDraft(ctx: DraftContext, intent: CheckoutIntent, confirmation: Confirmation) {
  const { scope, choices, deal } = ctx
  const root = choices[0]
  if (!assigned(ctx) || !root || !sameBuyer(scope, root.scope) ||
    !isRecord(intent, ['requestId','dealId','clientId','lines']) || !requestNumber(intent.requestId) ||
    intent.clientId !== scope.clientId || (intent.dealId !== null && intent.dealId !== deal.id) ||
    !Array.isArray(intent.lines) || !intent.lines.length ||
    !isRecord(confirmation, ['payment','fingerprint']) || !validPayment(confirmation.payment)) return denied
  const entries: CartEntry[] = []
  for (const selection of intent.lines) {
    if (!validSelection(selection, scope.clientId)) return denied
    const verified = reselect(root, selection, choices)
    if (verified.state === 'quote') return verified
    entries.push(verified)
  }
  const summary = reviewCart(root, entries, confirmation.payment, choices)
  if (summary.state === 'quote') return summary
  if (summary.reason) return { state: 'quote', reason: summary.reason } as const
  // Freeze only the matched offers before yielding. A book shared by two
  // selected designs must describe exactly the same goods and terms.
  const expected = new Map<string,string>()
  for (const {offer} of summary.sources) {
    const id = offer.price?.factoryReviewId
    if (id === undefined) continue
    const value = stableStamp([offer])
    if (expected.has(id) && expected.get(id) !== value) return factoryQuote
    expected.set(id,value)
  }
  const fingerprint = await reviewFingerprint(summary)
  if (fingerprint !== confirmation.fingerprint)
    return { state: 'quote', reason: '確認時の条件と異なります。再見積が必要です' } as const
  const draft = {
    state: 'checked', requestId: intent.requestId, dealId: deal.id, clientId: scope.clientId, actorId: scope.actorId,
    target: intent.dealId, lines: summary.selections, selectionKey: selectionKey(summary.selections),
    fingerprint, payment: confirmation.payment,
  } as const
  const changed = summary.lines.some(line=>line.fees.estimate) ? storageQuote : expected.size ? factoryQuote : catalogQuote
  return {state:'prepared',draft,summary,expected,changed} as const
}

type Prepared = Extract<Awaited<ReturnType<typeof prepareDraft>>, { state:'prepared' }>
type SaveCheck = {tx:DraftTransaction; checkedAt:number; latest?:DraftContext}

function sameAssignment(ctx:DraftContext, draft:Prepared['draft']) {
  return assigned(ctx) && ctx.deal.id === draft.dealId && ctx.scope.clientId === draft.clientId &&
    ctx.scope.actorId === draft.actorId
}

// The identifier always comes from the recipient's catalog. Neither the
// browser nor the stored draft can declare a supplier check successful.
async function verifySources(ctx: DraftContext, {draft,summary,expected,changed}: Prepared, save?: SaveCheck) {
  if (!sameAssignment(ctx,draft)) return denied
  try {
    for (const [id,value] of expected) {
      if (!ctx.readFactoryOffer) return factoryQuote
      const current = await ctx.readFactoryOffer(id,{scope:{...ctx.scope},dealId:draft.dealId})
      if (current?.price?.factoryReviewId !== id || stableStamp([current]) !== value) return factoryQuote
    }
  } catch {
    return factoryQuote
  }
  // Time and access may have changed while the independent read was pending.
  const latest = save ? await save.tx.current() : ctx
  const root = latest?.choices[0]
  if (!latest || !root || !sameAssignment(latest,draft) || !sameBuyer(latest.scope,root.scope)) return denied
  if (expected.size && !latest.readFactoryOffer) return factoryQuote
  const final = reviewCart(root,summary.lines,draft.payment,latest.choices)
  if (final.state !== 'summary' || final.reason || final.stamp !== summary.stamp) return changed
  if (!save) return draft
  save.latest = latest
  return validAtSave(save,summary) ? draft : changed
}

// A retained catalog can still carry yesterday's time. Keep the final check
// synchronous, including the interval while the last promise was resolving.
function validAtSave(save:SaveCheck,summary:Prepared['summary']) {
  const latest = save.latest
  if (!latest) return false
  const root = latest.choices[0]
  let nowMs
  try { nowMs = save.tx.factoryNow?.() } catch { return false }
  if (!root || nowMs === undefined || !Number.isSafeInteger(nowMs) || nowMs < save.checkedAt || nowMs < root.nowMs)
    return false
  save.checkedAt = nowMs
  const choices = latest.choices.map(shop => ({...shop,nowMs}))
  const current = reviewCart(choices[0],summary.lines,summary.payment,choices)
  return current.state === 'summary' && !current.reason && current.stamp === summary.stamp
}

export async function checkDraft(ctx: DraftContext, intent: CheckoutIntent, confirmation: Confirmation) {
  const result = await prepareDraft(ctx,intent,confirmation)
  return result.state === 'prepared' ? verifySources(ctx,result) : result
}

export type CheckedDraft = Extract<Awaited<ReturnType<typeof checkDraft>>, { state: 'checked' }>
export type ReceiptRef = Pick<CheckedDraft, 'requestId' | 'dealId' | 'clientId' | 'actorId' | 'target' | 'selectionKey' | 'fingerprint'>

// The adapter holds the assigned deal, catalog, and selected originals through
// commit. Return one consistent, side-effect-free snapshot of all authorized
// versions, never a series of independent per-row readers. Roll back on error.
export interface DraftTransaction {
  current(): Promise<DraftContext | null>
  factoryNow?: () => number // recipient clock, required for every acceptance, never for receipt lookup
  factoryVersions?: (factoryReviewIds:readonly string[], assigned:FactoryAssignment) => ReadonlyMap<string,string> | null
  byRequest(requestId: string): Promise<ReceiptRef | null>
  bySelection(dealId: string, key: string): Promise<ReceiptRef | null>
  save(draft: CheckedDraft): Promise<void>
}
type Transact = <T>(operation: (transaction: DraftTransaction) => Promise<T>) => Promise<T>

class DraftChanged extends Error {
  constructor(readonly block: DraftBlock) { super(block.reason) }
}

// A generation covers the private inputs too. Check the exact ID set and
// compare by ID, independently of the order used by the trusted reader.
function factoryVersions(tx:DraftTransaction,{draft,expected}:Prepared) {
  const ids = Object.freeze([...expected.keys()])
  if (!ids.length) return '[]'
  try {
    const snapshot = tx.factoryVersions?.(ids,{
      scope:{role:'client',actorId:draft.actorId,clientId:draft.clientId},dealId:draft.dealId,
    })
    if (!(snapshot instanceof Map) || snapshot.size !== ids.length) return null
    const versions:string[] = []
    for (const id of ids) {
      const value = snapshot.get(id)
      if (typeof value !== 'string' || !value.trim()) return null
      versions.push(value)
    }
    return JSON.stringify(versions)
  } catch { return null }
}

function receipt(draft: ReceiptRef): DraftReceipt {
  return { state: 'review', requestId: draft.requestId, dealId: draft.dealId, fingerprint: draft.fingerprint }
}
// A history receipt belongs to its issuing confirmation. Only the history
// reader can verify and remove that marker, even when the amounts match.
const ordinary = (row: ReceiptRef) => !('historyReview' in row)

export function draftReceiver(transact: Transact): DraftClient {
  return {
    accept: (intent, confirmation) => transact<DraftReceipt | DraftBlock>(async tx => {
      const context = await tx.current()
      if (!context) return denied
      const prepared = await prepareDraft(context, intent, confirmation)
      if (prepared.state !== 'prepared') return prepared
      const next = prepared.draft
      const prior = await tx.byRequest(next.requestId)
      if (prior) {
        if (!ordinary(prior) || prior.requestId !== next.requestId || prior.clientId !== next.clientId || prior.actorId !== next.actorId ||
          prior.dealId !== next.dealId || prior.target !== next.target || prior.fingerprint !== next.fingerprint ||
          prior.selectionKey !== next.selectionKey) return denied
      } else if (await tx.bySelection(next.dealId, next.selectionKey))
        return { state:'blocked', reason:'この内容は確認済みです。案件の控えを確認してください' }
      const originals = factoryVersions(tx,prepared)
      if (originals === null) return factoryQuote
      const save:SaveCheck = {tx,checkedAt:context.choices[0].nowMs}
      const checked = await verifySources(context,prepared,save)
      if (checked.state !== 'checked') return checked
      if (!prior) await tx.save(checked)
      // Even a single direct shipment can expire or change while saving.
      const current = await tx.current()
      const final = current ? await verifySources(current,prepared,save) : denied
      if (final.state !== 'checked') throw new DraftChanged(final)
      // No await or independent line reads between the final clock, the
      // entire source snapshot and checking the locked actor and deal.
      const valid = validAtSave(save,prepared.summary)
      const versions = factoryVersions(tx,prepared)
      if (!save.latest || !sameAssignment(save.latest,next)) throw new DraftChanged(denied)
      if (versions !== originals) throw new DraftChanged(factoryQuote)
      if (!valid) throw new DraftChanged(prepared.changed)
      return receipt(prior ?? checked)
    }).catch(error => {
      // Return a quote only once the transaction has rolled back. Preserve
      // storage failures and unknown outcomes for receipt recovery.
      if (error instanceof DraftChanged) return error.block
      throw error
    }),
    status: requestId => transact(async tx => {
      const context = await tx.current()
      if (!context || !assigned(context) || !requestNumber(requestId)) return null
      const prior = await tx.byRequest(requestId)
      return prior && ordinary(prior) && prior.requestId === requestId && prior.dealId === context.deal.id &&
        prior.actorId === context.scope.actorId && prior.clientId === context.scope.clientId ? receipt(prior) : null
    }),
  }
}
