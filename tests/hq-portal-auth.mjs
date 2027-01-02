// #15 opt-in only. The account, agreement, shipment and second login use
// #9's disposable stack. The permission to reuse a design, delivery address,
// carton edition, assigned target and private receipt remain test fixtures.
// No customer can request a staff projection or supply the owner or selection.
import {PGlite} from '@electric-sql/pglite'
import {createHash,randomUUID} from 'node:crypto'
import {verifyCustomerIssuer} from './hq-checkout-session.mjs'
import {exerciseIssuer} from './hq-portal-issuer.mjs'
import {purchaseFields,purchaseReference} from './hq-pricing.mjs'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {todayInJapan} from '../src/lib/process/stages.ts'
import {customerWorkspace} from '../src/lib/portal/customer-workspace.ts'
import {canReorder} from '../src/lib/commerce/reorder-eligibility.ts'
import {reviewFingerprint} from '../src/lib/commerce/draft.ts'
import {confirmCheckout,reviewCart,selectLine,stableStamp} from '../src/lib/commerce/checkout.ts'
import {bindIssuedCustomerReorder,readCustomerReorderReceipt} from '../src/lib/commerce/customer-reorder.ts'
import {confirmedReorderLine} from '../src/lib/commerce/confirmed-line.ts'
import {readCustomerReceipts,readCaseFunding} from '../src/lib/finance/customer-receipts.ts'
import {readFactoryReceipts} from '../src/lib/finance/factory-receipts.ts'
import {bindPortalReorder} from '../src/lib/commerce/portal-reorder.ts'
import {beginDelivery,readDeliveredSource} from '../src/lib/commerce/delivered-source.ts'
import {readCustomerProof,openCustomerProofSelection} from '../src/lib/product/customer-proof.ts'
import {readPurchaseQuality} from '../src/lib/product/quality.ts'
import {createCaseInbox} from '../src/lib/growth/case-inbox.ts'
import {readSalesIntake} from '../src/lib/growth/intake.ts'
import {readDeliveryBalance} from '../src/lib/finance/delivery-balance.ts'
import {readCupSubmission} from '../src/lib/product/submission.ts'
import {proofState} from '../src/lib/process/artwork.ts'
import {caseTransaction,prepareCase,caseId} from './fixtures/commerce-db.ts'
import {paperCup,carton,priceBook} from './fixtures/standard-cup.ts'
import {sampleShop} from './fixtures/commerce.ts'
import {launchPortal} from './hq-portal-reorder.mjs'

function verify(ok,step){
  if(!ok)throw Error('HQ authenticated reorder: '+step)
}
const same=(a,b)=>stableStamp([a])===stableStamp([b])
async function load(query,label){
  const {data,error}=await query
  verify(!error && data,label)
  return data
}

// Read only approved, unarchived facts. Never upgrade the standard #9
// mismatch. The two isolated inputs request 100 and 20 units per carton.
async function originals({staff,company,dealId,agreementId,offerId,orderId,quoteId,proofId,original}){
  const one=(table,columns,status)=>load(staff.from(table).select(columns).eq('deal_id',dealId)
    .eq('status',status).single(),table)
  const [d,a,o,q,f,proofs]=await Promise.all([
    load(staff.from('deals').select(purchaseFields.d).eq('id',dealId).single(),'case'),
    one('order_agreements',purchaseFields.a,'agreed'),
    one('price_offers',purchaseFields.o,'approved'),
    one('deal_quotes',purchaseFields.q,'approved'),
    one('factory_purchase_orders',purchaseFields.f,'ordered'),
    load(staff.rpc('phase1_proofs',{p_deal_id:dealId,p_order_id:orderId}),'proofs'),
  ])
  verify(d.client_id===company && a.id===agreementId && o.id===offerId && f.id===orderId &&
    q.id===quoteId,'expected case and approved IDs')
  const v=await load(staff.from('deal_product_variants').select(purchaseFields.v)
    .eq('id',q.variant_id).single(),'confirmed product')
  const [proof]=proofs
  verify(proofs.length===1 && proof.role==='staff' && proof.dealId===dealId && proof.orderId===f.id &&
    proof.variantId===v.id && proof.revision===q.spec_revision && proofState(proof).complete &&
    proofState(proof).latest.id===proofId,'final approved proof')
  const reply=q.factory_response.line
  verify(reply.pcs_per_carton===20 && f.snapshot.pcs_per_carton===20 &&
    v.specification.fields.packing===(original?'100個箱入り':'20個箱入り') && v.specification.drawing.version==='D1' &&
    reply.carton_w_cm===30 && reply.carton_h_cm===30 && reply.carton_d_cm===30 && reply.gross_weight_kg===10,
    'specified and supplied carton records')
  return {d,a,o,q,f,v,proof}
}

// Keep the accepted line independent of the line reselected by the store.
// No time, price, artwork approval or scope comes from the browser.
function projection({d,a,o,q,f,v,proof},buyer,authority){
  const nowMs=Date.now(),clientId=d.client_id
  if(authority){
    verify(same(authority,{dealId:d.id,company:clientId,variant:v.id,revision:v.spec_revision,
      proofId:proofState(proof).latest.id,quoteId:q.id,pack:f.id,product:v.product_id,terms:o.id}) &&
      proofState(proof).complete && o.status==='approved' && q.status==='approved' &&
      v.specification.fields.packing===f.snapshot.pcs_per_carton+'個箱入り','assigned fixture evidence')
  }
  const ref=purchaseReference({d,a,o})
  const {order,tier,offeredUntil,agreementUntil}=confirmedReorderLine(buyer,ref,authority?'record':'synthetic',
    {deal:d,agreement:a,offer:o,quote:q,variant:v,purchase:f})
  const {total_jpy,tax_rate}=order.invoice
  verify(tier.quantity===100 && total_jpy===2787 && Date.parse(offeredUntil)>nowMs &&
    Date.parse(agreementUntil)>nowMs,'signed total and dates')
  const key={sku:'DEMO-CUP-350-20',specRevision:v.spec_revision}
  const product={...paperCup,...key,catalogId:v.product_id,specification:v.specification,
    basis:authority?{kind:'approved',reference:a.id}:{kind:'synthetic',reference:'HQ / 20 per carton'}}
  const packing={...carton,...key,packingRevision:f.id,unitsPerCarton:f.snapshot.pcs_per_carton,
    outerMm:{length:300,width:300,height:300},grossGrams:10000,
    basis:authority?{kind:'approved',reference:f.id}:{kind:'synthetic',reference:'HQ / carton 20'}}
  const factory={factoryId:f.factory_id,packing}
  const price={...priceBook,...key,clientId,packingRevision:packing.packingRevision,priceRevision:q.price_revision,
    tiers:[tier],expiresAt:offeredUntil,basis:authority?{kind:'approved',reference:o.id}:{kind:'synthetic',reference:'HQ / approved offer'}}
  const design={...sampleShop.design,...key,clientId,id:proofState(proof).latest.id,revision:v.specification.drawing.version}
  const shop={...sampleShop,scope:buyer,offer:{product,packing,price},design,nowMs,financing:null,plans:[],
    deliveryPriceRevision:q.price_revision,invoiceTaxPercent:tax_rate}
  const entry=selectLine(shop,100,null)
  verify(entry.state==='line','select approved quantity')
  const {rates}=shop
  const basis={ref,line:entry.selection,factory,currentFactoryId:factory.factoryId,product,rates}
  const signed={ref,factory,product,rates,price,line:{...key,unit:tier.unit,quantity:tier.quantity,
    priceRevision:tier.priceRevision,packingRevision:f.id,design,delivery:{kind:'bulk',addressId:sampleShop.addressId}}}
  verify(same(signed.line,basis.line),'independent signed selection')
  return {basis,order,signed,shop}
}

