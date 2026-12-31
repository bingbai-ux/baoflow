import type { ApprovedOrder } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { prepareCollection, mockSources, reconcileCollections, type Collection, type Payment } from './collections'
import { amount, check } from './check'

export function paidAttempt(r: Collection, adjustment: Partial<Payment> = {}): Payment {
  const {clientId,dealId,agreementId,seq}=r.order
  return {clientId,dealId,agreementId,seq,method:r.method,requestId:r.requestId,providerId:'TEST-'+r.requestId,
    version:1,capturedMs:r.openedMs+10,currency:'JPY',paidJpy:r.expectedJpy,refundJpy:0,disputedJpy:0,
    merchantFeeJpy:0,bankNetJpy:r.expectedJpy,...adjustment}
}
export const reported=(fact:Payment)=>({eventId:fact.providerId+'-'+fact.version,verified:true,fact})
export const confirmed=(fact:Payment)=>({
  statementId:fact.method==='checkout'?'payout-'+fact.providerId:fact.providerId,
  reportId:'report-'+fact.requestId,reviewer:{role:'admin',actorId:'exercise-reviewer'} as const,fact,
})

export type Phase = 'pending' | 'mismatch' | 'settled' | 'balance'

// Synthetic half-upfront example. The test fixture supplies the fee and exercise
// clock; neither is an offer, merchant tariff or production clock.
export function exerciseSettlement(order: ApprovedOrder, buyer: ClientScope, phase: Phase,
  openedMs: number, merchantFeeJpy: number) {
  const {requests,sources}=exerciseRecords(order,buyer,phase,openedMs,merchantFeeJpy)
  return reconcileCollections(order,requests,sources)
}

export function exerciseRecords(order: ApprovedOrder, buyer: ClientScope, phase: Phase,
  openedMs: number, merchantFeeJpy: number) {
  check(order?.source==='synthetic' && order.invoice.payment_conditions.mode==='half_prepaid' &&
    ['pending','mismatch','settled','balance'].includes(phase),'検証用の半額前受案件を指定してください')
  const request={method:'checkout',requestId:'DEMO-ADV',openedMs,expiresMs:openedMs+3600000} as const
  const first=prepareCollection(buyer,order,order,[],mockSources(),request)
  check(amount(merchantFeeJpy) && merchantFeeJpy<=first.expectedJpy,'手数料を確認してください')
  const net=first.expectedJpy-merchantFeeJpy
  // Initial notification, payout report, conflicting lookup, then correction.
  const version=phase==='pending'?1:phase==='mismatch'?2:4
  const charge=paidAttempt(first,{version,merchantFeeJpy,bankNetJpy:phase==='pending' ? null : net})
  const readback=phase==='mismatch' ? {...charge,version:3,bankNetJpy:net-1} : charge
  const stripe=mockSources([reported(charge)],[readback],phase==='pending'?[]:[confirmed(charge)])
  if(phase!=='balance')return {requests:[first],sources:stripe}
  const acceptedMs=charge.capturedMs+10 // Logical fixture clock, not a lead-time assumption.
  const second=prepareCollection(buyer,order,order,[first],stripe,{method:'bank',requestId:'DEMO-BAL',
    openedMs:acceptedMs,expiresMs:acceptedMs+3600000},
    {...order,receiptId:'DEMO-DELIVERY',accepted:true,allShipments:true,acceptedMs})
  return {requests:[first,second],sources:mockSources([reported(charge)],[charge],[confirmed(charge),confirmed(paidAttempt(second))])}
}
