// Only the isolated #9 invoice journey. Its two actual logins, offered
// quantity, revision and unpaid balance drive the read. No provider calls.
// Cart assignment, granted design, contract and lender terms are fixtures.
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {isDeepStrictEqual as same} from 'node:util'
import {todayInJapan} from '../src/lib/process/stages.ts'
import {bindOpenInstalmentBalance,readOpenInstalmentBase} from '../src/lib/finance/customer-receipts.ts'
import {customerWorkspace} from '../src/lib/portal/customer-workspace.ts'
import {readInvoiceInstalments,readIssuedInstalments,readPaymentInstalments} from '../src/lib/commerce/portal-instalments.ts'
import {selectLine} from '../src/lib/commerce/checkout.ts'
import {carton,paperCup,priceBook} from './fixtures/standard-cup.ts'
import {sampleShop} from './fixtures/commerce.ts'

function check(value,step){
  if(!value)throw Error('HQ instalments: '+step)
}
export async function verifyInstalments({staff,client,foreign,dealId,company,date,invoiceId,approvalId,
  agreementId,offerId,quoteId,specRevision,variantId,productId,withInvoiceClock}){
  const {url}=checkedTarget(process.env)
  check(url==='http://127.0.0.1:56081' && process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' &&
    [staff,client,foreign].every(db=>db.supabaseUrl.replace(/\/$/,'')===url),'local actors')
  const current=()=>readOpenInstalmentBase(staff,dealId,todayInJapan())
  const base=await current()
  check(base.state==='read','assigned original invoice')
  const {order:booked,assignedId,issuerId,revision,priceRevision}=base
  check(typeof assignedId==='string'&&assignedId.trim()&&base.openJpy===2787&&base.invoiceId===invoiceId&&base.approvalId===approvalId&&
    base.quoteId===quoteId&&base.variantId===variantId&&base.specRevision===specRevision&&
    booked.dealId===dealId&&booked.agreementId===agreementId&&booked.offerId===offerId&&
    booked.clientId===company&&!base.canPay,'same order and edition')
  const {data,error}=await client.auth.getUser()
  check(!error&&data.user?.id,'buyer')
  const actorId=data.user.id,scope={role:'client',actorId,clientId:company}
  const assignment={actorId,clientId:company,dealId}
  const order={clientId:company,dealId,agreementId,offerId,round:booked.round,seq:booked.seq,orderRevision:revision}
  const key={sku:'DEMO-CUP-350-20',specRevision}
  const nowMs=Date.now(),expiresAt=new Date(nowMs+86400000).toISOString()
  const approved=reference=>({kind:'approved',reference})
  const product={...paperCup,...key,catalogId:productId,basis:approved(agreementId),
    specification:{...paperCup.specification,fields:{...paperCup.specification.fields,packing:'20個箱入り'}}}
  const packing={...carton,...key,packingRevision:quoteId,unitsPerCarton:20,grossGrams:10000,
    outerMm:{width:300,height:300,length:300},basis:approved(quoteId)}
  const tier={...priceBook.tiers[0],specRevision,quoteId,priceRevision}
  const price={...priceBook,...key,clientId:company,priceRevision,packingRevision:quoteId,expiresAt,
    basis:approved(offerId),tiers:[tier]}
  const shop={...sampleShop,scope,nowMs,offer:{product,packing,price},deliveryPriceRevision:priceRevision,
    design:{...sampleShop.design,...key,clientId:company},financing:null}
  const line=selectLine(shop,100,null)
  check(line.state==='line','single approved item')
  const cart=[{selection:line.selection,stamp:line.stamp}]
  const financing={clientId:company,reference:'DEMO-3',expiresAt,selections:[line.selection],
    principal:2787,fee:60,instalments:[949,949,949],dueDates:[date(30),date(60),date(90)]}
  const terms={...order,actorId,contractId:'synthetic-schedule',reference:financing.reference,revision:1}
  // The assigned finance reader is real within this isolated case. The two
  // publisher references are fixed independently of the synthetic replies.
  const issuers={source:'synthetic',assignedId,lenderId:'demo-finance',contract:'demo-contract',buyerTerms:'demo-schedule'}
  const record={actorId,order,invoiceId,approvalId,issuerId,variantId,quoteId,selection:line.selection,issuers,
    openJpy:2787,balanceRevision:1,terms,conditionsVersion:'synthetic-1'}
  // Contract, invoice assignment and the schedule are independent views.
  // Only the existing finance login can report the outstanding balance.
  const match=input=>input.actorId===actorId&&input.clientId===company&&input.dealId===dealId&&input.invoiceId===invoiceId
  const binding={invoiceId,approvalId,issuerId,variantId,quoteId,balanceRevision:1,terms:structuredClone(terms),
    conditionsVersion:record.conditionsVersion}
  const lender={source:'synthetic',lenderId:'demo-finance',publisherId:'demo-contract',key:binding,status:'approved',
    validFrom:new Date(nowMs-60000).toISOString(),validUntil:expiresAt}
  const schedule={source:'synthetic',lenderId:'demo-finance',publisherId:'demo-schedule',key:structuredClone(binding),payer:'customer',
    offer:{source:'synthetic',terms:structuredClone(terms),status:'confirmed',selections:structuredClone(financing.selections),currency:'JPY',expiresAt,
      principalJpy:2787,customerFeeJpy:60,count:3,totalJpy:2847,
      payments:financing.dueDates.map(dueOn=>({dueOn,amountJpy:949}))}}
  let appointment=new AbortController(),agreement=new AbortController(),release=new AbortController()
  let lookups=0,requests=0
  const page=(row,invalidated)=>({complete:true,rows:[structuredClone(row)],invalidated})
  // Simulate the independent finance publication from the previously read
  // unpaid invoice. Never copy a balance revision from the lender or cart.
  let finance=new AbortController()
  const issued={record:structuredClone(base),owner:scope,balanceRevision:1,asOf:todayInJapan()}
  const financeSource={async current(owner,selected){
    check(same(owner,scope)&&selected===dealId,'assigned balance lookup')
    lookups++
    return {...issued,invalidated:finance.signal}
  }}
  // The clock is a separate, synthetic publication. It cannot come from
  // the financing schedule or decide when a payment is recorded.
  const invoiceKey={clientId:company,dealId,agreementId,seq:booked.seq,actorId:assignedId,
    companyId:issuerId,invoiceId,agreementRevision:revision,approvalId}
  let samples=0
  const calendar={async sample(selected){
    check(same(selected,invoiceKey),'same assigned invoice for the clock')
    samples++
    return {key:invoiceKey,databaseDay:issued.asOf,observedAt:new Date().toISOString(),
      invalidated:new AbortController().signal}
  }}
  const balance=bindOpenInstalmentBalance(client,staff,financeSource,calendar)
  const records={
    assignment:async(owner,id)=>owner.role==='client'&&owner.actorId===actorId&&owner.clientId===company&&id===dealId?
      page(record,appointment.signal):null,
    current:async()=>({scope,assignment,active:true,terms,agreementUntil:expiresAt,cart,choices:[{...shop,financing}]}),
    balance,
    contract:async lookup=>{
      requests++
      return match(lookup)?page(lender,agreement.signal):null
    },
    buyerTerms:async lookup=>{
      requests++
      return match(lookup)?page(schedule,release.signal):null
    },
    nowMs:()=>Date.now(),
  }
  const held={state:'held',canPay:false},changed={state:'changed',canPay:false}
  check(same(await readIssuedInstalments(foreign,dealId,records),held)&&!lookups&&!requests,'other company')
  // The document route must stop before a synthetic lender can supply
  // any amount. Use the same client-side identity and #9 packet as the page.
  const {data:context,error:documentError}=await client.rpc('client_finance_context',{p_packet_id:invoiceId,p_token:null})
  check(!documentError&&context?.packet_id===invoiceId&&context.current_price===true,'current buyer document')
  let assigned=0
  const ordinary={...records,async assignment(...args){
    assigned++
    return records.assignment(...args)
  }}
  check(same(await readInvoiceInstalments(foreign,invoiceId,context,ordinary),held)&&!assigned,
    'a document does not grant another buyer access')
  check(same(await readInvoiceInstalments(client,invoiceId,context,ordinary),held)&&assigned===1&&!lookups&&!requests,
    'synthetic contract cannot be displayed with the invoice')
  // Reuse the actual signed-in case pointer, including when a later
  // report makes that pointer stale. Never label these demo terms as issued.
  const workspace=await customerWorkspace(client)
  const matches=workspace.deals.filter(deal=>deal.id===dealId)
  const packet=matches[0]?.document
  check(workspace.actorId===actorId&&workspace.companyId===company&&matches.length===1&&
    packet?.deal===dealId&&packet.stage==='invoice'&&packet.id===invoiceId,'current case and invoice')
  const fromCase=login=>readPaymentInstalments(login,dealId,packet,ordinary)
  check(same(await fromCase(foreign),held)&&same(await readPaymentInstalments(client,dealId,packet,null),held)&&
    assigned===1,'foreign case and missing publications withheld before assignment')
  check(same(await fromCase(client),held)&&assigned===2&&!lookups&&!requests,
    'same invoice reached from the case, demo terms still withheld')
  console.log('PASS HQ document / current case and invoice only. No instalment amount without issued terms.')
  const inspect=(tag,source=records)=>readIssuedInstalments(client,dealId,source,tag)
  const noClock=bindOpenInstalmentBalance(client,staff,financeSource,null)
  check(same(await inspect(undefined,{...records,balance:noClock}),held)&&!requests&&!samples,
    'unknown finance date withheld before lender lookup')
  // On the issued test invoice, compare the server's own CURRENT_DATE with
  // Japan on the same observation. Never switch to a demo clock on failure.
  let combined
  await withInvoiceClock(staff,invoiceKey,async clock=>{
    const observed=await clock.sample(invoiceKey)
    check(observed&&same(observed.key,invoiceKey)&&!observed.invalidated.aborted,'assigned sales invoice day')
    const localDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(Date.parse(observed.observedAt))
    check(localDay===issued.asOf&&todayInJapan()===localDay,'current Japan observation')
    check(await clock.sample({...invoiceKey,actorId})===null,'customer is not the assigned employee')
    const readBalance=bindOpenInstalmentBalance(client,staff,financeSource,clock)
    const before=lookups
    // Keep the exercise assignment synthetic. The invoice owner supplies
    // only the dated balance. The separate contract publication is absent.
    let contracts=0
    const comparison=await inspect(undefined,{...records,
      async balance(owner,selected){
        combined=await readBalance(owner,selected)
        return combined
      },
      async contract(input){
        contracts++
        check(match(input),'lender query for the same unpaid invoice')
        return null
      },
    })
    const aligned=observed.databaseDay===localDay
    check(same(comparison,held)&&contracts===(aligned?1:0),
      'a mismatched day stops before a contract check, a missing contract withholds the amount')
    check(aligned?combined&&same(combined.record,base)&&!combined.invalidated.aborted&&lookups===before+2:
      combined===null&&lookups===before+1,'database day governs comparison')
    check(!requests&&!samples,'no demo clock or terms consulted on the database path')
    console.log('PASS HQ invoice clock / assigned login, agreement, quotation and active invoice. DB day '+
      observed.databaseDay+' Japan '+localDay+(aligned?' matched, balance reread, contract missing, amount held.':' differed, held before contract.'))
  })
  check(!combined||combined.invalidated.aborted,'balance unavailable when the sales observation ends')
  // Separate synthetic terms scenario, independent of the database decision.
  const view=await inspect()
  check(samples===4,'same invoice clock before and after each of the two independent balance reads')
  check(view.state==='read'&&view.source==='synthetic'&&view.orderUpfrontJpy===1394&&view.principalJpy===2787&&
    view.totalJpy===2847&&view.customerFeeJpy===60&&view.payments.length===3&&!view.canPay,'separate terms')

  agreement.abort()
  appointment.abort()
  appointment=new AbortController()
  agreement=new AbortController()
  binding.terms.revision=2
  terms.revision=2
  record.conditionsVersion=binding.conditionsVersion='synthetic-2'
  check((await inspect(view.tag)).state==='changed'&&(await inspect()).state==='held','payer still on old contract')
  release.abort()
  release=new AbortController()
  schedule.key=structuredClone(binding)
  check((await inspect(view.tag)).state==='changed'&&(await inspect()).state==='held',
    'reissuing the wrapper cannot update the original schedule')
  release.abort()
  release=new AbortController()
  schedule.offer.terms=structuredClone(terms)
  schedule.offer.payments[2].dueOn=financing.dueDates[2]=date(91)
  check((await inspect(view.tag)).state==='changed','same total new date')
  const currentView=await inspect()
  check(currentView.state==='read'&&currentView.tag!==view.tag&&currentView.conditionsVersion==='synthetic-2'&&
    currentView.payments[2].dueOn===date(91)&&currentView.totalJpy===view.totalJpy&&!currentView.canPay&&
    (await inspect(currentView.tag)).state==='read','fresh assigned edition')
  for(const kind of ['contract','buyerTerms']){
    const missing={...records,[kind]:async()=>null}
    check(same(await inspect(undefined,missing),held),'missing '+kind+' publisher')
  }
  check(same(await inspect(currentView.tag,{...records,nowMs:()=>Date.parse(expiresAt)}),changed),'expired terms')
  // A schedule from a different issuer is insufficient until independently
  // assigned. Even then the old tag cannot confirm the unchanged amounts.
  release.abort()
  release=new AbortController()
  schedule.publisherId='demo-schedule-replacement'
  check(same(await inspect(currentView.tag),changed)&&same(await inspect(),held),'unassigned schedule publisher')
  appointment.abort()
  appointment=new AbortController()
  issuers.buyerTerms='demo-schedule-replacement'
  check(same(await inspect(currentView.tag),changed),'previous issuer retired')
  const replaced=await inspect()
  check(replaced.state==='read'&&replaced.tag!==currentView.tag&&same({...replaced,tag:currentView.tag},currentView)&&
    same(await inspect(replaced.tag),replaced),'same schedule under newly assigned issuer')
  finance.abort()
  finance=new AbortController()
  issued.balanceRevision++
  const prior=requests
  check(same(await inspect(),held)&&requests===prior,'same amount, newer balance held before lender lookup')
  appointment.abort()
  appointment=new AbortController()
  agreement.abort()
  agreement=new AbortController()
  release.abort()
  release=new AbortController()
  record.balanceRevision=binding.balanceRevision=schedule.key.balanceRevision=2
  check(same(await inspect(replaced.tag),changed),'prior comparison no longer confirms')
  const latest=await inspect()
  check(latest.state==='read'&&latest.tag!==replaced.tag&&same({...latest,tag:replaced.tag},replaced),
    'the same amount can be reconsidered only with the new balance and both matching publications')
  return async stage=>{
    const before=requests,priorAssignments=assigned
    const latest=await client.rpc('client_finance_context',{p_packet_id:invoiceId,p_token:null})
    check(!latest.error&&latest.data?.packet_id===invoiceId&&
      (stage==='pending'?latest.data.reports?.some(report=>report.status==='pending'):
        stage==='partial'&&latest.data.confirmed_jpy===String(view.orderUpfrontJpy)&&latest.data.paid_in_full===false),
      'independent payment status '+stage)
    check(same(await fromCase(client),held)&&same(await readInvoiceInstalments(client,invoiceId,latest.data,ordinary),held)&&
      same(await readInvoiceInstalments(client,invoiceId,context,ordinary),held)&&
      assigned===priorAssignments,'payment change stops case and both current and previously opened invoices before assignment '+stage)
    check((await current()).state==='held'&&same(await inspect(),held)&&before===requests,stage)
    if(stage==='partial')console.log('PASS HQ instalments / separate contract, payer schedule and same-day invoice balance. Missing clock held. Same amount after balance correction. Same total, revised last due date and changed publisher. Missing issuer, foreign login, stale payer, expiry, pending and partial payment withheld.')
  }
}