// Read the same signed case as the responsible salesperson. A supplier
// acknowledgement in USD cannot certify a debit from our JPY account.
async function checkPayments({staff,foreign,asOf,factoryDate,orderId},ref){
  const customer=await readCustomerReceipts(staff,ref,asOf)
  verify(customer.state==='read','customer payment source')
  const credited=customer.reports.flatMap(r=>r.receipts).map(r=>r.amountJpy).sort((a,b)=>a-b)
  verify(customer.currency==='JPY' && customer.invoiceJpy===2787 && customer.receivedJpy===2787 &&
    customer.recordedRefundJpy===0 && customer.netReceivedJpy===2787 && customer.invoiceDifferenceJpy===0 &&
    customer.reports.length===2 && customer.reports.every(r=>r.status==='confirmed' && r.receipts.length===1 &&
      r.receipts[0].amountJpy===r.reportedJpy) && same(credited,[1393,1394]),'customer split receipts')
  const supplier=await readFactoryReceipts(staff,ref,asOf)
  verify(supplier.state==='read','supplier payment source')
  const [one]=supplier.orders
  verify(supplier.orders.length===1 && one.orderId===orderId && one.currency==='USD' &&
    one.reportedUsd==='10.0000' && one.receivedUsd==='10.0000' &&
    same(one.reports,[{sentOn:factoryDate,amountUsd:'10.0000',receipts:[{receivedOn:factoryDate,amountUsd:'10.0000'}]}]),
    'supplier receipt on the assigned order')
  for(const read of [readCustomerReceipts,readFactoryReceipts]){
    for(const response of [await read(foreign,ref,asOf),await read(staff,{...ref,seq:ref.seq+1},asOf)]){
      verify(response.state==='held' && !('orders' in response) && !('reports' in response),'cross-owner or stale balance')
    }
  }
  const {receipts:combined,funding}=await readCaseFunding(staff,ref.dealId,asOf,null)
  verify(same(funding,{state:'unverified',position:null}),'no indexed company debit or cash ledger')
  verify(same(combined,{
    state:'read',customer:{currency:'JPY',invoiceJpy:2787,receivedJpy:2787,refundedJpy:0,netJpy:2787,
      differenceJpy:0,pendingReports:0},
    supplier:{currency:'USD',orders:1,unreportedOrders:0,agreedUsd:'10.0000',reportedUsd:'10.0000',
      unreportedUsd:'0.0000',receivedUsd:'10.0000',unconfirmedUsd:'0.0000',unconfirmedReports:0},
    bankDebitJpy:null,peakAdvanceJpy:null,canPay:false,
  }),'same case in two currencies')
  const selected={id:ref.dealId,order:orderId}
  const byOrder=await readCaseFunding(staff,selected,asOf,null)
  verify(same(byOrder,{receipts:combined,funding}),'selected order matches the one-order agreement')
  for(const wrong of [await readCaseFunding(staff,{...selected,order:crypto.randomUUID()},asOf,null),
      await readCaseFunding(foreign,selected,asOf,null)]){
    verify(same(wrong.funding,funding) && wrong.receipts.state==='held' &&
      wrong.receipts.canPay===false && !('customer' in wrong.receipts) && !('supplier' in wrong.receipts),
    'do not substitute the whole case for a missing or unassigned order')
  }
  console.log('PASS HQ funding by purchase / assigned order matched JPY 2787 and USD 10. Other order and foreign login held. No bank, ledger or debit inferred.')
  const other=await readCaseFunding(foreign,ref.dealId,asOf,null)
  verify(same(other.funding,funding),'no funding details for another company')
  const unrelated=other.receipts
  verify(unrelated.state==='held' && !unrelated.canPay && !('customer' in unrelated) && !('supplier' in unrelated),
    'no case totals for an unrelated login')
  console.log('PASS HQ case balances / one case, JPY 2787 and USD 10, no debit inference, no payment or unrelated totals.')
  console.log('PASS HQ receipts / staff matched JPY 1394 + 1393, separate supplier report and acknowledgement USD 10. No inference of bank debit. Other firm and stale signed revision held.')
}

// Playwright uses the isolated employee's login and profile. No test admin
// credentials or caller-supplied actor at this seam.
function staffSession(db){
  return async()=>{
    const {data,error}=await db.auth.getUser()
    if(error||!data.user)return null
    const profile=await db.from('profiles').select('role').eq('id',data.user.id).single()
    if(profile.error||!['sales','admin'].includes(profile.data?.role))return null
    return {actor:data.user.id,db}
  }
}

