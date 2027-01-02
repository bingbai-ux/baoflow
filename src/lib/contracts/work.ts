import type { EvidenceState } from '../leads/evidence'
import type { ApprovedOrder, CheckoutIntent, Dispatch, OfferRef, OrderRef, Payable, Stock, TransferEvidence } from './operations'
import type { CatalogOffer, ProductKey } from './catalog'

// Only the session adapter can establish a scope. These are projections, not new
// profile roles or DB grants. A partner assignment never confers a staff identity.
export type ClientScope = Readonly<{ role: 'client'; actorId: string; clientId: string }>
export type StaffScope = Readonly<{ role: 'admin' | 'sales'; actorId: string }>
export type PartnerScope = Readonly<{ role: 'partner'; actorId: string; partnerId: string; contractId: string }>
export type AssignmentScope = Readonly<{ role: 'factory' | 'logistics' | 'warehouse'; actorId: string; assignmentId: string }>
export type LeadRef = Readonly<{ clientId: string; leadId: string; contactId: string; version: number }>
export type GrowthDecision = EvidenceState['decision']
type Source = Readonly<{ eventId: string; sourceId: string; revision: number; occurredAt: string }>
export type BusinessEvent = Source & (
  | { kind: 'lead.review'; lead: LeadRef }
  | { kind: 'offer.approved'; offer: OfferRef; clientId: string; dealId: string }
  | { kind: 'order.agreed'; order: OrderRef }
  | { kind: 'stock.dispatched'; dispatch: Dispatch }
  | { kind: 'payment.review'; order: OrderRef; requestId: string }
)

// Same columns and vocabulary as #11 bao_jobs.work. The ID resolves to the
// immutable source, never an address, prompt, document URL or raw model result.
export type JobRequest = Readonly<{
  owner_id: string; request_id: string; source_id: string; revision: number
  kind: 'catalog' | 'draft' | 'mail' | 'reminder'
}>
export type Job = JobRequest & Readonly<{ status: 'queued' | 'running' | 'review' | 'done' | 'failed' }>
export type NextTask = Readonly<{
  ownerId: string; action: string; reason: string; dueOn: string | null; since: string
}>

// In-process ports only. Scope comes from the adapter, never from form fields.
// Missing authority, an unverified revision or a failed read must stop the caller.
export interface SupplyReader {
  offer(scope: ClientScope, key: ProductKey): Promise<CatalogOffer | null>
}
export interface OperationsPort {
  review(scope: ClientScope, intent: CheckoutIntent): Promise<
    { state: 'quote' | 'review'; dealId: string } | { state: 'blocked'; reason: string }>
  agreement(scope: ClientScope | StaffScope, ref: OrderRef): Promise<ApprovedOrder | null>
  stock(scope: ClientScope | StaffScope, itemId: string): Promise<Stock | null>
  payable(scope: StaffScope, payableId: string, revision: number): Promise<Payable | null>
  transfer(scope: StaffScope, requestId: string): Promise<TransferEvidence | null>
}
export interface LeadReader {
  growth(scope: StaffScope, ref: LeadRef): Promise<GrowthDecision>
}
export interface JobReader {
  lookup(request: JobRequest): Promise<Job | null>
}
