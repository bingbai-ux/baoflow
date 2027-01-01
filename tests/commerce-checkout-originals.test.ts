import assert from 'node:assert/strict'
import test from 'node:test'
import { bindOwnerCheckout, checkoutBuyerSql, type CheckoutPublications, type CheckoutRecords } from '../src/lib/commerce/checkout-originals'
import type { CheckoutSession } from '../src/lib/commerce/customer-checkout'
import { sampleShop } from './fixtures/commerce'
import { buyer, carton, exerciseNow, order100, paperCup, priceBook } from './fixtures/standard-cup'

const {actorId,clientId}=buyer,{dealId}=order100
const picks=[{item:0,quantity:100,planId:null}]
const validUntil='2027-01-20T00:00:00Z'

// Separate synthetic authorities. A pending upload never supplies the decision.
function example(){
  const assignment:CheckoutRecords['purchase']['assignment']={actorId,clientId,dealId}
  const design=sampleShop.design!
  const {sku,specRevision,catalogId}=paperCup
  const {addressId,rates,invoiceTaxPercent,deliveryPriceRevision}=sampleShop
  const terms={addressId,rates,invoiceTaxPercent,deliveryPriceRevision,plans:[]}
  const product={...paperCup,basis:{kind:'approved' as const,reference:'TEST-S1'}}
  const packing={...carton,basis:{kind:'approved' as const,reference:'TEST-B1'}}
  const price={...priceBook,basis:{kind:'approved' as const,reference:'TEST-P1'}}
  const subject={assignment,purpose:'purchase' as const,reviewRevision:'R1'}
  const line={...terms,design,catalogId,packingRevision:packing.packingRevision,priceRevision:price.priceRevision,
    quoteIds:[price.tiers[0].quoteId]}
  const review={purpose:subject.purpose,revision:'R1',status:'approved' as const,assignment,designs:[design],lines:[line],
    offers:[{product,packing,price:{...price,tiers:[price.tiers[0]]}}]}
  const rows:{[K in keyof CheckoutRecords]:CheckoutRecords[K][]}={
    purchase:structuredClone([{assignment,source:'record',dealUpdatedAt:exerciseNow,review}]),
    rights:structuredClone([{...subject,design}]),delivery:structuredClone([{...subject,sku,specRevision,terms}]),
    catalog:structuredClone([{product,packing}]),pricing:structuredClone([price]),factory:[],
  }
  const state={login:String(actorId),buyer:{...assignment,dealUpdatedAt:exerciseNow},actor:String(actorId),
    now:Date.parse(exerciseNow),role:'client',status:'quoting',skipValidation:false,withdraw:false,change:false,
    license:new AbortController(),rightsRevision:'G1',reads:[] as (keyof CheckoutRecords)[],transactions:0}
  const db={
    auth:{async getUser(){return {data:{user:{id:state.login}},error:null}}},
    rpc(name:string){
      assert.equal(name,'phase1_customer_workspace')
      const page=[
        {section:'account',id:'account',company_id:clientId,ordinal:0,payload:{id:state.actor,profileId:state.actor,
          role:state.role,company:'合成法人',orders:[],dateMode:'inline',dates:{}}},
        {section:'deal',id:'deal:'+dealId,company_id:clientId,ordinal:1,payload:{id:dealId,deal_code:'TEST',
          deal_name:product.name,simple_status:state.status,desired_delivery_date:null,last_activity_at:exerciseNow,document:null}},
      ]
      return {order(){return this},range(from:number,to:number){return {data:page.slice(from,to+1),count:page.length,error:null}}}
    },
  } as unknown as CheckoutSession
  const host:CheckoutPublications={
    now:()=>state.now,
    async ownerDb(owner,run,validate){
      assert.deepEqual(owner,buyer)
      state.transactions++
      let count=0
      const result=await run({async query<T>(query:string,values?:unknown[]){
        assert.equal(query,checkoutBuyerSql)
        assert.deepEqual(values,[dealId,clientId,actorId])
        const row=structuredClone(state.buyer)
        if(state.change&&count++)row.dealUpdatedAt='2027-01-04T00:00:00Z'
        return {rows:[row as T]}
      }})
      if(state.withdraw)state.license.abort()
      if(!state.skipValidation)validate()
      return result
    },
    async current(_,kind,id){
      assert.equal(id,dealId)
      state.reads.push(kind)
      return {complete:true,status:'approved',revision:kind==='rights'?state.rightsRevision:'V1',
        validFrom:'2027-01-01T00:00:00Z',validUntil,invalidated:kind==='rights'?state.license.signal:new AbortController().signal,
        rows:rows[kind]}
    },
  }
  return {state,rows,db,port:bindOwnerCheckout(db,dealId,host)}
}