async function checkIntake({staff,leadId,company,dealId,contactId,foreign,asOf}){
  const {version,phase,due_on}=await load(staff.from('sales_lead_queue').select('version,phase,due_on')
    .eq('id',leadId).eq('client_id',company).single(),'assigned sales lead')
  const {request_id}=await load(staff.from('sales_lead_events').select('request_id')
    .eq('lead_id',leadId).eq('action','open').eq('version',1).single(),'initial sales receipt')
  const {revision,leadVersion,contacts}=await load(staff.rpc('phase1_lead_evidence',
    {p_lead_id:leadId,p_client_id:company,p_before:1,p_request_id:null}),'current permissions')
  verify(revision===0 && leadVersion===version,'unsigned sales permission')
  const target={lead:{leadId,clientId:company,contactId,version},requestId:request_id,dealId,evidenceVersion:revision}
  const owner=staffSession(staff)
  const inbox=createCaseInbox(null,owner)
  const summary=await inbox.brief(dealId)
  const view=summary.intake
  const stopped={canContact:false,canOrder:false}
  verify(same(view,{...stopped,status:'checked',permission:'unknown',phase,dueOn:due_on,leadVersion:version,
    evidenceVersion:0}),'sales receipt for owner')
  verify(same(await readSalesIntake(target,owner),view),'server-derived and pinned intake disagree')
  verify(same(summary,{intake:view,referral:null,projectPhase:null,next:{action:null,reason:'営業案内は保留'}}),
    'unsigned enquiry stays on hold')
  const missing={...stopped,state:'hold',reason:'unavailable',next:null}
  verify(same(await inbox.open(dealId),missing) && same(await inbox.status(dealId),missing) &&
    same(await inbox.openReview(dealId),missing),'missing archive is not an empty inbox or review assignment')
  const hidden=await createCaseInbox(null,staffSession(foreign)).intake(dealId)
  verify(hidden.status==='hold' && hidden.permission===null && !hidden.canContact && !hidden.canOrder &&
    !('leadVersion' in hidden),'intake hidden from another company')
  for(const [session,input,reason] of [
    [owner,{...target,lead:{...target.lead,version:version+1}},'stale'],
    [owner,{...target,evidenceVersion:1},'stale'],
    [staffSession(foreign),target,'unassigned'],
  ]){
    verify(same(await readSalesIntake(input,session),{...stopped,status:'hold',reason,permission:null}),
      'stale or foreign sales scope')
  }
  // Only #9's disposable sales employee and explicitly synthetic contact.
  // Exercise the existing staff command without adding any real permission.
  const identity=await owner()
  const contact=contacts.find(c=>c.id===contactId)
  verify(identity && contact?.tag && phase==='contract','current recipient on the agreed enquiry')
  const evidence={provider:'合成面談',acquired_on:asOf,basis:'隔離試験の合成同意票',confidence:'verified',consent:'granted',
    purpose:'growth',stopped:false,restriction:null,resume_reason:null,contact_id:contactId,contact_tag:contact.tag,
    brand_id:null,address_id:null}
  const record=async(n,patch)=>{
    const saved=await load(staff.rpc('phase1_save_lead_evidence',{p_lead_id:leadId,p_client_id:company,
      p_actor_id:identity.actor,p_request_id:crypto.randomUUID(),p_revision:n-1,p_lead_version:version,
      p_data:{...evidence,...patch}}),'isolated staff evidence')
    verify(saved===n,'new evidence version')
  }
  await record(1,{})
  const active=await inbox.brief(dealId)
  const next={action:due_on===null?'案件で次の工程を確認':'相談に記録した次の対応を確認',reason:null}
  verify(same(active,{intake:{...view,evidenceVersion:1,permission:'allowed'},projectPhase:'contract',referral:null,next}),
    'assigned signed-in employee sees one internal next step')
  await record(2,{stopped:true,basis:'合成の停止希望'})
  const quiet=await inbox.brief(dealId)
  verify(same(quiet,{intake:{...view,evidenceVersion:2,permission:'stopped'},projectPhase:null,referral:null,
    next:{action:null,reason:'連絡停止中'}}),'stop prevents any new instruction')
  await record(3,{consent:'unknown',resume_reason:'隔離環境で解除を確認'})
  verify(same(await inbox.brief(dealId),{...summary,intake:{...view,evidenceVersion:3}}),'lifting the stop is not consent')
  await record(4,{basis:'隔離試験の新しい合成同意票'})
  verify(same(await inbox.brief(dealId),{...active,intake:{...active.intake,evidenceVersion:4}}),'new permission')
  for(const v of [0,1,2,3]){
    const old=await readSalesIntake({...target,evidenceVersion:v},owner)
    verify(old.status==='hold' && old.reason==='stale' && old.permission===null,'never restore an old permission')
  }
  console.log('PASS HQ sales brief / one signed case, allowed, stopped, released without consent, new consent. Old versions 0-3 held. No order or outreach.')
  console.log('PASS HQ sales intake / owner matched original receipt and current case, version 0 unknown, foreign and stale reads held. No outreach or order.')
}

async function checkAccount(db,key,owned){
  const proof=await readCustomerProof(db,key)
  verify(same(proof,{state:owned?'started':'blocked',next:null,upload:false,manufacture:false}),
    owned?'customer proof after manufacturing':'cross-company proof')
  const delivered=await readDeliveredSource(db,key.dealId)
  const expected={state:'read',quantity:100,unit:'個',previousTotalJpy:2787,receivedCount:3,canReorder:false}
  verify(same(delivered,owned?expected:{state:'held'}),owned?'customer delivery and accepted price':'cross-company delivery')
}

