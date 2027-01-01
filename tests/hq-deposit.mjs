// Shared by the assigned invoice and cash-close exercises. These distinct
// synthetic publications have no connection to a bank or a journal writer.
import {accountingReview,mockAccounting} from '../src/lib/finance/accounting.ts'

// A separately authored synthetic bank export. No report, event, merchant
// lookup, ledger or calculation of the customer's invoice amount is an input.
export function depositExample({ref,companyId,actorId,invoiceKey,asOf},checkout=false){
  const key={...ref,companyId,actorId,...invoiceKey}
  const transaction='trial-deposit-'+invoiceKey.invoiceId
  return {key,asOf,complete:true,evidenceId:'trial-bank-export',revision:7,invalidated:new AbortController().signal,
    credits:[{...ref,companyId,fundingId:'trial-funding',requestId:'trial-credit-'+invoiceKey.invoiceId,
      providerId:checkout?'trial-checkout-'+invoiceKey.invoiceId:transaction,statementId:transaction,version:1,day:asOf,currency:'JPY',
      state:'confirmed',changeJpy:checkout?5531:5573,sequence:1}]}
}

export function incomeExample({ref,actorId,companyId,asOf,invoiceKey},trial,report,checkout=false){
  const {officeId,closedThrough,fundingId}=trial
  const openedMs=Date.parse(report.paid_on+'T00:00:00+09:00')
  // The synthetic accounting import links the signed report to the bank
  // transaction it reviewed. It receives no provider or bank response.
  const statementId='trial-deposit-'+invoiceKey.invoiceId,externalId='trial-receipt-'+report.id
  const fact={...ref,requestId:'trial-credit-'+invoiceKey.invoiceId,method:checkout?'checkout':'bank',
    providerId:checkout?'trial-checkout-'+invoiceKey.invoiceId:statementId,
    version:1,capturedMs:openedMs+10,currency:'JPY',paidJpy:5573,refundJpy:0,disputedJpy:0,
    merchantFeeJpy:checkout?42:0,bankNetJpy:checkout?5531:5573}
  const match={statementId,reportId:report.id,reviewer:{role:'admin',actorId:'trial-reviewer'},fact}
  /** @type {import('../src/lib/finance/accounting.ts').Source} */
  const source={companyId,kind:'customer-receipt',sourceId:fact.requestId,originalId:report.id,
    dealId:ref.dealId,partyId:ref.clientId,postedOn:asOf,amount:{currency:'JPY',minor:5573},carryingJpy:5573,
    settledJpy:5573,feeJpy:fact.merchantFeeJpy,bankReference:statementId,state:'reconciled',revision:1,action:'propose',replaces:null}
  const mapping={companyId,officeId,closedThrough,bankCompanyId:companyId,partyId:ref.clientId,dealId:ref.dealId,
    department:'trial',project:'trial',partner:'trial-customer',account:'trial-bank',taxCategory:'trial'}
  const draft=accountingReview({role:'admin',actorId},source,mapping,mockAccounting(officeId,[]),[])
  if(draft.state!=='draft')throw Error('HQ synthetic receipt: accounting draft required')
  const credit={...ref,companyId,fundingId,requestId:fact.requestId,providerId:fact.providerId,statementId,
    version:1,day:asOf,currency:'JPY',state:'confirmed',changeJpy:fact.bankNetJpy,sequence:1,
    book:{source,mapping,entries:[{...draft.candidate,externalId}],prior:[]}}
  const key={...ref,companyId,actorId,...invoiceKey,kind:'customer-receipt',revision:1}
  const version=structuredClone({source,mapping,externalId,status:'approved',approvalId:'trial-credit-approval'})
  const header={key,officeId,asOf,complete:true,invalidated:new AbortController().signal}
  const closing={
    approvals:async()=>({...header,statements:[{statementId,bankVersion:1,versions:[version]}]}),
    periods:async()=>({...header,closedThrough,atApproval:[{externalId,closedThrough}]}),
    corrections:async()=>({...header,corrections:[]}),
  }
  const invoice={...ref,companyId,actorId,...invoiceKey}
  const ledger={key:invoice,asOf,complete:true,evidenceId:'trial-income-ledger',revision:11,
    invalidated:new AbortController().signal,bankEvidenceId:'trial-bank-export',bankRevision:7,collectionRevision:1,
    account:{officeId,fundingId,credits:[structuredClone(credit)]},
    history:[{revision:1,entries:[{requestId:fact.requestId,match:structuredClone(match)}]}]}
  return {credit,closing,ledger,match}
}