test('authenticated first purchase rechecks one approved quantity and totals without an issuer',async()=>{
  const {port,state,rows}=example()
  const initial=structuredClone(rows)
  assert.deepEqual(Object.keys(port).sort(),['inspect','prepare'])
  assert.notEqual((await port.prepare(picks,'transfer')).state,'prepared')
  const list=await port.inspect()
  assert.equal(list.state,'approved')
  assert.equal(list.canAccept,false)
  assert.deepEqual(list.items[0].quantities,[100])
  const preview=await port.prepare(picks,'transfer')
  assert.equal(preview.state,'prepared')
  assert.deepEqual([preview.goods,preview.services,preview.totalJpy,preview.canAccept],[2787,0,2787,false])
  assert.equal(state.transactions,2)
  assert.deepEqual(state.reads,['purchase','rights','delivery','catalog','pricing','purchase','rights','delivery','catalog','pricing'])
  assert.deepEqual(rows,initial)
  assert.equal((await port.prepare([{...picks[0],quantity:5000}],'transfer')).state,'quote')
})

test('an upload, quote review, pending artwork or absent authority cannot become an approval',async()=>{
  const {db}=example()
  assert.equal((await bindOwnerCheckout(db,dealId,null).inspect()).state,'quote')
  for(const decision of [null,{purpose:'quote' as const},{status:'withdrawn' as const},{status:'pending' as const}]){
    const {port,rows,state}=example()
    const purchase=rows.purchase[0]
    rows.purchase[0]={...purchase,review:decision?{...purchase.review!,...decision}:null}
    assert.equal((await port.inspect()).state,'quote')
    assert.deepEqual(state.reads,['purchase'])
  }
})

test('the current customer, role and case must match both the portal and owner transaction',async()=>{
  const other='10000000-0000-4000-8000-000000000119'
  for(const change of [
    ({state})=>state.role='sales',({state})=>state.login=other,({state})=>state.status='delivered',
    ({state})=>state.buyer={...state.buyer,clientId:other},({state})=>state.buyer={...state.buyer,dealId:other},
    ({state})=>state.change=true,({state})=>state.skipValidation=true,
    ({rows})=>rows.purchase[0]={...rows.purchase[0],assignment:{...rows.purchase[0].assignment,actorId:other}},
    ({rows})=>rows.purchase.push(rows.purchase[0]),
  ] satisfies ((ctx:ReturnType<typeof example>)=>unknown)[]){
    const ctx=example()
    assert.equal((await ctx.port.inspect()).state,'approved')
    change(ctx)
    assert.equal((await ctx.port.prepare(picks,'transfer')).state,'blocked')
  }
})

test('missing, changed, expired and revoked sources cannot reuse the initial approval',async()=>{
  for(const change of [
    ({rows})=>rows.rights.pop(),({rows})=>rows.rights.push(rows.rights[0]),
    ({rows})=>rows.rights[0]={...rows.rights[0],purpose:'quote'},
    ({rows})=>rows.rights[0]={...rows.rights[0],design:{...rows.rights[0].design,rights:'pending'}},
    ({rows})=>rows.rights[0]={...rows.rights[0],reviewRevision:'R0'},
    ({rows})=>rows.catalog[0]={...rows.catalog[0],product:{...rows.catalog[0].product,material:'変更'}},
    ({rows})=>rows.pricing[0]={...rows.pricing[0],tiers:[{...rows.pricing[0].tiers[0],netJpy:2500,unitJpy:25,grossJpy:2750}]},
    ({rows})=>rows.delivery[0]={...rows.delivery[0],terms:{...rows.delivery[0].terms,rates:{...sampleShop.rates,direct:20}}},
    ({state})=>state.rightsRevision='G2',({state})=>state.withdraw=true,({state})=>state.now=Date.parse(validUntil),
  ] satisfies ((ctx:ReturnType<typeof example>)=>unknown)[]){
    const ctx=example()
    assert.equal((await ctx.port.inspect()).state,'approved')
    change(ctx)
    assert.notEqual((await ctx.port.prepare(picks,'transfer')).state,'prepared')
    assert.notEqual((await ctx.port.prepare(picks,'transfer')).state,'prepared')
  }
})