async function checkQuality(ctx,{a,q,f,v}){
  const {staff,foreign,colleague,dealId,orderId}=ctx
  const key={id:dealId,order:orderId}
  const held=r=>r.state==='held'&&!r.ship&&!r.manufacture&&!r.purchase&&!r.shipments&&!r.corrections
  let exposed=false
  for(const other of [colleague,foreign]){
    verify(held(await readPurchaseQuality(other,key,async()=>{exposed=true;return null}))&&!exposed,
      'quality originals restricted to assigned sales')
  }
  // Run the actual production reader without any external records first.
  const actual=await readPurchaseQuality(staff,key)
  verify(actual.state==='read'&&!actual.purchase&&!actual.manufacture&&!actual.ship&&
    actual.inspection.approved===100&&actual.inspection.current&&actual.inspection.latest?.decision==='approved'&&
    actual.lots.count===1&&actual.lots.allocated===100&&actual.shipments.length===3&&
    actual.received.open===0&&actual.received.hadDefects&&actual.followUp.rejection===null&&
    actual.followUp.correction==='unverified'&&actual.followUp.prevention==='unverified'&&
    actual.test.original==='unknown'&&actual.factory.equipmentOriginal==='unknown',
    'one approved lot, customer recheck does not certify factory action')
  const {actor,order}=await load(staff.rpc('fulfillment_context_v1',{p_deal_id:dealId,p_order_id:orderId}),'quality order')
  verify(actor==='staff'&&order.id===orderId&&order.spec_revision===q.spec_revision&&
    order.lots.length===1&&order.qc_version===1&&same(order.plans.map(p=>p.quantity),[20,20,60])&&
    actual.shipments.every((s,i)=>{
      const p=order.plans[i]
      return s.planId===p.id&&s.lotId===order.lots[0].id&&p.lot_id===s.lotId&&
        s.releaseRevision===p.revision&&s.lotVersion===1&&s.releaseVersion===1&&
        s.open===0&&s.quantity===p.quantity&&s.accepted===p.quantity&&s.rechecked===(i===0?1:0)&&
        s.correction===(i===0?'unverified':'no_recorded_issue')&&s.factoryReinspection===s.correction&&
        s.prevention===s.correction&&!s.linkedRejections.length
    }),'quality and the three consignment originals')
  const [first,second]=order.plans
  const checks=await load(staff.from('fulfillment_inspections').select('id,resolves,accepted,defective,received_on')
    .eq('plan_id',first.id),'customer quality inspection records')
  const defect=checks.find(c=>c.defective===1)
  const replacement=checks.find(c=>c.resolves===defect?.id)
  verify(checks.length===3&&defect?.accepted===9&&replacement?.accepted===1&&replacement.defective===0,
    'actual one-unit replacement resolves the original hold')
  // #9 supplies the incident and both customer records. Only the cause
  // reference and three independent factory records are simulated in memory.
  const target={purchase:{dealId,orderId,factoryId:f.factory_id,quoteId:q.id,agreementRevision:a.snapshot.revision,
      variantId:v.id,specRevision:q.spec_revision,unit:q.quantity_unit,quantity:q.quantity},
    lot:{id:order.lots[0].id,quantity:order.lots[0].quantity,submissionId:order.submission_id,version:order.qc_version}}
  const incident={target,planId:first.id,clearanceId:first.clearance_id,defectId:defect.id,
    recheckId:replacement.id,quantity:1}
  const digest=record=>createHash('sha256').update('HQ synthetic only '+JSON.stringify(record)).digest('hex')
  const edition=({id,revision,sha256})=>({id,revision,sha256})
  const cause={id:randomUUID(),revision:1,sha256:digest({incident,kind:'factory_cause'})}
  function document(kind,links){
    const record={kind,id:randomUUID(),revision:1,status:'verified',issuedOn:replacement.received_on,
      ...incident,cause,...links}
    return {...record,sha256:digest(record)}
  }
  const synthetic=document('delivery_correction',{})
  const linked=await readPurchaseQuality(staff,key,async()=>[synthetic])
  verify(linked.state==='read'&&linked.followUp.correction==='linked'&&linked.followUp.prevention==='unverified'&&
    linked.originals.reinspection==='unknown'&&linked.originals.correction==='unknown'&&
    same(linked.shipments,actual.shipments.map((s,i)=>i===0?{...s,correction:'linked'}:s))&&
    !linked.ship&&!linked.manufacture&&!linked.purchase,'synthetic correction linked to the exact customer recheck only')
  verify(held(await readPurchaseQuality(staff,key,async()=>[{...synthetic,planId:second.id,clearanceId:second.clearance_id}])),
    'same-size consignment cannot reuse the correction')
  const correction=edition(synthetic)
  const retest=document('delivery_reinspection',{correction})
  const prevention=document('delivery_prevention',{correction,reinspection:edition(retest)})
  const full=await readPurchaseQuality(staff,key,async()=>[synthetic,retest,prevention])
  verify(full.state==='read'&&full.followUp.correction==='linked'&&full.followUp.prevention==='linked'&&
    full.followUp.rejection===null&&same(full.originals,linked.originals)&&same(full.received,actual.received)&&
    same(full.inspection,actual.inspection)&&same(full.shipments,linked.shipments.map((s,i)=>i===0?
      {...s,factoryReinspection:'linked',prevention:'linked'}:s))&&!full.ship&&!full.manufacture&&!full.purchase,
    'three synthetic factory records match only the defective consignment and grant no approval')
  if(Object.hasOwn(ctx,'retainedFactory')){
    verify(typeof ctx.retainedFactory==='function','retained pre-order assessment')
    const {actorId,selected,current,releaseSite}=await ctx.retainedFactory()
    const scope={actorId,dealId,orderId}
    verify(same(selected.target.key,{dealId,companyId:ctx.company,factoryId:f.factory_id,productId:v.product_id,
      variantId:v.id,specRevision:q.spec_revision,quoteId:q.id,priceRevision:q.price_revision,quantity:q.quantity})&&
      selected.target.confirmationRevision===a.snapshot.revision&&selected.target.invitationId===q.factory_response.invitation_id,
      'same confirmed quote, factory and invitation')
    // #9 shows an aggregate order count, not this PO's private review ID.
    // With no independent allocation, nothing in this run can certify it.
    const {exerciseAllocation,withQualityScreen,specExercise}=await import('./hq-screen-records.mjs')
    let reads=0
    const source=record=>({current,allocated:exerciseAllocation(scope,()=>{reads++;return record},()=>selected)})
    const unconfirmed=await readPurchaseQuality(staff,key,null,source(null))
    verify(reads===2&&unconfirmed.state==='read'&&unconfirmed.factoryTrace?.state==='unknown'&&
      unconfirmed.factoryTrace.selection==='unknown'&&unconfirmed.factory.equipmentOriginal==='unknown'&&
      same(unconfirmed.shipments,actual.shipments),'no allocation inferred from history or current rating')
    const allocation={orderId,reviewId:randomUUID(),factoryId:f.factory_id,revision:selected.target.factoryReview,
      kind:'cup',unit:'個',decision:'approved',selected}
    const e=selected.equipment
    const equipment={target,kind:'equipment',...edition(e),auditId:selected.audit.id,equipmentId:e.equipmentId,
      status:e.status,issuedOn:e.issuedOn,validThrough:e.validThrough}
    const supplied=async()=>[equipment,synthetic,retest,prevention]
    const simulated=source(allocation)
    async function checkScreen(phase,assessment,renewal=null,authority=null){
      if(!Object.hasOwn(ctx,'showQuality'))return
      const {orderId,reviewId,factoryId,revision,kind,unit,decision}=allocation
      const link={orderId,reviewId,factoryId,revision,kind,unit,decision}
      const spec=ctx.purchase
      verify(spec?.actorId===scope.actorId&&spec.orderId===orderId&&spec.link.key.dealId===dealId&&
        spec.packing.unitsPerCarton===20&&spec.link.originalId===spec.original.id,'original sheet and purchase')
      await withQualityScreen({scope,allocation:link,selected,current:assessment,originals:await supplied(),renewal,authority,
        spec,material:await ctx.issuedMaterial(),withdrawn:phase==='withdrawn'},async()=>{
        if(phase==='approved'){
          const {readPurchaseSpec}=await import('../src/lib/product/purchase-spec.tsx')
          let requests=0
          const result=await readPurchaseSpec(staff,key,async request=>{
            const original=await specExercise(request)
            verify(original?.materials,'assigned print owner')
            return {...original,async materials(choice){
              const entry=await original.materials(choice)
              if(entry?.key.proofId===ctx.proofId)requests++
              return entry
            }}
          })
          verify(requests>=1&&result.adoption()==='adopted'&&result.materials?.()==='held'&&
            result.packing.state==='match'&&result.proof.state==='started',
            'approved supplier edition does not fill missing printing terms for V2')
          console.log('PASS HQ print use / same V2 on this PO, catalogue adopted. Missing print terms held. Existing production history intact.')
        }
        await ctx.showQuality(phase)
      })
    }
    verify(held(await readPurchaseQuality(staff,{id:randomUUID(),order:orderId},supplied,simulated))&&reads===2,
      'wrong case cannot read the retained assessment')
    // The actual exercise recorded a site hold AFTER this PO. Even complete
    // synthetic corrective evidence cannot restore the former approval.
    const stopped=await readPurchaseQuality(staff,key,supplied,simulated)
    const trace=stopped.factoryTrace
    verify(reads===4&&stopped.state==='read'&&trace?.selection==='reapproval_required'&&
      trace.state==='reapproval_required'&&stopped.factory.equipmentOriginal==='matched'&&
      same(trace.lots,[{lotId:target.lot.id,state:'reapproval_required'}])&&
      same(trace.shipments,order.plans.map(p=>({planId:p.id,lotId:p.lot_id,state:'reapproval_required'})))&&
      same(stopped.shipments,full.shipments)&&same(stopped.received,actual.received)&&
      !stopped.ship&&!stopped.manufacture&&!stopped.purchase,'site suspension blocks reuse across all three consignments')
    verify(same(await readPurchaseQuality(staff,key),actual),'no pre-release private evidence retained')
    await checkScreen('stopped',selected)
    const updated=await releaseSite()
    const revised={...simulated,current:async request=>
      same(request,{actorId,target:updated.target})?[structuredClone(updated)]:null}
    const pending=await readPurchaseQuality(staff,key,supplied,revised)
    verify(pending.factoryTrace?.state==='reapproval_required'&&same(pending.received,actual.received),
      'site release does not approve existing orders')
    await checkScreen('cleared',updated)
    const plans=await load(staff.from('shipment_plans').select('id,quantity,load:fulfillment_loads(lot_id),releases:fulfillment_clearances(id,revision,submission_id)')
      .eq('order_id',orderId).eq('deal_id',dealId),'order and release versions')
    const qc=await load(staff.rpc('factory_qc_context',{p_order_id:orderId}),'order inspection submissions')
    const versions=new Map(qc.submissions.map(x=>[x.id,x.version]))
    verify(plans.length===3&&versions.size===qc.submissions.length,'one owner for every inspection version')
    const shipments=order.plans.map(p=>{
      const row=plans.find(entry=>entry.id===p.id)
      const release=row?.releases.find(item=>item.id===p.clearance_id)
      const releaseVersion=release&&versions.get(release.submission_id)
      verify(release&&release.revision===p.revision&&row.quantity===p.quantity&&
        row.load.lot_id===p.lot_id&&releaseVersion===order.qc_version,'same consignment and approved inspection')
      return {planId:p.id,lotId:row.load.lot_id,quantity:row.quantity,clearanceId:release.id,
        releaseRevision:release.revision,submissionId:release.submission_id,releaseVersion}
    })
    // The authorization and decision are independent synthetic records.
    // The factory review dialog stamps its inspection in Japan. Neither
    // an appointment nor a renewed order may predate that evidence.
    const issuedOn=todayInJapan()
    verify([selected,updated].every(row=>[row.audit,row.equipment,row.correction]
      .every(doc=>doc.issuedOn<=issuedOn)),'factory decision follows both technical reviews')
    const reviewerId=randomUUID()
    const grant={scope:'cup-order-reapproval',dealId,orderId,factoryId:f.factory_id,reviewerId,id:randomUUID(),
      revision:1,status:'verified',issuedOn,validThrough:updated.audit.validThrough}
    const authority={...grant,sha256:digest(grant)}
    const record={original:allocation,current:updated,lots:[target.lot],shipments,reviewerId,authority,decision:'approved',
      id:randomUUID(),revision:1,status:'verified',issuedOn,validThrough:updated.audit.validThrough}
    const renewal={...record,sha256:digest(record)}
    const reviewed={...revised,reapproval:async request=>same(request,scope)?[structuredClone(renewal)]:null,
      authority:async request=>same(request,scope)?[structuredClone(authority)]:null}
    const matched=await readPurchaseQuality(staff,key,supplied,reviewed)
    verify(matched.factoryTrace?.selection==='linked'&&matched.factoryTrace.state==='linked'&&
      same(matched.factoryTrace.shipments,order.plans.map(p=>({planId:p.id,lotId:p.lot_id,state:'linked'})))&&
      same(matched.shipments,full.shipments)&&same(matched.followUp,full.followUp)&&
      same(matched.inspection,actual.inspection)&&same(matched.received,actual.received)&&
      !matched.ship&&!matched.manufacture&&!matched.purchase,'order reapproval covers all inspected lots without altering acceptance')
    await checkScreen('approved',updated,renewal,authority)
    await checkScreen('withdrawn',updated,renewal,authority)
    if(ctx.showQuality)console.log('PASS HQ purchase edition / assigned sales checked the same V2 catalogue. Withdrawal held the use, packing and approved lot retained.')
    const reread=await readPurchaseQuality(staff,key)
    verify(reread.state==='read'&&!reread.factoryTrace&&reread.factory.equipmentOriginal==='unknown'&&
      same(reread.shipments,actual.shipments)&&same(reread.received,actual.received),'no private evidence retained after release')
    console.log('PASS HQ factory trace / Site release alone held. Independent synthetic order reapproval linked all 3 consignments. Accepted quantities unchanged.')
  }else verify(same(await readPurchaseQuality(staff,key),actual),'no synthetic evidence retained in the ordinary lookup')
  console.log('PASS HQ quality / assigned PO, 20+20+60 accepted. One customer recheck leaves factory evidence unknown. Synthetic correction, retest and prevention linked to that incident only. Other sales and company held.')
}

