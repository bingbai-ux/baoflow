import type { CheckoutIntent, LineSelection } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { validQuantity } from '../process/offer-format'
import { isQuantityUnit } from '../process/package-spec'
import { reselect, reviewCart, sameBuyer, selectionKey, type CartEntry, type Payment, type Shop } from './checkout'

// Synthetic handoff only. None of these types confers rights to execute an order.
export type DraftContext = Readonly<{
  scope: ClientScope
  assignment: Readonly<{ actorId: string; clientId: string; dealId: string }>
  deal: Readonly<{ id: string; client_id: string; simple_status: string; archived_at: string | null }>
  choices: readonly Shop[]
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

// Called within the recipient's transaction. The receiver reads the current session,
// assignment, catalog, lender terms and time independently of the browser.
export async function checkDraft(ctx: DraftContext, intent: CheckoutIntent, confirmation: Confirmation) {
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
  const fingerprint = await reviewFingerprint(summary)
  if (fingerprint !== confirmation.fingerprint)
    return { state: 'quote', reason: '確認時の条件と異なります。再見積が必要です' } as const
  return {
    state: 'checked', requestId: intent.requestId, dealId: deal.id, clientId: scope.clientId, actorId: scope.actorId,
    target: intent.dealId, lines: summary.selections, selectionKey: selectionKey(summary.selections),
    fingerprint, payment: confirmation.payment,
  } as const
}

export type CheckedDraft = Extract<Awaited<ReturnType<typeof checkDraft>>, { state: 'checked' }>
export type ReceiptRef = Pick<CheckedDraft, 'requestId' | 'dealId' | 'clientId' | 'actorId' | 'target' | 'selectionKey' | 'fingerprint'>

// The adapter serializes by request and assigned deal. It must hold the reads and save
// together, enforce uniqueness and roll back on storage failure. No retry on unknown.
export interface DraftTransaction {
  current(): Promise<DraftContext | null>
  byRequest(requestId: string): Promise<ReceiptRef | null>
  bySelection(dealId: string, key: string): Promise<ReceiptRef | null>
  save(draft: CheckedDraft): Promise<void>
}
type Transact = <T>(operation: (transaction: DraftTransaction) => Promise<T>) => Promise<T>

function receipt(draft: ReceiptRef): DraftReceipt {
  return { state: 'review', requestId: draft.requestId, dealId: draft.dealId, fingerprint: draft.fingerprint }
}
export function draftReceiver(transact: Transact): DraftClient {
  return {
    accept: (intent, confirmation) => transact(async tx => {
      const context = await tx.current()
      if (!context) return denied
      const next = await checkDraft(context, intent, confirmation)
      if (next.state !== 'checked') return next
      const prior = await tx.byRequest(next.requestId)
      if (prior) {
        if (prior.requestId !== next.requestId || prior.clientId !== next.clientId || prior.actorId !== next.actorId ||
          prior.dealId !== next.dealId || prior.target !== next.target || prior.fingerprint !== next.fingerprint ||
          prior.selectionKey !== next.selectionKey) return denied
        return receipt(prior)
      }
      if (await tx.bySelection(next.dealId, next.selectionKey))
        return { state:'blocked', reason:'この内容は確認済みです。案件の控えを確認してください' }
      await tx.save(next)
      return receipt(next)
    }),
    status: requestId => transact(async tx => {
      const context = await tx.current()
      if (!context || !assigned(context) || !requestNumber(requestId)) return null
      const prior = await tx.byRequest(requestId)
      return prior && prior.requestId === requestId && prior.dealId === context.deal.id &&
        prior.actorId === context.scope.actorId && prior.clientId === context.scope.clientId ? receipt(prior) : null
    }),
  }
}
