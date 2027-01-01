// Only the isolated #9 invoice journey. Its two actual logins, offered
// quantity, revision and unpaid balance drive the read. No provider calls.
// Cart assignment, granted design, contract and lender terms are fixtures.
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {readOpenInstalmentBase} from '../src/lib/finance/customer-receipts.ts'
import {readCustomerInstalments} from '../src/lib/commerce/instalments.ts'
import {selectLine} from '../src/lib/commerce/checkout.ts'
import {carton,paperCup,priceBook} from './fixtures/standard-cup.ts'
import {sampleShop} from './fixtures/commerce.ts'

function check(value,step){
  if(!value)throw Error('HQ instalments: '+step)
}
export async function verifyInstalments({staff,client,foreign,dealId,company,date,invoiceId,approvalId,
  agreementId,offerId,quoteId,specRevision,variantId,productId}){
  const {url}=checkedTarget(process.env)
  check(url==='http://127.0.0.1:56081' && process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' &&
    [staff,client,foreign].every(db=>db.supabaseUrl.replace(/\/$/,'')===url),'local actors')
  const current=()=>readOpenInstalmentBase(staff,dealId,date())
  const base=await current()
  check(base.state==='read','assigned original invoice')
  const {order:booked,issuerId,revision,priceRevision}=base
  check(base.openJpy===2787&&base.invoiceId===invoiceId&&base.approvalId===approvalId&&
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
  const record={actorId,order,invoiceId,approvalId,issuerId,variantId,quoteId,selection:line.selection,
    openJpy:2787,balanceRevision:1,terms,conditionsVersion:'synthetic-1'}
  const invalidated=new AbortController().signal
  let lookups=0
  const records={
    link:async(owner,id)=>owner.actorId===actorId&&owner.clientId===company&&id===dealId?{record,invalidated}:null,
    current:async()=>({scope,assignment,active:true,terms,agreementUntil:expiresAt,cart,choices:[{...shop,financing}]}),
    balance:async()=>{lookups++;return current()},
    offer:async()=>({source:'synthetic',terms,status:'confirmed',selections:financing.selections,
      currency:'JPY',expiresAt,principalJpy:2787,customerFeeJpy:60,count:3,totalJpy:2847,
      payments:financing.dueDates.map(dueOn=>({dueOn,amountJpy:949}))}),
    nowMs:()=>Date.now(),
  }
  check((await readCustomerInstalments(foreign,dealId,records)).state==='held'&&!lookups,'other company')
  const view=await readCustomerInstalments(client,dealId,records)
  check(view.state==='read'&&view.orderUpfrontJpy===1394&&view.principalJpy===2787&&
    view.totalJpy===2847&&view.customerFeeJpy===60&&view.payments.length===3&&!view.canPay,'separate terms')
  financing.dueDates[2]=date(91)
  check((await readCustomerInstalments(client,dealId,records,view.tag)).state==='changed','same total new date')
  return async stage=>{
    check((await current()).state==='held'&&
      (await readCustomerInstalments(client,dealId,records)).state==='held',stage)
    if(stage==='partial')console.log('PASS HQ instalments / independent assigned balance tied to original invoice; synthetic terms only. Changed dates, other company, pending and partial payment held.')
  }
}