async function checkDeliveries({staff,foreign},ref){
  // The signed fixture dates use UTC. Delivery reconciles the creation,
  // dispatch and inspection instants as business days in Japan.
  const asOf=todayInJapan()
  const result=await readDeliveryBalance(staff,ref,asOf)
  const line={unit:'個',ordered:100,planned:100,accepted:100,openDefects:0,resolvedDefects:1,planCount:3,receivedCount:3}
  verify(same(result,{state:'read',delivery:'delivered',warehouseOnHand:null,lines:[line]}),
    'assigned delivery plans, reinspection and missing warehouse count')
  for(const entry of [await readDeliveryBalance(foreign,ref,asOf),
    await readDeliveryBalance(staff,{...ref,seq:ref.seq+1},asOf)]){
    verify(same(entry,{state:'held'}),'unrelated delivery or stale agreement')
  }
  console.log('PASS HQ deliveries / 100 units inspected, 3 plans, 1 defect resolved. Warehouse unknown. Other firm and superseded revision held.')
}

// One locked exercise record represents the inspection owner's side of the
// contract. It is created from a separate authenticated reading, never from
// a displayed amount. The #9 records are reread, not locked by this PGlite.
async function verifyPortalRecord(ctx,buyer,session,first,after){
  const {company,dealId,orderId,loginAgain,foreign}=ctx
  verify(!ctx.original && ctx.business && buyer.clientId===company,'record example only')
  const delivery=await beginDelivery(session,dealId)
  await delivery.confirm(()=>session)
  verify(delivery.orderId===orderId && same(delivery.owner,buyer) && delivery.receivedCount===3,
    'three actual fixture inspections')
  const view={owner:buyer,sourceId:dealId,orderId,stamp:delivery.stamp}
  const authority={dealId,company,variant:first.v.id,revision:first.v.spec_revision,proofId:ctx.proofId,
    quoteId:first.q.id,pack:orderId,product:first.v.product_id,terms:first.o.id}
  const issue=projection(first,buyer,authority)
  let db=new PGlite()
  after(async()=>{if(!db.closed)await db.close()})
  await prepareCase(db,buyer)
  await db.exec('create table exercise_inspection(id uuid primary key, observed jsonb not null, authority jsonb not null, active boolean not null, sample jsonb not null)')
  await db.query('insert into exercise_inspection values ($1,$2,$3,true,$4)',
    [dealId,view,authority,{records:first,authority,signed:issue.signed,shop:issue.shop,basis:issue.basis}])
  const saved=async()=>(await db.query('select draft,issued from exercise_review')).rows
  const original=async()=>verify(same(await originals(ctx),first),'original order and approvals unchanged')
  let rollBack=true,attempts=0
  const adapter=exerciseIssuer({
    open:()=>db,check:original,
    async evidence(sql,claim,owner){
      verify(same(claim.authority,authority)&&same(owner,buyer),'active single delivery')
      const records=await originals(ctx)
      return {records,...projection(records,owner,claim.authority)}
    },
    async onSave(sql,id){
      attempts++
      if(rollBack)await sql.query('update exercise_inspection set active=false where id=$1',[id])
    },
  })
  const open=(db,actor=buyer.actorId)=>bindPortalReorder(db,dealId,actor,adapter,buyer.clientId)
  const history=await open(session).history()
  verify(history.state==='read' && history.quantity===100 && history.previousTotalJpy===2787 && !history.canReorder,
    'single order history and prior price')
  verify((await bindPortalReorder(session,dealId,buyer.actorId,null,buyer.clientId).prepare()).state==='held',
    'unconfigured normal page remains read only')
  const checked=await open(session).prepare()
  verify(checked.state==='ready' && checked.quantity===100 && checked.totalJpy===2787,'fresh price and signed line')
  const input={quantity:checked.quantity,version:checked.version}
  const refused=await open(session).accept(input)
  verify(attempts===1 && refused.state!=='review' && !(await saved()).length,
    'revoked inspection inside save rolls back both records')
  rollBack=false
  const latest=await open(session).prepare()
  verify(latest.state==='ready' && latest.version===checked.version,'unchanged after rollback')
  const accepted=await open(session).accept(input)
  const expected=2 // Rollback followed by one successful confirmation.
  const rows=await saved()
  verify(accepted.state==='review' && attempts===expected && rows.length===1 && rows[0].issued.requestId===accepted.requestId &&
    same(rows[0].draft.lines,[issue.signed.line]),'single accepted check and one draft')
  verify(!(await session.auth.signOut({scope:'local'})).error,'first sign out')
  const image=await db.dumpDataDir('none')
  await db.close()
  db=new PGlite({loadDataDir:image})
  verify((await open(foreign).receipt()).state==='held','different login')
  const mine=await loginAgain()
  verify(same(await open(mine).receipt(),accepted) && (await open(mine).accept(input)).state==='held' &&
    attempts===expected && same(rows,await saved()),'fresh login by case only and no resend')
  const cancelled=await open(mine).cancel(accepted.requestId)
  const kept=await saved()
  verify(cancelled.state==='cancelled' && (await open(mine).receipt()).state==='held' &&
    (await open(mine).prepare()).state==='held' && attempts===expected &&
    same(kept,[{draft:rows[0].draft,issued:{...rows[0].issued,status:'cancelled'}}]),'cancelled receipt kept with unchanged draft')
  await original()
  verify(!(await mine.auth.signOut({scope:'local'})).error,'second sign out')
  console.log('PASS HQ portal record / authenticated history, interrupted pair rolled back, 100 units 2787 JPY, stored once, reopened by case, cancelled once. Isolated inspection projection only.')
}

async function runJourney(ctx,after){
  const {company,dealId,foreign,loginAgain,showPortal}=ctx
  let active=await loginAgain()
  const account=await customerWorkspace(active)
  const buyer={actorId:account.actorId,clientId:account.companyId,role:'client'}
  const user=await active.auth.getUser()
  verify(!user.error && user.data.user.id===buyer.actorId && buyer.clientId===company,'customer login')
  verify(account.deals.length===1 && account.deals[0].id===dealId && canReorder(account.deals[0],account.dates),
    'customer-visible completed inspection')
  verify(account.deals[0].jobs.length===3 && account.dates.rows[dealId].receivedCount===3,'three delivered plans')
  await showPortal(active)
  if(!ctx.original)await checkIntake(ctx)
  const first=await originals(ctx)
  const ref=purchaseReference(first)
  if(!ctx.original)await (await import('./hq-campaign.mjs')).verifyCampaign(ctx,staffSession,ref)
  await checkPayments(ctx,ref)
  await checkDeliveries(ctx,ref)
  await checkQuality(ctx,first)
  if(ctx.approved)return verifyCustomerIssuer(ctx,buyer,active,first,after,originals)
  if(ctx.business)return verifyPortalRecord(ctx,buyer,active,first,after)
  const initial=projection(first,buyer)
  let db=new PGlite()
  after(()=>db.close())
  await prepareCase(db,buyer)
  const saved=async()=>(await db.query('select draft,issued from exercise_review')).rows
  const current=async()=>{
    const identity=await active.auth.getUser()
    if(identity.error || identity.data.user?.id!==buyer.actorId)return null
    const ws=await customerWorkspace(active)
    return ws.actorId===buyer.actorId && ws.companyId===buyer.clientId ? ws : null
  }
  const workspace=async()=>{
    const ws=await current()
    verify(ws,'signed-in workspace')
    const {actorId,companyId,company:clientName,items,requests,inbound,outbound,deals,dates}=ws
    const asOf=Date.now(),today=new Date(asOf).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})
    return {actorId,companyId,clientName,items,requests,inbound,outbound,deals,dates,today,asOf}
  }
  // #9 provides the client proof through its own authenticated projection.
  // The private order/variant join is still the isolated server fixture.
  // Neither an operator's approval nor this purchase grants new upload rights.
  const product=await load(ctx.staff.from('deal_products').select('id,deal_id').eq('id',first.v.product_id)
    .eq('deal_id',dealId).single(),'selected product')
  const key={dealId,variantId:first.v.id,orderId:first.f.id}
  const scope={...key,specRevision:first.v.spec_revision,proofId:ctx.proofId}
  await checkAccount(active,scope,true)
  const shipment=new URL(account.deals[0].jobs[0].href,'https://customer.invalid')
  const plan=shipment.searchParams.get('plan')
  verify(plan && shipment.pathname==='/portal/shipments/'+key.orderId,'link to inspected plan')
  const {guidance}=await openCustomerProofSelection(active,{id:key.orderId,plan})
  verify(same(guidance,{state:'started',next:null,upload:false,manufacture:false,rights:'unknown'}),
    'delivery link must not reopen proof selection')
  let submitted=0,proofReads=0
  const submission=await readCupSubmission(buyer,key,{
    async load(ref){
      const ws=await current()
      if(!same(ref,key) || !ws?.deals.some(d=>d.id===dealId))return null
      const {d,v,f,a}=await originals(ctx)
      submitted++
      return {viewer:buyer,deal:d,product,variant:v,order:f,agreement:a,master:null,artwork:null,evidence:null}
    },
    async readProofs(caseId,orderId){
      proofReads++
      const rows=await load(active.rpc('phase1_proofs',{p_deal_id:caseId,p_order_id:orderId}),'client proof')
      verify(rows.length===1 && rows[0].role==='client' && rows[0].history[0].id===ctx.proofId &&
        proofState(rows[0]).complete,'approved client proof')
      return {rows,error:null}
    },
  })
  verify(submitted===2 && proofReads===2 && submission.state==='quote' && submission.reason==='started' &&
    submission.upload===false && submission.manufacture===false,'closed artwork cannot authorize another upload')
  const absent=await load(foreign.rpc('phase1_proofs',{p_deal_id:dealId,p_order_id:key.orderId}),'separate company')
  verify(absent.length===0,'no proof disclosed to another company')
  console.log('PASS HQ customer proof / latest client proof matched both reads. Prior production started. No upload or manufacture. Other company 0 rows.')
  const verifyOriginal=async()=>verify(same(first,await originals(ctx)),'prior order changed')
  // The private exercise receipt and draft share one transaction. The #9
  // authenticated source is only read and rechecked, not part of that commit.
  let issuer,interrupted=false
  let available=true,lookups=0,saves=0
  let joined=0,clockReads=0
  let connected=true,cancelAt=null,misconfigured=false
  let paired=true,withdrawBeforeCommit=false,withdrawn=0
  const customer=()=>{
    if(cancelAt!==null && lookups===cancelAt){
      cancelAt=null
      interrupted=true
    }
    return active
  }
  const lookup=()=>readCustomerReorderReceipt(customer,dealId,transact)
  const transact=async(owner,sourceId,run)=>{
    verify(same(owner,buyer) && sourceId===dealId,'bound owner and delivered case')
    const record=await originals(ctx)
    const {d,a,o,q,v,f}=record
    const {signed,shop}=projection(record,buyer)
    const inCase=caseTransaction(db,{scope:owner,catalog:()=>[shop],factoryNow:()=>Date.now(),issueWithDraft:true})
    return inCase(async tx=>{
      joined++
      const result=await run({...tx,source:'synthetic',issueWithDraft:paired?tx.issueWithDraft:undefined,
        ...(misconfigured?{isolatedDraftRecovery:true}:{}),
        factoryNow:()=>{clockReads++;return tx.factoryNow()},
        async save(draft,issued){
          verify(saves===0 && draft.dealId===caseId && issued?.requestId===draft.requestId &&
            issued.sourceId===dealId && issued.status==='accepted','one paired server confirmation')
          await tx.save(draft,issued)
          if(withdrawBeforeCommit){
            // The first private read still sees an accepted receipt. Change
            // the issuing side while the authenticated documents reopen.
            cancelAt=lookups+1
            withdrawn++
          }else saves++
        },
        readIssued:connected?async(scope,id,target)=>{
          verify(same(scope,buyer) && id===dealId && target===caseId,'server receipt assignment')
          lookups++
          if(!available)return null
          const found=await tx.readIssued(scope,id,target)
          // Simulate an independent revocation signal before the second
          // read. Persist the actual cancellation in its own transaction below.
          return interrupted && found?{...found,rows:found.rows.map(row=>({...row,status:'cancelled'}))}:found
        }:undefined,
        records:{deal:d,agreement:a,offer:o,quote:q,variant:v,purchase:f},
        basis:async(scope,id)=>same(scope,buyer) && id===dealId?structuredClone(initial.basis):null,
        agreedLine:async(scope,ref)=>same(scope,buyer)&&same(ref,signed.ref)?signed:null,
        offer:async(scope,key)=>same(scope,buyer)&&key.sku===shop.offer.product.sku &&
          key.specRevision===shop.offer.product.specRevision?shop.offer:null,
      })
      // Still inside the isolated draft transaction. Reject stale reads too.
      await verifyOriginal()
      const last=await current()
      verify(last && same(last.deals,account.deals) && same(last.dates,account.dates),'last authenticated workspace')
      return result
    })
  }
  const session={after}
  const bind=(id=dealId)=>{
    const port=bindIssuedCustomerReorder(customer,id,transact)
    return {...port,async prepareRecovery(requestId,fingerprint){
      const proof=await port.prepareRecovery(requestId,fingerprint)
      verify(proof && !issuer && id===dealId,'fresh server confirmation')
      issuer=port
      return proof
    }}
  }
  if(ctx.original){
    // Same approved price and supplier line, but the signed cup requested a
    // different carton. Reject before consulting the current price or saving.
    const stopped=await bind().inspect()
    verify(stopped.state==='blocked' && joined===1 && clockReads===0 && !saves && !issuer &&
      !(await saved()).length,'mismatched carton must stop at original records')
    await verifyOriginal()
    verify(!((await active.auth.signOut({scope:'local'})).error),'end original synthetic session')
    console.log('PASS HQ reorder stopped / requested 100 per carton, supplier and order 20. One assigned original, no cart or new receipt.')
    return
  }
  // A paired request cannot use a draft-only installation. No customer
  // selection, receipt or cart is offered on either misconfiguration.
  paired=false
  verify((await bind().inspect()).state==='blocked','paired save not configured')
  paired=true
  connected=false
  verify((await bind().inspect()).state==='blocked' && !saves && !(await saved()).length,
    'issuer read not configured')
  connected=true
  // Simulate revocation during the last account read for this distinct
  // synthetic attempt. Do not carry its cart or intent into the UI exercise.
  async function withdrawDuringCheck(){
    const probe=bindIssuedCustomerReorder(customer,dealId,transact)
    const view=await probe.inspect()
    verify(view.state==='ready' && (await probe.verify(100)).state==='ready','initial verified proposal')
    const entry=selectLine(view.shop,100,null)
    verify(entry.state==='line','selected proposal')
    const summary=reviewCart(view.shop,[entry],'transfer')
    verify(summary.state==='summary','withdrawal summary')
    const number=crypto.randomUUID()
    const checked=confirmCheckout(view.shop,[entry],'transfer',summary.stamp,number)
    const fingerprint=await reviewFingerprint(summary)
    verify(checked.state==='review' && await probe.prepareRecovery(number,fingerprint),'withdrawal preparation')
    withdrawBeforeCommit=true
    const refused=await probe.accept(checked.intent,{payment:summary.payment,fingerprint})
    withdrawBeforeCommit=false
    verify(interrupted && cancelAt===null && withdrawn===1 && !saves && refused.state==='blocked' &&
      !(await saved()).length && !await probe.status(number),'withdrawal during confirmation rolls back the pair')
    interrupted=false
    verify(same(await lookup(),{state:'held'}) && !(await saved()).length,'nothing issued before separate request')
    await verifyOriginal()
    console.log('PASS HQ issuer / incomplete service blocked. Mid-confirmation revocation rolled back one staged pair. Zero receipts.')
  }
  await withdrawDuringCheck()
  const launch=await launchPortal(session,async()=>({bind,workspace,sourceId:dealId}))
  const basket=page=>page.evaluate(async()=>{
    const db=await new Promise((ok,no)=>{
      const open=indexedDB.open('bao-commerce-exercise-v1',1)
      open.onsuccess=()=>ok(open.result)
      open.onerror=()=>no(Error('No cart'))
    })
    try{
      return await new Promise((ok,no)=>{
        const all=db.transaction('carts').objectStore('carts').getAll()
        all.onsuccess=()=>ok(all.result.length===1?all.result[0]:null)
        all.onerror=()=>no(Error('No saved review'))
      })
    }finally{db.close()}
  })
  const start='もう一度注文する',next='受付記録を確認'
  // Distinct browser contexts, same signed-in buyer, same approved line.
  // A pre-existing ordinary cart must never become a reorder by coincidence.
  const ordinary=await launch(390)
  await ordinary.render('assignedCart',{shop:initial.shop})
  await ordinary.page.getByRole('button',{name:/^100個/}).tap()
  await ordinary.press('カートに入れる')
  await ordinary.see('カート')
  await ordinary.idle()
  const opened=await basket(ordinary.page)
  verify(opened?.lines?.length===1 && same(opened.lines[0].selection,initial.signed.line) &&
    opened.pending===null,'one ordinary cart for the same approved item')
  await ordinary.render()
  await ordinary.press(start)
  await ordinary.press('今のカートを確認')
  await ordinary.see('今のカート')
  verify(same(await basket(ordinary.page),opened) && !ordinary.trace.includes('accept') &&
    !ordinary.trace.includes('prepareRecovery') && saves===0,'original cart preserved at inspection')
  const v=await launch(390)
  const actions=kind=>v.trace.filter(m=>m===kind).length
  await v.press(start)
  await v.press('同じ仕様でカートに入れる')
  await v.see('カート')
  await v.idle()
  await v.press('注文内容を確認')
  await v.see('注文内容の確認')
  await v.idle()
  v.modes.accept=result=>{
    if(result?.state==='review')throw Error('Simulate a lost acknowledgement after commit')
    return result
  }
  await v.press('確認を完了')
  await v.button(next).waitFor()
  const before=await saved()
  verify(before.length===1 && before[0].draft.dealId===caseId && before[0].draft.dealId!==dealId &&
    before[0].draft.actorId===buyer.actorId && same(before[0].draft.lines,[initial.signed.line]) &&
    actions('accept')===1 && actions('prepareRecovery')===1,'exactly one saved target')
  const pendingCart=await basket(v.page)
  const held=pendingCart?.pending
  verify(held && held.requestId===before[0].draft.requestId && held.proof,'held selection')
  const {requestId,fingerprint,selection,proof}=held
  const inquiry={requestId,fingerprint,selection,proof}
  const [{issued,draft}]=before
  verify(same(issued,{actorId:buyer.actorId,clientId:buyer.clientId,sourceId:dealId,dealId:caseId,
    status:'accepted',requestId,proof}),'independent server issue matches held selection')
  const leave=await active.auth.signOut({scope:'local'})
  verify(!leave.error && !await current(),'logout')
  // Reload only the isolated case, without a process-level issue cache.
  const image=await db.dumpDataDir('none')
  await db.close()
  db=new PGlite({loadDataDir:image})
  verify(same(await saved(),before),'paired receipt and draft survive reopening')
  const other=await customerWorkspace(foreign)
  verify(other.companyId!==buyer.clientId && !other.deals.some(d=>d.id===dealId),'other company scope')
  await checkAccount(foreign,scope,false)
  active=foreign
  const prior=lookups
  verify(!await bind().recover(inquiry) && same(await lookup(),{state:'held'}) && lookups===prior,'foreign read')
  active=await loginAgain()
  await checkAccount(active,scope,true)
  console.log('PASS HQ signed-in history / two customer sessions, 3 deliveries, 100 units, 2787 JPY and a closed proof. Other firm held. No new rights.')
  await showPortal(active)
  // Fresh authenticated lookup takes only the original deal. Neither the
  // previous session nor its IndexedDB inquiry is an input to lookup().
  const expected={state:'review',requestId:before[0].draft.requestId,dealId:caseId,
    fingerprint:before[0].draft.fingerprint}
  const heldReads=lookups
  misconfigured=true
  verify(same(await lookup(),{state:'held'}) && !await bind().recover(inquiry) &&
    !await issuer.status(requestId) && lookups===heldReads &&
    same(await basket(v.page),pendingCart) && same(await saved(),before),
  'ordinary recovery must reject a fixture-only setting before reading the issuer')
  misconfigured=false
  connected=false
  const absentReads=lookups
  verify(same(await lookup(),{state:'held'}) && !await bind().recover(inquiry) &&
    !await issuer.status(requestId) && lookups===absentReads,'no issuer service, no recovery from device alone')
  connected=true
  available=false
  verify(same(await lookup(),{state:'held'}),'issuing record unavailable')
  available=true
  const startReads=lookups
  verify(same(await lookup(),expected) && lookups===startReads+2,'independent lookup on second login')
  verify(same(await issuer.status(requestId),expected),'original session receipt before cancellation')
  verify(!await bind(caseId).recover(inquiry),'other case')
  verify(!await bind().status(held.requestId),'number alone')
  await v.fresh()
  await v.press(start)
  await v.press(next)
  await v.see('受付記録を確認しました')
  verify(actions('status')===1 && actions('recover')===1 && actions('accept')===1 &&
    actions('inspect')===1 && same(before,await saved()),'read-only recovery')
  await v.fits()
  // Simulate a single cancellation just when the delivery reader reopens
  // the customer's connection after first seeing an accepted receipt.
  const initialReads=lookups
  cancelAt=initialReads+1
  verify(!await bind().recover(inquiry) && cancelAt===null && interrupted &&
    lookups===initialReads+2,'cancellation observed during the last customer check')
  interrupted=false
  const cancelled={...issued,status:'cancelled'}
  const update=await db.query('update exercise_review set issued=$1 where request_id=$2 returning request_id',[cancelled,requestId])
  verify(same(update.rows,[{request_id:requestId}]),'issuer cancellation recorded')
  verify(same(await lookup(),{state:'held'}) && !await bind().recover(inquiry) &&
    !await issuer.status(requestId),'cancellation holds all receipt routes')
  verify(saves===1 && same(await saved(),[{draft,issued:cancelled}]),'no retransmission or draft change after cancellation')
  verify(same(await basket(ordinary.page),opened) && !ordinary.trace.includes('accept'),
    'ordinary cart unchanged after independent recovery and cancellation')
  console.log('PASS HQ ordinary cart / same approved line, separate browser cart untouched. Fixture-only recovery rejected on 3 routes with pending inquiry preserved.')
  console.log('PASS HQ paired receipt / server issued with draft. PGlite reopened before fresh login. Cancellation persisted separately.')
  console.log('PASS HQ receipts / fresh login by original case. Missing issuer service and cancellation held all 3 routes. Cancellation during final customer read detected. Synthetic issuer, 1 save, 0 resends.')
  await verifyOriginal()
  verify(!((await active.auth.signOut({scope:'local'})).error),'end synthetic session')
  console.log('PASS HQ reorder / 2 independent customer logins, 3 inspected plans, 1 signed line at 20 units/carton, 1 offline draft, 1 lost reply, 1 lookup, 0 resends. Old order unchanged.')
}

export async function verifyReorder(ctx){
  verify(typeof ctx.original==='boolean' && (!ctx.business||ctx.business===true&&!ctx.original) && process.env.BAO_TEST_STACK==='isolated' && process.env.BAO_TEST_BUILT==='1' &&
    process.env.BAO_TEST_REVIEW==='fixture' && /^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT) &&
    checkedTarget(process.env).url==='http://127.0.0.1:56081' &&
    process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200','dedicated local environment')
  const cleanup=[]
  try{
    await runJourney(ctx,fn=>cleanup.unshift(fn))
  }catch(error){
    if(error?.message?.startsWith('HQ authenticated reorder:'))throw error
    // Report only a known local test file and line. Raw adapter errors
    // may contain private data. tsx also appends a namespace to the URL.
    const frame=error?.stack?.match(/(hq-(?:portal-auth|supply|checkout-session))\.mjs(?:\?[^:\s)]*)?:(\d+)/)
    throw Error('HQ authenticated reorder failed at '+(frame?frame[1]+' '+frame[2]:'adapter'))
  }finally{
    for(const close of cleanup)await close()
  }
}
