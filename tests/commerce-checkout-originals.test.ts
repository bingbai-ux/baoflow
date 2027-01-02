import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { bindBuyerSession, buyerSessionSql, initialBuyerLockSql, type BuyerConnection } from '../src/lib/commerce/buyer-session'
import { initialDecisionDigest } from '../src/lib/commerce/checkout-binding'
import { initialConfirmationSql, type InitialPublicationAuthority } from '../src/lib/commerce/checkout-issuer'
import { bindOwnerCheckout, checkoutBuyerSql, type CheckoutPublications, type CheckoutRecords } from '../src/lib/commerce/checkout-originals'
import { createCheckoutPublications, type InitialCheckoutSources, type InitialCustomerQuotation, type InitialDecision } from '../src/lib/commerce/checkout-publications'
import { createCheckoutCustody, type InitialConfirmation, type InitialIssuer, type InitialIssuerRecord } from '../src/lib/commerce/checkout-custody'
import type { InitialReceiptRecovery, InitialReceiptTicket } from '../src/lib/commerce/checkout-recovery'
import type { CheckoutSession } from '../src/lib/commerce/customer-checkout'
import { bindPortalCheckout } from '../src/lib/commerce/portal-checkout'
import { changeUsageDeclaration, type UsageOriginals } from '../src/lib/commerce/usage'
import { bindUsagePublication, type UsageIssuer } from '../src/lib/commerce/usage-owner'
import { sampleShop } from './fixtures/commerce'
import { storageShop } from './fixtures/commerce-storage'
import { sampleUsageContext } from './fixtures/commerce-usage'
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
  return {state,rows,db,host,port:bindOwnerCheckout(db,dealId,host)}
}

test('authenticated first purchase rechecks one approved quantity and totals without an issuer',async()=>{
  const {port,state,rows}=example()
  const initial=structuredClone(rows)
  assert.deepEqual(Object.keys(port).sort(),['compare','inspect','prepare'])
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

function storageExample(){
  const {rows,db,host,state}=example()
  const {rates,plans,storage}=storageShop('m3')
  const {review}=rows.purchase[0]
  assert.ok(review)
  assert.ok(rows.catalog[0].packing)
  const issued={...storage,kind:'issued-customer' as const,packing:rows.catalog[0].packing}
  const terms={...rows.delivery[0].terms,rates,plans,storage:issued}
  rows.delivery[0]={...rows.delivery[0],terms}
  const price={...rows.pricing[0],tiers:[priceBook.tiers[0],priceBook.tiers[1]]}
  const line={...review.lines[0],...terms,quoteIds:price.tiers.map(t=>t.quoteId)}
  rows.purchase[0]={...rows.purchase[0],review:{...review,lines:[line],offers:[{...review.offers[0],price}]}}
  return {rows,db,host,state,terms,issued}
}

test('購入審査された数量だけを全拠点の原入力で比較し、保管費・税込総額と現在の梱包を再計算する',async()=>{
  const {rows,db,host,terms,issued}=storageExample()
  const revoke=new AbortController()
  let reads=0,changeDuringRead=false
  const port=bindOwnerCheckout(db,dealId,host,{actual:async owner=>{
    assert.deepEqual(owner,buyer)
    reads++
    if(changeDuringRead){
      rows.delivery[0]={...rows.delivery[0],terms:{...terms,storage:{...issued,kind:'synthetic-customer'}}}
      return null
    }
    return {quantity:4,days:3,from:'2026-12-28',through:'2026-12-30',
      invalidated:revoke.signal,active:()=>!revoke.signal.aborted}
  }})
  const input={item:0,planId:'monthly-3',payment:'card',months:3} as const
  assert.equal((await port.inspect()).state,'approved')
  const empty=await port.compare({...input,usage:null})
  assert.equal(empty.state,'comparison')
  assert.equal(empty.demand.required,null)
  const daily=await port.compare({...input,usage:{text:'10',period:'day'}})
  const monthly=await port.compare({...input,usage:{text:'300',period:'month'}})
  assert.equal(daily.state,'comparison')
  assert.deepEqual(daily,monthly)
  assert.equal(reads,0)
  assert.equal(daily.demand.required,900)
  assert.deepEqual(daily.rows.map(r=>[r.quantity,r.state]),[[100,'quote'],[5000,'estimate']])
  const option=daily.rows[1]
  assert.equal(option.state,'estimate')
  assert.deepEqual([option.goodsGrossJpy,option.serviceNetJpy.storage,option.totalJpy,option.packing.cartons,
    option.coverage?.days],[132000,3499,140908,50,500])
  assert.ok(!JSON.stringify(daily).includes('dedicated-1'))
  const actual=await port.compare({...input,usage:'actual'})
  assert.equal(actual.state,'comparison')
  assert.equal(actual.demand.required,120)
  revoke.abort()
  const invalid=await port.compare({...input,usage:'actual'})
  assert.equal(invalid.state,'comparison')
  assert.deepEqual(invalid.demand,{source:'unavailable',required:null})
  assert.equal((await port.prepare(picks,'transfer')).state,'prepared')
  changeDuringRead=true
  assert.notEqual((await port.compare({...input,usage:'actual'})).state,'comparison')
  assert.notEqual((await port.compare({...input,usage:null})).state,'comparison')
})

test('補充専用の同意では購入比較から申告を読まず、使用量なし・手入力・購入準備は維持',async()=>{
  const {rows,db,host,state}=storageExample()
  const permission={...sampleUsageContext().permission,untilMs:state.now+1000}
  const invalidated=new AbortController().signal
  let grants=0,reads=0
  const declarations:UsageIssuer={async transact(_key,run,validate){
    await run({owner:buyer,master:rows.catalog[0],invalidated,nowMs:()=>state.now,
      permission:async()=>{grants++;return {record:permission,invalidated}},
      declaration:async()=>{reads++;return null},
      save:async()=>assert.fail('使用量の変更不可')})
    validate()
  }}
  const port=bindOwnerCheckout(db,dealId,host,{declarations})
  const input={item:0,planId:'monthly-3',payment:'card',months:3} as const
  assert.equal((await port.inspect()).state,'approved')
  assert.deepEqual(await port.statement!(0,{kind:'read'}),{state:'held'})
  assert.equal((await port.compare({...input,usage:{savedVersion:'a'.repeat(64)}})).state,'blocked')
  assert.deepEqual([grants,reads],[2,0])
  const empty=await port.compare({...input,usage:null})
  const manual=await port.compare({...input,usage:{period:'day',text:'10'}})
  assert.ok(empty.state==='comparison'&&empty.demand.required===null)
  assert.ok(manual.state==='comparison'&&manual.demand.required===900)
  assert.equal((await port.prepare(picks,'transfer')).state,'prepared')
  assert.deepEqual([grants,reads],[2,0])
})

test('本人が選んだ保存版だけで保管を比較し、旧版・撤回・担当や原本の変更時は金額を返さない',async t=>{
  const {rows,db,host,state}=storageExample()
  const master=structuredClone(rows.catalog[0])
  const permission={...sampleUsageContext().permission,untilMs:state.now+1000,purchaseComparison:'quantity-and-storage' as const}
  const {evidenceId,consentId,consentRevision}=permission
  const expected={evidenceId,consentId,consentRevision,revision:0}
  const empty={scope:buyer,master,expected,available:true,current:null}
  const context={scope:buyer,offer:master,permission,nowMs:state.now}
  const usage={text:'1.000000',period:'month'} as const
  const saved=changeUsageDeclaration(context,empty,expected,{kind:'share',agreed:true,usage})
  let row={...empty,...saved}
  let active=new AbortController(),after=()=>{},reads=0,stages=0
  let beforeCommit:(()=>void)|null=null
  const issuer:UsageIssuer={async transact(key,run,validate){
    assert.equal(key.actorId,buyer.actorId)
    reads++
    let staged=row
    const next=new AbortController()
    await run({owner:buyer,master,invalidated:active.signal,nowMs:()=>state.now,
      permission:async()=>({record:permission,invalidated:active.signal}),
      declaration:async()=>({record:staged,invalidated:staged===row?active.signal:next.signal}),
      async save(version,change){
        assert.ok(beforeCommit,'比較は読取専用')
        assert.deepEqual(version,row.expected)
        staged={...row,...change}
        stages++
        return true
      }})
    beforeCommit?.()
    validate()
    if(row!==staged){row=staged;active.abort();active=next}
    after()
  }}
  const originalIssuer=bindUsagePublication(issuer)!,other=bindUsagePublication({...issuer})!
  const demand={declarations:originalIssuer.declarations}
  const open=()=>bindOwnerCheckout(db,dealId,host,demand)
  const port=open()
  const input={item:0,planId:'monthly-3',payment:'card',months:3} as const
  assert.equal((await port.inspect()).state,'approved')
  const manual=await port.compare({...input,usage})
  assert.equal(manual.state,'comparison')
  assert.equal(manual.demand.required,3)
  assert.equal(reads,0)
  const prior=await port.statement!(0,{kind:'read'})
  assert.ok(prior.state==='read'&&prior.usage)
  const choice={...input,usage:{savedVersion:prior.version}}
  const again=open()
  assert.equal((await again.inspect()).state,'approved')
  const result=await again.compare(choice)
  assert.deepEqual(result,manual)
  assert.equal(reads,2)
  assert.doesNotMatch(JSON.stringify(result),/savedVersion|version|1\.000000|consentId|evidenceId|actorId/)
  await t.test('購入比較を開いたまま同意版を選択。訂正・撤回と遅い応答は推奨だけを消す',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout'],now:state.now})
    const own=storageExample(),confirmation=custody(reviewedProof(initial(own)))
    const consent=new AbortController()
    let edition=new AbortController(),lookups=0
    let record={...empty,...changeUsageDeclaration(context,empty,expected,
      {kind:'share',agreed:true,usage:{text:'10',period:'day'}})}
    let delay:Promise<void>|undefined,started:(()=>void)|undefined
    const originals:UsageOriginals={
      nowMs:()=>state.now,
      permission:async()=>({record:permission,invalidated:consent.signal}),
      async declaration(){
        lookups++
        const original={record,invalidated:edition.signal}
        started?.()
        await delay
        return original
      },
    }
    const checkout=bindOwnerCheckout(own.db,dealId,createCheckoutPublications(confirmation.sources),{originals})
    assert.equal((await checkout.inspect()).state,'approved')
    const prepared=await checkout.prepare(picks,'transfer')
    assert.ok(prepared.state==='prepared'&&prepared.totalJpy===2787)
    const shown:(typeof manual|null)[]=[]
    const display=checkout.openComparison!(0,value=>shown.push(value))
    const direct={planId:null,payment:'transfer',months:2} as const
    const savedChoice=(savedVersion:string)=>({...direct,usage:{savedVersion}})
    assert.equal((await display.compare(savedChoice(prior.version))).state,'held')
    assert.equal((await display.compare({...direct,usage:null})).state,'shown')
    assert.equal(shown.at(-1)?.demand.required,null)
    assert.equal(lookups,0)
    const ten=await display.readStatement()
    assert.ok(ten.state==='read'&&ten.usage?.text==='10')
    assert.equal(shown.at(-1),null)
    assert.equal((await display.compare(savedChoice(ten.version))).state,'shown')
    const previous=shown.at(-1)
    assert.equal(previous?.demand.required,600)
    const option=previous?.rows.find(row=>row.quantity===100)
    assert.ok(option?.state==='estimate'&&option.coverage?.days===10&&option.totalJpy===2787)
    const update=(text:string|null)=>{
      record={...record,...changeUsageDeclaration(context,record,record.expected,text===null?{kind:'withdraw'}:
        {kind:'share',agreed:true,usage:{text,period:'day'}})}
      edition.abort()
      edition=new AbortController()
    }
    update('20')
    assert.equal(shown.at(-1),null)
    assert.equal((await display.compare(savedChoice(ten.version))).state,'held')
    const twenty=await display.readStatement()
    assert.ok(twenty.state==='read'&&twenty.usage?.text==='20')
    const fresh=savedChoice(twenty.version)
    assert.equal((await display.compare(fresh)).state,'shown')
    assert.equal(shown.at(-1)?.demand.required,1200)
    const count=shown.filter(Boolean).length
    let release!:()=>void
    delay=new Promise(resolve=>{release=resolve})
    const waiting=new Promise<void>(resolve=>{started=resolve})
    const late=display.compare(fresh)
    await waiting
    update(null)
    release()
    assert.equal((await late).state,'held')
    assert.equal(shown.filter(Boolean).length,count)
    assert.equal(shown.at(-1),null)
    const withdrawn=await display.readStatement()
    assert.ok(withdrawn.state==='read'&&withdrawn.usage===null)
    assert.equal((await display.compare(fresh)).state,'held')
    const trial={planId:input.planId,payment:input.payment,months:input.months,usage}
    assert.equal((await display.compare(trial)).state,'shown')
    consent.abort()
    assert.deepEqual(shown.at(-1),manual)
    const receipt=await checkout.accept!(prepared.fingerprint)
    assert.equal(receipt.state,'review')
    assert.equal(shown.at(-1),null)
    assert.equal((await display.compare(trial)).state,'held')
    assert.deepEqual(await confirmation.open().receipt!(),receipt)
    assert.deepEqual(confirmation.saved.rows.map(r=>r.draft.lines[0].quantity),[100])
    assert.deepEqual([confirmation.saved.saves,confirmation.saved.cancels],[1,0])
  })
  await t.test('購入確認の表示版・発行元・本人に限り推奨を維持し、照会保留でも選択や受付を変えない',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout'],now:state.now})
    const originals:UsageOriginals={nowMs:()=>state.now,
      permission:async()=>({record:permission,invalidated:active.signal}),
      declaration:async()=>({record:row,invalidated:active.signal})}
    const savedChoice={planId:input.planId,payment:input.payment,months:input.months,usage:choice.usage}
    async function start(){
      const ctx=custody(reviewedProof(initial(storageExample())))
      const price=new AbortController()
      ctx.pages.pricing.invalidated=price.signal
      ctx.pages.pricing.validUntil=new Date(state.now+500).toISOString()
      const owner=bindOwnerCheckout(ctx.db,dealId,createCheckoutPublications(ctx.sources),{originals})
      assert.equal((await owner.inspect()).state,'approved')
      const selected=await owner.prepare(picks,'transfer')
      assert.ok(selected.state==='prepared'&&selected.canAccept)
      const shown:(typeof manual|null)[]=[]
      const display=owner.openComparison!(0,value=>shown.push(value))
      assert.deepEqual(await display.readStatement(),prior)
      assert.equal((await display.compare(savedChoice)).state,'shown')
      assert.deepEqual(shown.at(-1),manual)
      return {ctx,price,owner,selected,shown,display}
    }
    const a=await start(),b=await start()
    assert.equal((await a.owner.receipt!()).state,'lookup')
    assert.equal(a.shown.at(-1),null)
    assert.equal((await a.display.compare(savedChoice)).state,'held')
    assert.deepEqual(b.shown.at(-1),manual)
    a.ctx.saved.loseReply=true
    assert.equal((await a.owner.accept!(a.selected.fingerprint)).state,'lookup')
    const ticket=await a.owner.receipt!()
    assert.equal(ticket.state,'review')
    assert.deepEqual(await a.ctx.open().receipt!(),ticket)
    assert.deepEqual(a.ctx.saved.rows.map(r=>r.draft.lines[0].quantity),[100])
    assert.deepEqual([a.ctx.saved.saves,a.ctx.saved.cancels],[1,0])
    b.price.abort()
    assert.equal(b.shown.at(-1),null)
    assert.equal((await b.owner.accept!(b.selected.fingerprint)).state,'lookup')
    assert.equal(b.ctx.saved.saves,0)
    const c=await start()
    c.ctx.state.login=clientId
    assert.equal((await c.owner.readStatement!(0)).state,'held')
    assert.equal(c.shown.at(-1),null)
    const d=await start()
    const replacement=await d.owner.prepare(picks,'card')
    assert.ok(replacement.state==='prepared'&&replacement.fingerprint!==d.selected.fingerprint)
    assert.equal(d.shown.at(-1),null)
    assert.equal((await d.owner.accept!(d.selected.fingerprint)).state,'held')
    assert.equal((await d.owner.accept!(replacement.fingerprint)).state,'review')
    const e=await start()
    t.mock.timers.tick(500)
    assert.equal(e.shown.at(-1),null)
  })
  await t.test('読取専用の同意を再照合し、同じ量の再同意でも旧版だけを無効にする',async t=>{
    t.mock.timers.enable({apis:['Date'],now:state.now})
    const purchase=rows.purchase[0],offer=purchase.review?.offers[0]
    assert.ok(offer)
    let grant={...permission},record=structuredClone(row),inspections=0
    let consent=new AbortController(),edition=new AbortController()
    const originals:UsageOriginals={
      nowMs:()=>state.now,
      permission:async()=>({record:grant,invalidated:consent.signal}),
      declaration:async()=>{inspections++;return {record,invalidated:edition.signal}},
    }
    const source={purchase:async()=>purchase,offer:async()=>offer}
    const quote=bindPortalCheckout(db,dealId,source,{originals})
    const own=storageExample(),confirmation=custody(reviewedProof(initial(own)))
    const checkout=bindOwnerCheckout(own.db,dealId,createCheckoutPublications(confirmation.sources),{originals})
    assert.equal((await quote.inspect()).state,'approved')
    assert.equal((await checkout.inspect()).state,'approved')
    assert.ok(quote.readStatement&&checkout.readStatement)
    assert.equal('statement' in checkout,false)
    const change={kind:'withdraw',version:prior.version}
    assert.deepEqual(await Reflect.apply(checkout.readStatement,null,[0,change]),{state:'held'})
    const legacy=bindPortalCheckout(db,dealId,source,{originals:{...originals,
      permission:async()=>({record:{...grant,purchaseComparison:undefined},invalidated:consent.signal})}})
    const conflict=bindPortalCheckout(db,dealId,source,{...demand,originals})
    for(const held of [legacy,conflict]){
      assert.equal((await held.inspect()).state,'approved')
      assert.deepEqual(await held.readStatement!(0),{state:'held'})
    }
    assert.equal(inspections,0)
    assert.deepEqual(await quote.readStatement(0),prior)
    assert.deepEqual(await checkout.readStatement(0),prior)
    assert.deepEqual(await quote.compare(choice),manual)
    const stored={months:input.months,planId:input.planId,payment:input.payment,usage:choice.usage}
    const shown:(typeof manual|null)[]=[]
    const open=()=>quote.openComparison!(0,value=>shown.push(value))
    const first=open()
    assert.deepEqual(await first.readStatement(),prior)
    const late=first.compare(stored)
    const second=open()
    assert.equal((await late).state,'held')
    assert.ok(shown.every(value=>value===null))
    assert.deepEqual(await second.readStatement(),prior)
    assert.equal((await second.compare(stored)).state,'shown')
    assert.deepEqual(shown.at(-1),manual)
    const prepared=await checkout.prepare(picks,'transfer')
    assert.ok(prepared.state==='prepared'&&prepared.canAccept&&prepared.totalJpy===2787)
    consent.abort()
    assert.equal(shown.at(-1),null)
    second.close()
    assert.deepEqual(await checkout.readStatement(0),{state:'held'})
    consent=new AbortController()
    grant={...grant,consentRevision:consentRevision+1}
    assert.deepEqual(await quote.readStatement(0),{state:'held'})
    const renewed={...empty,expected:{...expected,consentRevision:grant.consentRevision}}
    const renewedContext={...context,permission:grant}
    edition.abort()
    edition=new AbortController()
    record={...renewed,...changeUsageDeclaration(renewedContext,renewed,renewed.expected,{kind:'share',agreed:true,usage})}
    const latest=await checkout.readStatement(0)
    assert.ok(latest.state==='read'&&latest.version!==prior.version)
    assert.deepEqual(latest.usage,prior.usage)
    assert.equal((await checkout.compare(choice)).state,'blocked')
    const fresh={...input,usage:{savedVersion:latest.version}}
    assert.deepEqual(await quote.compare(fresh),manual)
    const receipt=await checkout.accept!(prepared.fingerprint)
    assert.equal(receipt.state,'review')
    const retained=structuredClone(confirmation.saved.rows)
    assert.equal(retained[0].draft.lines[0].quantity,100)
    edition.abort()
    edition=new AbortController()
    record={...record,...changeUsageDeclaration(renewedContext,record,record.expected,{kind:'withdraw'})}
    const withdrawn=await quote.readStatement(0)
    assert.ok(withdrawn.state==='read'&&withdrawn.usage===null)
    assert.equal((await quote.compare(fresh)).state,'blocked')
    assert.deepEqual(await quote.compare({...input,usage}),manual)
    assert.deepEqual(await confirmation.open().receipt!(),receipt)
    assert.deepEqual(confirmation.saved.rows,retained)
    assert.deepEqual([reads,stages],[2,0])
  })
  await t.test('本人の見積で申告を読み、選択した版だけ比較。申告変更と購入受付は公開しない',async t=>{
    t.mock.timers.enable({apis:['Date'],now:state.now})
    const purchase=rows.purchase[0],offer=purchase.review?.offers[0]
    assert.ok(offer)
    let available=true
    const source={purchase:async()=>available?purchase:{...purchase,review:null},offer:async()=>offer}
    const portal=bindPortalCheckout(db,dealId,source,demand)
    assert.deepEqual(Object.keys(portal).sort(),['compare','inspect','prepare','readStatement'])
    assert.ok(portal.readStatement)
    assert.deepEqual(await portal.readStatement(0),{state:'held'})
    const approval=await portal.inspect()
    assert.ok(approval.state==='approved'&&!approval.canAccept)
    const noUsage=await portal.compare({...input,usage:null})
    assert.ok(noUsage.state==='comparison'&&noUsage.demand.required===null)
    assert.equal(reads,2)
    assert.deepEqual(await portal.readStatement(0),prior)
    assert.deepEqual(await portal.compare(choice),manual)
    after=()=>{available=false}
    assert.deepEqual(await portal.readStatement(0),{state:'held'})
    available=true
    assert.equal((await portal.compare(choice)).state,'blocked')
    available=true
    after=()=>{demand.declarations=other.declarations}
    assert.equal((await portal.compare(choice)).state,'blocked')
    assert.deepEqual(await portal.compare({...input,usage:null}),noUsage)
    assert.equal(stages,0)
    after=()=>{}
    demand.declarations=originalIssuer.declarations
    const plain=bindPortalCheckout(db,dealId,source)
    assert.equal(plain.readStatement,undefined)
    assert.equal((await plain.inspect()).state,'approved')
    assert.deepEqual(await plain.compare({...input,usage:null}),noUsage)
  })
  const held=async(request=choice)=>{
    const blocked=await again.compare(request)
    assert.ok(blocked.state==='blocked'||blocked.state==='quote')
    assert.deepEqual(Object.keys(blocked).sort(),['reason','state'])
  }
  await held({...input,usage:{savedVersion:''}})
  await held({...input,usage:{...usage,...choice.usage}})
  state.role='sales'
  await held()
  state.role='client'
  const original=master.product
  Object.assign(master,{product:{...original,sku:'OTHER'}})
  await held()
  Object.assign(master,{product:original})
  beforeCommit=()=>{demand.declarations=other.declarations}
  assert.deepEqual(await again.statement!(0,{kind:'withdraw',version:prior.version}),{state:'recheck'})
  assert.equal(stages,1)
  beforeCommit=null
  demand.declarations=originalIssuer.declarations
  assert.deepEqual((await originalIssuer.declaration(buyer,master))?.statement,saved.current)
  assert.deepEqual(await again.statement!(0,{kind:'read'}),prior)
  after=()=>{demand.declarations=other.declarations}
  assert.deepEqual(await again.statement!(0,{kind:'read'}),{state:'held'})
  demand.declarations=originalIssuer.declarations
  await held()
  demand.declarations=originalIssuer.declarations
  function update(kind:'share'|'withdraw'){
    row={...row,...changeUsageDeclaration(context,row,row.expected,
      kind==='share'?{kind,agreed:true,usage}:{kind})}
    active.abort()
    active=new AbortController()
  }
  after=()=>update('share')
  assert.deepEqual(await again.statement!(0,{kind:'read'}),{state:'held'})
  assert.equal(stages,1)
  await held()
  after=()=>{}
  await held()
  update('withdraw')
  const withdrawn=await again.statement!(0,{kind:'read'})
  assert.ok(withdrawn.state==='read'&&!withdrawn.usage)
  await held({...input,usage:{savedVersion:withdrawn.version}})
  assert.equal((await again.prepare(picks,'transfer')).state,'prepared')
  await t.test('別の本人照会で日10個から20個に訂正・撤回しても、再比較で選択済みの100個と金額・梱包は変わらない',async t=>{
    t.mock.timers.enable({apis:['Date'],now:state.now})
    const purchase=rows.purchase[0],offer=purchase.review?.offers[0]
    assert.ok(offer)
    const view=bindPortalCheckout(db,dealId,{purchase:async()=>purchase,offer:async()=>offer},demand)
    const editor=open()
    const confirmation=custody(reviewedProof(initial({db,state,rows,host})))
    const buyerView=bindOwnerCheckout(db,dealId,createCheckoutPublications(confirmation.sources),demand)
    assert.equal((await view.inspect()).state,'approved')
    assert.equal((await editor.inspect()).state,'approved')
    assert.equal((await buyerView.inspect()).state,'approved')
    const selected=structuredClone(picks)
    const prepared=await view.prepare(selected,'transfer')
    assert.ok(prepared.state==='prepared'&&!prepared.canAccept&&prepared.totalJpy===2787)
    const direct={item:0,planId:null,payment:'transfer',months:2} as const
    const revise=async(text:string|null)=>{
      const current=await editor.statement!(0,{kind:'read'})
      assert.ok(current.state==='read')
      const {version}=current
      beforeCommit=()=>{}
      try{
        const result=await editor.statement!(0,text===null?{kind:'withdraw',version}:
          {kind:'share',version,agreed:true,usage:{period:'day',text}})
        // This issuer retires its transaction signal together with the old
        // declaration. Confirm the committed revision by reading, never replay.
        assert.deepEqual(result,{state:'recheck'})
      }finally{beforeCommit=null}
      const latest=await editor.statement!(0,{kind:'read'})
      assert.ok(latest.state==='read'&&latest.version!==version)
      assert.deepEqual(latest.usage,text===null?null:{period:'day',text})
    }
    const compare=async(text:string|null,required:number|null,days:number|null)=>{
      const current=await view.readStatement!(0)
      assert.ok(current.state==='read')
      assert.deepEqual(current.usage,text===null?null:{period:'day',text})
      const result=await view.compare({...direct,usage:text===null?null:{savedVersion:current.version}})
      assert.ok(result.state==='comparison')
      const option=result.rows.find(r=>r.quantity===selected[0].quantity)
      assert.ok(option?.state==='estimate')
      assert.deepEqual([result.demand.required,option.coverage?.days??null],[required,days])
      assert.deepEqual([option.quantity,option.unitJpy,option.totalJpy,option.packing?.cartons],[100,25.33,2787,1])
      assert.deepEqual(selected,picks)
      assert.deepEqual(await view.prepare(selected,'transfer'),prepared)
      return current.version
    }
    await revise('10')
    const ten=await compare('10',600,10)
    const order=await buyerView.prepare(selected,'transfer')
    assert.ok(order.state==='prepared'&&order.canAccept&&order.totalJpy===2787)
    const refresh=buyerView.statement!(0,{kind:'read'})
    assert.deepEqual(await buyerView.accept!(order.fingerprint),{state:'held'})
    const draft=await refresh
    assert.ok(draft.state==='read'&&draft.version===ten)
    await revise('20')
    assert.equal((await view.compare({...direct,usage:{savedVersion:ten}})).state,'blocked')
    assert.equal((await buyerView.compare({...direct,usage:{savedVersion:ten}})).state,'blocked')
    const twenty=await compare('20',1200,5)
    const corrected=await buyerView.compare({...direct,usage:{savedVersion:twenty}})
    assert.ok(corrected.state==='comparison'&&corrected.demand.required===1200)
    // Accept exactly the buyer's original selection, without a second prepare.
    const receipt=await buyerView.accept!(order.fingerprint)
    assert.equal(receipt.state,'review')
    const retained=structuredClone(confirmation.saved.rows)
    assert.equal(retained[0].draft.lines[0].quantity,100)
    await revise(null)
    assert.equal((await view.compare({...direct,usage:{savedVersion:twenty}})).state,'blocked')
    await compare(null,null,null)
    const manual=await view.compare({...direct,usage:{period:'day',text:'15'}})
    assert.ok(manual.state==='comparison'&&manual.demand.required===900)
    assert.deepEqual(await confirmation.open().receipt!(),receipt)
    assert.deepEqual(confirmation.saved.rows,retained)
    assert.deepEqual([confirmation.saved.saves,confirmation.saved.cancels],[1,0])
  })
  update('share')
  const latest=await again.statement!(0,{kind:'read'})
  assert.ok(latest.state==='read'&&latest.usage)
  after=()=>{state.now=permission.untilMs}
  await held({...input,usage:{savedVersion:latest.version}})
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

// Independent, first-purchase publications only. No delivered case, historical
// invoice, reorder consent or issuer is part of this exercise.
function initial({db,state,rows,host}:Pick<ReturnType<typeof example>,'db'|'state'|'rows'|'host'>=example()){
  const purchase=rows.purchase[0]
  const {offers,...review}=purchase.review!
  const selected=offers[0]
  const factoryId='10000000-0000-4000-8000-000000000509'
  const approval={editions:{adoption:'A1',pricing:'P1',rights:'G1',delivery:'D1'},
    adopted:[{product:selected.product,factory:{factoryId,packing:selected.packing!},price:selected.price!}]}
  const decision:InitialDecision={...purchase,review:{...review,approval}}
  const {design,...right}=rows.rights[0]
  const {sku,specRevision,terms}=rows.delivery[0]
  const subject={...right,dealUpdatedAt:purchase.dealUpdatedAt}
  const page=<T>(revision:string,row:T)=>({subject:structuredClone(subject),complete:true as const,revision,
    validFrom:'2027-01-01T00:00:00Z',validUntil,status:'approved' as 'approved'|'pending'|'withdrawn',
    invalidated:new AbortController().signal,rows:[structuredClone(row)]})
  const catalog=rows.catalog[0]
  const pages={
    purchase:page('B1',decision),
    adoption:page('A1',{product:catalog.product,factory:{factoryId,packing:catalog.packing!}}),
    pricing:page('P1',{factoryId,price:rows.pricing[0]}),
    rights:page('G1',{design}),
    delivery:page('D1',{sku,specRevision,terms}),
  }
  const loads:string[]=[]
  function read<K extends keyof typeof pages>(kind:K){
    return async(...[,owner,id]:Parameters<InitialCheckoutSources['purchase']>)=>{
      assert.deepEqual([owner,id],[buyer,dealId])
      loads.push(kind)
      return pages[kind]
    }
  }
  const sources:InitialCheckoutSources={
    ownerDb:host.ownerDb,now:host.now,purchase:read('purchase'),adoption:read('adoption'),
    pricing:read('pricing'),rights:read('rights'),delivery:read('delivery'),
  }
  const open=()=>bindOwnerCheckout(db,dealId,createCheckoutPublications(sources))
  return {db,pages,state,sources,loads,open}
}

test('a fresh owner transaction resolves independent adopted product, price and grant for each read',async()=>{
  const {open,pages,loads,state}=initial()
  const original=pages.purchase.rows[0]
  const port=open()
  pages.purchase.rows[0]={...original,review:null}
  assert.equal((await port.inspect()).state,'quote')
  assert.deepEqual(loads,['purchase'])
  pages.purchase.rows[0]=original
  const list=await port.inspect()
  assert.equal(list.state,'approved')
  assert.deepEqual(list.items[0].quantities,[100])
  const result=await port.prepare(picks,'transfer')
  assert.equal(result.state,'prepared')
  assert.deepEqual([result.totalJpy,result.canAccept],[2787,false])
  assert.doesNotMatch(JSON.stringify([list,result]),/factoryId|assignment|quoteId|actorId|editions/)
  const resolved=['purchase','rights','delivery','adoption','pricing']
  assert.deepEqual(loads,['purchase',...resolved,...resolved])
  assert.equal(state.transactions,3)
})

test('mismatched assignment, supplier, stale or withdrawn editions and missing sources cannot be carried forward',async()=>{
  for(const change of [
    ({pages})=>pages.adoption.subject.reviewRevision='R0',
    ({pages})=>pages.adoption.rows[0].factory.factoryId='other',
    ({pages})=>pages.pricing.rows[0].factoryId='other',
    ({pages})=>pages.pricing.subject.assignment={...pages.pricing.subject.assignment,clientId:dealId},
    ({pages})=>pages.pricing.revision='P2',({pages})=>pages.rights.revision='G2',
    ({pages})=>pages.rights.subject.purpose='reorder' as never,
    ({pages})=>pages.rights.status='withdrawn',
    ({pages})=>pages.delivery.subject.dealUpdatedAt='2027-01-03T00:00:00Z',
    ({pages})=>pages.adoption.status='pending',
    ({sources})=>sources.pricing=async()=>null,({sources})=>sources.rights=async()=>null,
  ] satisfies ((ctx:ReturnType<typeof initial>)=>unknown)[]){
    const ctx=initial(),port=ctx.open()
    assert.equal((await port.inspect()).state,'approved')
    change(ctx)
    assert.equal((await port.prepare(picks,'transfer')).state,'blocked')
    assert.equal((await ctx.open().inspect()).state,'blocked')
  }
})

test('independent price and licence deadlines stop both the existing and a fresh projection',async()=>{
  for(const key of ['pricing','rights'] as const){
    const {state,pages,open}=initial()
    const end='2027-01-06T00:00:00Z'
    pages[key].validUntil=end
    const port=open()
    assert.equal((await port.inspect()).state,'approved')
    state.now=Date.parse(end)
    assert.equal((await port.prepare(picks,'transfer')).state,'quote')
    assert.equal((await open().inspect()).state,'blocked')
  }
})

test('replacing a private factory under the same public price and version needs a fresh inspection',async()=>{
  const {open,pages}=initial(),port=open()
  assert.equal((await port.inspect()).state,'approved')
  const factoryId='10000000-0000-4000-8000-000000000512'
  Object.assign(pages.purchase.rows[0].review!.approval!.adopted[0].factory,{factoryId})
  pages.adoption.rows[0].factory.factoryId=pages.pricing.rows[0].factoryId=factoryId
  assert.equal((await port.prepare(picks,'transfer')).state,'quote')
  assert.equal((await open().inspect()).state,'approved')
})

// The exercise stages a single confirmation in the same owner transaction.
// No #9 delivery, previous order, payment or external issuer is involved.
function reviewedProof(ctx=initial()){
  const {pages}=ctx
  const inspection={issuerId:'initial-issuer',inspectionEdition:'I1',proofId:'proof',proofVersion:'1',
    decisionId:'approval',materialRevision:'M1',packingRevision:carton.packingRevision}
  const decision=pages.purchase.rows[0]
  const review=decision.review!
  pages.purchase.rows[0]={...decision,review:{...review,approval:{...review.approval!,inspection}}}
  const revoke=new AbortController()
  const {id,revision,sku,specRevision}=sampleShop.design!
  const proof={...inspection,buyer,dealId,design:{id,revision,sku,specRevision,clientId},
    validFrom:exerciseNow,validUntil,invalidated:revoke.signal}
  const key={issuerId:inspection.issuerId,inspectionEdition:inspection.inspectionEdition}
  return {...ctx,inspection,proof,revoke,key}
}

function receiptTicket(pair:InitialConfirmation):InitialReceiptTicket{
  const {issuerId,inspectionEdition,approval,issued:{requestId,proof}}=pair
  return {actorId,clientId,dealId,issuerId,inspectionEdition,requestId,approval,proof}
}

function readPermission(ticket:()=>InitialReceiptTicket|undefined,record:InitialReceiptRecovery['record']){
  const grant=new AbortController(),origin=new AbortController()
  const read:InitialReceiptRecovery={
    async original(){
      const key=ticket()
      return key?{ticket:structuredClone(key),invalidated:origin.signal}:null
    },
    async permit(){
      const key=ticket()
      return key?{ticket:structuredClone(key),purpose:'lookup',allowed:true,validUntil,invalidated:grant.signal}:null
    },
    record,
  }
  return {read,grant}
}

function custody(ctx=reviewedProof()){
  const {sources,proof,revoke,key}=ctx
  const saved={rows:[] as InitialConfirmation[],missing:false,unknown:false,revokeOnSave:false,
    saves:0,cancels:0,loseReply:false}
  let retained:InitialReceiptTicket|undefined
  const permission=readPermission(()=>retained,async sql=>{
    assert.equal(sql,active)
    if(saved.missing||saved.unknown||!staging)return null
    return {count:staging.length,rows:staging.map(confirmation=>({actorId,clientId,dealId,...key,confirmation}))}
  })
  sources.recovery=permission.read
  const transaction=sources.ownerDb
  let staging:InitialConfirmation[]|undefined
  let active:unknown
  sources.ownerDb=async(owner,run,validate)=>{
    staging=structuredClone(saved.rows)
    try{
      const result=await transaction(owner,async sql=>{active=sql;return run(sql)},validate)
      saved.rows=staging
      if(staging.length===1&&!retained)retained=receiptTicket(staging[0])
      if(saved.loseReply){saved.loseReply=false;throw Error('synthetic loss after commit')}
      return result
    }finally{active=undefined;staging=undefined}
  }
  sources.custody=async(sql,owner,deal)=>{
    assert.equal(sql,active)
    assert.deepEqual([owner,deal],[buyer,dealId])
    return saved.missing?null:{
      ...key,inspection:proof,
      async read(){
        assert.equal(sql,active)
        assert.ok(staging)
        return saved.unknown?null:{count:staging.length,rows:structuredClone(staging)}
      },
      async save(next){
        assert.equal(sql,active)
        assert.ok(staging&&!staging.length)
        saved.saves++
        staging.push(next)
        if(saved.revokeOnSave)revoke.abort()
      },
      async cancel(expected){
        assert.equal(sql,active)
        assert.deepEqual(staging,[expected])
        saved.cancels++
        staging=[{...expected,issued:{...expected.issued,status:'cancelled'}}]
      },
    }
  }
  return {...ctx,saved,permission}
}

async function prepared(ctx:ReturnType<typeof reviewedProof>){
  const port=ctx.open()
  const list=await port.inspect()
  assert.equal(list.state,'approved')
  assert.equal(list.canAccept,true)
  const result=await port.prepare(picks,'transfer')
  assert.equal(result.state,'prepared')
  assert.equal(result.totalJpy,2787)
  assert.doesNotMatch(JSON.stringify([list,result]),/initial-issuer|inspectionEdition|proofId|actorId|synthetic-publisher|decisionDigest|factoryCheckedOn/)
  assert.ok(port.accept)
  return {port,accept:()=>port.accept!(result.fingerprint),version:result.fingerprint}
}

test('one first-purchase confirmation per issuer and inspection, including cancellation and lost acknowledgement',async()=>{
  const ctx=custody()
  const original=structuredClone(ctx.pages.purchase.rows)
  const a=await prepared(ctx),other=await prepared(ctx)
  ctx.saved.loseReply=true
  assert.equal((await a.accept()).state,'lookup')
  assert.equal((await a.accept()).state,'lookup')
  assert.notEqual((await other.accept()).state,'review')
  const fresh=ctx.open()
  const receipt=await fresh.receipt!()
  assert.equal(receipt.state,'review')
  assert.deepEqual(receipt,{state:'review',requestId:ctx.saved.rows[0].issued.requestId})
  assert.equal((await fresh.cancel!(crypto.randomUUID())).state,'lookup')
  assert.equal(ctx.saved.cancels,0)
  const cancelled=await fresh.cancel!(receipt.requestId)
  assert.deepEqual(cancelled,{...receipt,state:'cancelled'})
  assert.deepEqual(await ctx.open().receipt!(),cancelled)
  assert.notEqual((await ctx.open().inspect()).state,'approved')
  assert.deepEqual([ctx.saved.saves,ctx.saved.cancels,ctx.saved.rows.length],[1,1,1])
  assert.deepEqual(ctx.pages.purchase.rows,original)
})

test('初回の控えは確認した版だけ再照会・取消できる。応答不明でも別の受付に移らない',async()=>{
  const ctx=custody()
  let visible:InitialConfirmation|undefined
  const read=readPermission(()=>visible&&receiptTicket(visible),async()=>{
    if(!visible)return null
    const {issuerId,inspectionEdition}=visible
    return {count:1,rows:[{actorId,clientId,dealId,issuerId,inspectionEdition,confirmation:visible}]}
  })
  ctx.sources.recovery=read.read
  const purchase=await prepared(ctx)
  ctx.saved.loseReply=true
  assert.deepEqual(await purchase.accept(),{state:'lookup'})
  const original=structuredClone(ctx.saved.rows[0])
  const {requestId}=original.issued
  // Even if both lookup providers and their record change together, they
  // cannot silently replace what this session actually tried to confirm.
  visible={...original,approval:'1'.repeat(64)}
  assert.deepEqual(await purchase.port.receipt!(),{state:'lookup'})
  visible={...original,inspectionEdition:'alternate'}
  assert.deepEqual(await purchase.port.receipt!(),{state:'lookup'})
  visible=original
  const accepted={state:'review',requestId}
  assert.deepEqual(await purchase.port.receipt!(),accepted)
  const fresh=ctx.open()
  assert.deepEqual(await fresh.receipt!(),accepted)
  const {draft,issued}=original
  const [line]=draft.lines
  for(const replacement of [{...line,priceRevision:'another-price'},
    {...line,delivery:{...line.delivery,addressId:'another-place'}}]){
    visible={...original,draft:{...draft,lines:[replacement]}}
    assert.deepEqual(await ctx.open().receipt!(),{state:'lookup'})
  }
  const other=crypto.randomUUID()
  visible={...original,draft:{...draft,requestId:other},issued:{...issued,requestId:other}}
  ctx.saved.rows=[visible]
  assert.deepEqual(await fresh.receipt!(),{state:'lookup'})
  assert.deepEqual(await fresh.cancel!(other),{state:'lookup'})
  assert.equal(ctx.saved.cancels,0)
  ctx.saved.rows=[original]
  ctx.saved.loseReply=true
  assert.deepEqual(await fresh.cancel!(requestId),{state:'lookup'})
  assert.deepEqual(await fresh.receipt!(),{state:'lookup'})
  visible=ctx.saved.rows[0]
  assert.deepEqual(await fresh.receipt!(),{state:'cancelled',requestId})
  assert.deepEqual([ctx.saved.saves,ctx.saved.cancels,ctx.saved.rows.length],[1,1,1])
})

test('a lost initial confirmation can be read after withdrawal without reauthorizing a purchase',async()=>{
  const ctx=custody(),purchase=await prepared(ctx)
  ctx.saved.loseReply=true
  assert.equal((await purchase.accept()).state,'lookup')
  const original=structuredClone(ctx.saved.rows)
  const {requestId}=original[0].issued
  ctx.pages.rights.status='withdrawn'
  ctx.pages.pricing.revision='P2'
  ctx.revoke.abort()
  ctx.loads.length=0
  const restored=ctx.open()
  assert.deepEqual(await restored.receipt!(),{state:'review',requestId})
  assert.deepEqual(ctx.loads,[])
  assert.equal((await restored.cancel!(requestId)).state,'lookup')
  assert.notEqual((await restored.inspect()).state,'approved')
  ctx.permission.grant.abort()
  assert.equal((await ctx.open().receipt!()).state,'lookup')
  assert.deepEqual(ctx.saved.rows,original)
  assert.deepEqual([ctx.saved.saves,ctx.saved.cancels],[1,0])
})

test('a different active inspection, buyer or recovery ticket cannot stand in for the lost receipt',async()=>{
  const ctx=custody(),purchase=await prepared(ctx)
  ctx.saved.loseReply=true
  assert.equal((await purchase.accept()).state,'lookup')
  const other=custody()
  other.inspection.inspectionEdition=other.proof.inspectionEdition=other.key.inspectionEdition='I2'
  const later=await (await prepared(other)).accept()
  assert.equal(later.state,'review')
  const previous=ctx.saved.rows
  ctx.saved.rows=other.saved.rows
  ctx.key.inspectionEdition='I2'
  assert.equal((await ctx.open().receipt!()).state,'lookup')
  ctx.saved.rows=previous
  ctx.key.inspectionEdition='I1'
  ctx.sources.recovery={...ctx.permission.read,permit:other.permission.read.permit}
  assert.equal((await ctx.open().receipt!()).state,'lookup')
  ctx.sources.recovery=undefined
  assert.equal((await ctx.open().receipt!()).state,'lookup')
  ctx.sources.recovery=ctx.permission.read
  ctx.state.login=clientId
  assert.equal((await ctx.open().receipt!()).state,'lookup')
})

test('a missing proof, another issuer, unconfirmed rights or revocation before commit cannot create a receipt',async()=>{
  for(const change of [
    ({saved})=>saved.missing=true,({saved})=>saved.unknown=true,
    ({key})=>key.issuerId='incorrect store',({key})=>key.inspectionEdition='other edition',
    ({proof})=>proof.issuerId='another',({proof})=>proof.dealId=clientId,
    ({proof})=>proof.design.revision='D2',({proof})=>proof.materialRevision='M2',
    ({proof})=>proof.inspectionEdition='I2',({state})=>state.login=clientId,
    ({pages})=>pages.rights.status='withdrawn',({revoke})=>revoke.abort(),
    ({saved})=>saved.revokeOnSave=true,
  ] satisfies ((ctx:ReturnType<typeof custody>)=>unknown)[]){
    const ctx=custody(),purchase=await prepared(ctx)
    change(ctx)
    assert.notEqual((await purchase.accept()).state,'review')
    assert.deepEqual(ctx.saved.rows,[])
    assert.equal(ctx.saved.saves,ctx.saved.revokeOnSave?1:0)
  }
})

test('再比較で同額の条件を読んでも、選択時の利用権失効や本人変更で旧確認は使えない',async()=>{
  const input={item:0,planId:null,payment:'transfer',months:2,usage:null} as const
  const ctx=custody(),grant=new AbortController()
  ctx.pages.rights.invalidated=grant.signal
  const purchase=await prepared(ctx)
  ctx.pages.rights.invalidated=new AbortController().signal
  assert.equal((await purchase.port.compare(input)).state,'comparison')
  grant.abort()
  assert.notEqual((await purchase.accept()).state,'review')
  assert.equal(ctx.saved.saves,0)

  const other=custody(),original=await prepared(other)
  other.state.login=clientId
  assert.equal((await original.port.compare(input)).state,'blocked')
  other.state.login=actorId
  assert.equal((await original.accept()).state,'held')
  assert.equal(other.saved.saves,0)
})

test('same amount under a later inspection requires fresh confirmation and cannot recover an old receipt',async()=>{
  const ctx=custody(),old=await prepared(ctx)
  ctx.key.inspectionEdition=ctx.proof.inspectionEdition=ctx.inspection.inspectionEdition='I2'
  assert.notEqual((await old.accept()).state,'review')
  const current=await prepared(ctx)
  assert.notEqual(current.version,old.version)
  assert.equal((await current.port.accept!(old.version)).state,'held')
  const receipt=await current.accept()
  assert.equal(receipt.state,'review')
  assert.deepEqual(await ctx.open().receipt!(),receipt)
  const before=structuredClone(ctx.saved.rows)
  ctx.key.inspectionEdition=ctx.proof.inspectionEdition=ctx.inspection.inspectionEdition='I3'
  assert.equal((await ctx.open().receipt!()).state,'lookup')
  assert.equal((await ctx.open().cancel!(receipt.requestId)).state,'lookup')
  assert.deepEqual(ctx.saved.rows,before)
  assert.deepEqual([ctx.saved.saves,ctx.saved.cancels],[1,0])
})

test('顧客本人の初回入口で工場回答を再照合し、応答不明後に元票で照会・取消する',async()=>{
  const ctx=reviewedProof()
  const {pages,sources,proof}=ctx
  const approval=pages.purchase.rows[0].review!.approval!
  const {product,factory,price}=approval.adopted[0]
  const factoryReviewId=crypto.randomUUID()
  const publishers={factory:'synthetic-publisher-factory',delivery:'synthetic-publisher-delivery',
    quotation:'synthetic-publisher-sale'}
  Object.assign(approval,{publishers})
  Object.assign(approval.editions,{factory:'F1',quotation:'S1'})
  Object.assign(price,{factoryReviewId,minimumUnits:100})
  Object.assign(pages.pricing.rows[0].price,{factoryReviewId,minimumUnits:100})
  const offer=structuredClone({product,packing:factory.packing,price:pages.pricing.rows[0].price})
  const supply={factoryId:factory.factoryId,factoryReviewId}
  const released={factoryReviewId,minimumUnits:100,...structuredClone({product,factory}),
    proof:{...proof,factoryCheckedOn:'2027-01-05'}}
  const shipping={...supply,issuerId:publishers.delivery}
  Object.assign(pages.delivery,{origin:shipping})
  const answer={...pages.pricing,revision:'F1',origin:{...supply,issuerId:publishers.factory},
    rows:[{factoryId:factory.factoryId,offer}]}
  // Independent selling-price projection, not calculated from the approval.
  const listed:InitialCustomerQuotation={
    deal_id:dealId,id:'10000000-0000-4000-8000-000000000020',factory_id:'10000000-0000-4000-8000-000000000509',
    spec_revision:'10000000-0000-4000-8000-000000000006',price_revision:'10000000-0000-4000-8000-000000000010',
    quantity:100,quantity_unit:'個',moq:100,selling_price_jpy:25.33,total_billing_jpy:2533,total_billing_tax_jpy:2787,
  }
  const quoteSignal=new AbortController()
  const sale={issuerId:'synthetic-publisher-sale',revision:'S1',status:'approved' as const,validFrom:exerciseNow,
    validUntil:new Date(Date.parse(exerciseNow)+60_000).toISOString()}
  let quotations:InitialCustomerQuotation[]|null=[listed],quotedCompany:string=clientId
  const sign=()=>initialDecisionDigest(pages.purchase.revision,pages.purchase.rows[0])
  const retained=await sign()
  let decisionDigest=retained
  const identity={...ctx.key,actorId,clientId,dealId}
  let saved:InitialConfirmation|null=null,original:InitialReceiptTicket|undefined
  let fault:'factory'|'reply'|null=null,rollbacks=0,discarded=0
  const writes:string[]=[],commits:string[]=[]
  let profileVersion='1',companyVersion='2'
  let beforeCommit=()=>{},afterStage=()=>{},afterRead=()=>{},afterLock=()=>{}
  let releaseAvailable=true,permissionAvailable=true
  const permission=readPermission(()=>original,async()=>assert.fail('use the private issuer'))
  let issue=new AbortController()
  function connect(now=sources.now){
    // Synthetic host and issuer only. Keep the original ticket separately
    // from the current purchase decision, even after losing the reply.
    let staged:InitialConfirmation|null=null,open=false,changed=false
    const session:BuyerConnection={
      now,invalidated:new AbortController().signal,
      async begin(){assert.ok(!open);open=true;changed=false;staged=structuredClone(saved)},
      async query<T>(sql:string,params?:unknown[]){
        assert.ok(open)
        const row=(value:unknown)=>({rows:[structuredClone(value) as T]})
        if(sql===buyerSessionSql)return row({...buyer,profileVersion,backend:5,started:exerciseNow})
        if(sql===initialBuyerLockSql){
          assert.deepEqual(params,[actorId,clientId])
          afterLock()
          return row({actorId,clientId,profileVersion,companyVersion})
        }
        if(sql===checkoutBuyerSql){
          assert.deepEqual(params,[dealId,clientId,actorId])
          return row(ctx.state.buyer)
        }
        assert.equal(sql,initialConfirmationSql)
        const [key,action,expected,next]=params!
        assert.deepEqual(key,identity)
        if(action==='save'||action==='cancel'){
          assert.deepEqual(expected,staged)
          assert.ok(!changed&&next)
          changed=true
          staged=structuredClone(next as InitialConfirmation)
          writes.push(action)
          afterStage()
          if(fault==='factory')Object.assign(answer.rows[0].offer.price.tiers[0],{netJpy:1})
        }else if(action==='receipt')assert.deepEqual(expected,original)
        else assert.equal(action,'read')
        return row({record:{...identity,confirmation:staged}})
      },
      async commitInitial(verify){
        assert.ok(changed)
        await Promise.resolve()
        beforeCommit()
        verify()
        await this.commit()
      },
      async commit(){
        assert.ok(open)
        open=false
        saved=staged
        if(changed&&saved)commits.push(saved.issued.status)
        if(changed&&saved&&!original)original=receiptTicket(saved)
        if(!changed)afterRead()
        if(changed&&fault==='reply')throw Error('synthetic reply lost')
      },
      async rollback(){open=false;rollbacks++},
      discard(){discarded++},
    }
    const shared=bindBuyerSession({...ctx.db,from:()=>assert.fail('unexpected table read')},session)
    const authority:InitialPublicationAuthority={
      async issuance(sql,owner,id){
        assert.ok(shared.owns(sql))
        assert.deepEqual([owner,id],[buyer,dealId])
        if(!permissionAvailable)return null
        return {key:identity,invalidated:issue.signal,purpose:'initial-confirmation',validUntil,decisionDigest}
      },
      async release(sql,owner,id,selected){
        assert.ok(shared.owns(sql))
        assert.deepEqual([owner,id],[buyer,dealId])
        const {quoteId,quantity}=price.tiers[0]
        assert.deepEqual(selected,{factoryId:factory.factoryId,factoryReviewId,quoteId,priceRevision:price.priceRevision,quantity})
        assert.ok(Object.isFrozen(selected))
        return releaseAvailable?released:null
      },
      original(sql,owner,id){assert.ok(shared.owns(sql));return permission.read.original(sql,owner,id)},
      permit(sql,owner,id){assert.ok(shared.owns(sql));return permission.read.permit(sql,owner,id)},
    }
    const records:InitialCheckoutSources={...sources,async quotation(sql,owner,id){
      assert.ok(shared.owns(sql))
      assert.deepEqual([owner,id],[buyer,dealId])
      return quotations&&{...sale,complete:true,clientId:quotedCompany,rows:structuredClone(quotations),invalidated:quoteSignal.signal}
    },async factory(sql){
      assert.ok(shared.owns(sql))
      return answer
    }}
    return (actor:string=actorId,company:string=clientId,issuer:InitialPublicationAuthority|null=authority)=>
      shared.initial(dealId,actor,company,records,issuer)
  }
  const open=connect()
  assert.equal((await open(clientId).inspect()).state,'blocked')
  assert.equal((await open(actorId,actorId).inspect()).state,'blocked')
  assert.equal(ctx.loads.length,0)
  const preview=open(actorId,clientId,null)
  assert.deepEqual(Object.keys(preview).sort(),['compare','inspect','prepare'])
  function unpriced(result:{state:string}){
    assert.equal(result.state,'quote')
    assert.doesNotMatch(JSON.stringify(result),/items|goods|totalJpy|canAccept|fingerprint/)
  }
  unpriced(await preview.inspect())
  unpriced(await preview.prepare(picks,'transfer'))
  assert.deepEqual(ctx.loads,['purchase'])
  assert.equal((await open(clientId,clientId,null).inspect()).state,'blocked')
  permissionAvailable=false
  assert.equal((await open().inspect()).state,'blocked')
  permissionAvailable=true
  releaseAvailable=false
  unpriced(await open().inspect())
  releaseAvailable=true
  for(const kind of ['pricing','rights','delivery'] as const){
    const original=sources[kind]
    sources[kind]=async()=>null
    unpriced(await connect()().inspect())
    sources[kind]=async()=>{throw Error('source offline')}
    assert.equal((await connect()().inspect()).state,'blocked')
    Object.assign(sources,{[kind]:original})
    const port=open()
    assert.equal((await port.inspect()).state,'approved')
    const page=pages[kind],rows=page.rows
    page.rows=[]
    unpriced(await port.prepare(picks,'transfer'))
    unpriced(await open().inspect())
    const assignment=page.subject.assignment
    page.subject.assignment={...assignment,dealId:clientId}
    assert.equal((await open().inspect()).state,'blocked')
    page.subject.assignment=assignment
    Object.assign(page,{rows})
  }
  for(const change of [{price_revision:crypto.randomUUID()},{quantity_unit:'kg'},{moq:50},{selling_price_jpy:25.34},
    {total_billing_jpy:2532},{total_billing_tax_jpy:2788},{factory_unit_price_usd:0.2}]){
    quotations=[{...listed,...change}]
    assert.equal((await open().inspect()).state,'quote')
  }
  quotations=null
  assert.equal((await open().inspect()).state,'quote')
  unpriced(await preview.inspect())
  quotations=[listed,listed]
  assert.equal((await open().inspect()).state,'quote')
  quotations=[listed]
  quotedCompany=actorId
  assert.equal((await open().inspect()).state,'blocked')
  quotedCompany=clientId
  quotations=[{...listed,deal_id:clientId}]
  assert.equal((await open().inspect()).state,'blocked')
  quotations=[listed]
  for(const change of [{revision:'S2'},{status:'pending'},{status:'withdrawn'},
    {validFrom:validUntil},{validUntil:exerciseNow}]){
    const before={...sale}
    Object.assign(sale,change)
    assert.equal((await open().inspect()).state,'quote')
    Object.assign(sale,before)
  }
  // The issuer's retained decision must identify the actual source of both
  // records. Equal money and a reused edition number are insufficient.
  for(const [record,change] of [[sale,{issuerId:publishers.factory}],[sale,{issuerId:undefined}],
    [shipping,{issuerId:'other'}],[answer.origin,{factoryId:'other'}],[answer.origin,{issuerId:'other'}],
    [answer.subject,{assignment:{...answer.subject.assignment,clientId:actorId}}],
    [released.proof,{buyer:{...buyer,actorId:clientId}}]] as const){
    const before={...record}
    Object.assign(record,change)
    assert.equal((await open().inspect()).state,'blocked')
    Object.assign(record,before)
  }
  for(const [record,change] of [[released,{factoryReviewId:crypto.randomUUID()}],[released,{minimumUnits:50}],
    [shipping,{factoryReviewId:crypto.randomUUID()}],
    [answer,{revision:'F2'}],[pages.delivery,{status:'pending'}],[pages.delivery,{revision:'D2'}]] as const){
    const before={...record}
    Object.assign(record,change)
    assert.equal((await open().inspect()).state,'quote')
    Object.assign(record,before)
  }
  // The current buyer may ask for another quote. No other assignment may
  // observe the reviewed product, shipment or price from this checkout.
  const destination=pages.delivery.rows[0].terms
  for(const [row,patch] of [[destination,{addressId:'other-destination'}],
    [destination,{deliveryPriceRevision:crypto.randomUUID()}],[pages.adoption,{revision:'A2'}],
    [pages.adoption,{status:'pending'}],[pages.adoption.rows[0].factory,{factoryId:crypto.randomUUID()}]] as const){
    const port=open()
    assert.equal((await port.inspect()).state,'approved')
    const original={...row}
    Object.assign(row,patch)
    const retry=await port.prepare(picks,'transfer')
    assert.equal(retry.state,'quote')
    assert.doesNotMatch(JSON.stringify(retry),/addressId|factoryId|totalJpy|fingerprint/)
    assert.equal((await open().inspect()).state,'quote')
    Object.assign(row,original)
  }
  for(const change of [{factoryCheckedOn:undefined},{factoryCheckedOn:'2027-01-04'},{validUntil:exerciseNow}]){
    const before={...released.proof}
    Object.assign(released.proof,change)
    assert.equal((await open().inspect()).state,'quote')
    Object.assign(released.proof,before)
  }
  const issuer=publishers.delivery
  publishers.delivery=shipping.issuerId='synthetic-publisher-other'
  assert.equal((await open().inspect()).state,'blocked')
  publishers.delivery=shipping.issuerId=issuer
  assert.deepEqual(writes,[])
  // Measure failures during writes separately from denied reads above.
  rollbacks=0
  const initial=structuredClone(answer)
  fault='factory'
  const failed=await prepared({...ctx,open})
  assert.notEqual((await failed.accept()).state,'review')
  assert.deepEqual([rollbacks,saved,writes],[1,null,['save']])
  answer.rows=initial.rows
  fault=null
  // A fresh provider object replaces the price without notifying the old
  // one. The independent reread must still reject this staged confirmation.
  const pricing=pages.pricing
  afterStage=()=>{pages.pricing={...pricing,revision:'P2'}}
  const repriced=await prepared({...ctx,open})
  assert.notEqual((await repriced.accept()).state,'review')
  assert.deepEqual([rollbacks,saved],[2,null])
  pages.pricing=pricing
  const delivery=pages.delivery
  afterStage=()=>{pages.delivery=Object.assign({...delivery},{origin:{...shipping,issuerId:'other'}})}
  const rerouted=await prepared({...ctx,open})
  assert.notEqual((await rerouted.accept()).state,'review')
  assert.deepEqual([rollbacks,saved],[3,null])
  pages.delivery=delivery
  afterStage=()=>{}
  // Revoke after the last asynchronous read, inside the host's final wait.
  const withdrawn=await prepared({...ctx,open})
  beforeCommit=()=>issue.abort()
  assert.notEqual((await withdrawn.accept()).state,'review')
  assert.deepEqual([rollbacks,saved],[4,null])
  beforeCommit=()=>{}
  issue=new AbortController()
  afterStage=()=>{quotations=[{...listed,price_revision:crypto.randomUUID()}]}
  const changedQuote=await prepared({...ctx,open})
  assert.notEqual((await changedQuote.accept()).state,'review')
  assert.deepEqual([rollbacks,saved],[5,null])
  quotations=[listed]
  afterStage=()=>{}
  for(const page of [pages.delivery,pages.adoption]){
    const owner=page.subject.assignment
    page.subject.assignment={...owner,clientId:dealId}
    assert.equal((await open().inspect()).state,'blocked')
    page.subject.assignment=owner
  }
  const replaced=await prepared({...ctx,open})
  companyVersion='3'
  assert.notEqual((await replaced.accept()).state,'review')
  assert.deepEqual(commits,[])
  // All source deadlines still span midnight in Japan. A changed day
  // before staging must prevent the write, and at commit must roll it back.
  const midnight=Date.parse('2027-01-06T00:00:00+09:00')
  const originalEnd=sale.validUntil
  sale.validUntil=validUntil
  for(const point of ['lock','commit']){
    let wall=midnight-1
    const next=connect(()=>wall)
    const attempt=await prepared({...ctx,open:next})
    const cross=()=>{wall=midnight}
    if(point==='lock')afterLock=cross
    else beforeCommit=cross
    const previous:number=writes.length
    assert.notEqual((await attempt.accept()).state,'review')
    assert.equal(wall,midnight)
    assert.equal(writes.length-previous,point==='lock'?0:1)
    assert.deepEqual([commits,saved],[[],null])
    afterLock=beforeCommit=()=>{}
    assert.equal((await next().inspect()).state,'quote')
  }
  sale.validUntil=originalEnd
  const competing=await prepared({...ctx,open:connect()})
  fault='reply'
  const a=await prepared({...ctx,open})
  assert.equal((await a.accept()).state,'lookup')
  assert.equal((await a.accept()).state,'lookup')
  assert.equal((await open().receipt!()).state,'lookup')
  assert.equal(discarded,1)
  assert.ok(original)
  fault=null
  assert.notEqual((await competing.accept()).state,'review')
  assert.deepEqual(commits,['accepted'])
  const again=connect()
  const receipt={state:'review',requestId:original.requestId}
  ctx.loads.length=0
  assert.deepEqual(await again().receipt!(),receipt)
  assert.deepEqual(await connect(()=>midnight)().receipt!(),receipt)
  assert.deepEqual(ctx.loads,[])
  // The ticket and amount stay the same. Replacing either independent
  // publication during the lookup still withholds the status.
  const {original:readOriginal,permit:readGrant}=permission.read
  let originals=0,permits=0
  permission.read.original=async(...args)=>{
    const origin=await readOriginal(...args)
    return origin&&{...origin,revision:'ticket-'+(++originals)}
  }
  assert.deepEqual(await again().receipt!(),{state:'lookup'})
  assert.equal(originals,2)
  permission.read.original=readOriginal
  permission.read.permit=async(...args)=>{
    const grant=await readGrant(...args)
    return grant&&{...grant,revision:'lookup-'+(++permits)}
  }
  assert.deepEqual(await again().receipt!(),{state:'lookup'})
  assert.equal(permits,2)
  const otherSignal=new AbortController()
  permission.read.permit=async(...args)=>{
    const grant=await readGrant(...args)
    return grant&&{...grant,invalidated:++permits%2?grant.invalidated:otherSignal.signal}
  }
  assert.deepEqual(await again().receipt!(),{state:'lookup'})
  const unversioned=permission.read.permit
  permission.read.permit=async(...args)=>{
    const grant=await unversioned(...args)
    return grant&&{...grant,revision:'lookup-fixed'}
  }
  assert.deepEqual(await again().receipt!(),receipt)
  afterRead=()=>otherSignal.abort()
  assert.deepEqual(await again().receipt!(),{state:'lookup'})
  assert.equal(otherSignal.signal.aborted,true)
  afterRead=()=>{}
  permission.read.permit=readGrant
  assert.deepEqual(await again().receipt!(),receipt)
  assert.deepEqual(commits,['accepted'])
  assert.deepEqual(ctx.loads,[])
  quotations=null
  assert.equal((await again().cancel!(receipt.requestId)).state,'lookup')
  assert.deepEqual(await connect()().receipt!(),receipt)
  quotations=[listed]
  // A new selling-price issue cannot cancel a receipt for the previous
  // edition, even when the approved amount and factory are unchanged.
  sale.revision='S2'
  Object.assign(approval.editions,{quotation:'S2'})
  decisionDigest=await sign()
  assert.equal((await again().cancel!(receipt.requestId)).state,'lookup')
  assert.deepEqual(await connect()().receipt!(),receipt)
  assert.deepEqual(commits,['accepted'])
  sale.revision='S1'
  Object.assign(approval.editions,{quotation:'S1'})
  decisionDigest=retained
  // Advance only this synthetic connection's monotonic clock.
  let instant=sources.now()
  const expiring=connect(()=>instant)
  beforeCommit=()=>{instant=Date.parse(sale.validUntil)}
  assert.equal((await expiring().cancel!(receipt.requestId)).state,'lookup')
  assert.deepEqual(commits,['accepted'])
  beforeCommit=()=>{}
  assert.deepEqual(await expiring().receipt!(),receipt)
  // Even a genuine new approval for another delivery issuer cannot cancel
  // the old receipt. Its independent, original read permission still works.
  publishers.delivery=shipping.issuerId='synthetic-publisher-other'
  decisionDigest=await sign()
  assert.equal((await again().cancel!(receipt.requestId)).state,'lookup')
  assert.deepEqual(await connect()().receipt!(),receipt)
  assert.deepEqual(commits,['accepted'])
  publishers.delivery=shipping.issuerId=issuer
  decisionDigest=retained
  assert.equal((await again().cancel!(crypto.randomUUID())).state,'lookup')
  profileVersion='7'
  assert.equal((await connect()().cancel!(receipt.requestId)).state,'lookup')
  assert.deepEqual(await connect()().receipt!(),receipt)
  profileVersion='1'
  beforeCommit=()=>{pages.purchase.revision='B2'}
  assert.equal((await again().cancel!(receipt.requestId)).state,'lookup')
  assert.deepEqual(commits,['accepted'])
  assert.deepEqual(await connect()().receipt!(),receipt)
  pages.purchase.revision='B1'
  beforeCommit=()=>{}
  const cancelled={...receipt,state:'cancelled'}
  assert.deepEqual(await again().cancel!(receipt.requestId),cancelled)
  issue.abort()
  pages.rights.status='withdrawn'
  assert.deepEqual(await connect()().receipt!(),cancelled)
  assert.deepEqual(await connect(()=>midnight)().receipt!(),cancelled)
  assert.equal((await connect()().cancel!(receipt.requestId)).state,'lookup')
  permission.grant.abort()
  assert.equal((await connect()().receipt!()).state,'lookup')
  assert.deepEqual(commits,['accepted','cancelled'])
  assert.deepEqual(writes,['save','save','save','save','save','save','save','cancel','cancel','cancel'])
})

// Independent provider contract, in-memory SQL only. The provider already
// has the inspection; checkout can neither create it nor select its version.
const lock:InitialIssuer['lock']=(sql,owner,id)=>sql.query<InitialIssuerRecord>(
  'select * from exercise_inspection where "actorId"=$1 and "clientId"=$2 and "dealId"=$3 for update',
  [owner.actorId,owner.clientId,id])
const replace:InitialIssuer['replace']=(sql,before,next)=>sql.query<InitialIssuerRecord>(`
  update exercise_inspection set confirmation=$7::jsonb
    where "actorId"=$1 and "clientId"=$2 and "dealId"=$3 and "issuerId"=$4 and "inspectionEdition"=$5
      and confirmation is not distinct from $6::jsonb
      and ((confirmation is null and $7::jsonb#>>'{issued,status}'='accepted') or
        (confirmation#>>'{issued,status}'='accepted' and
         $7::jsonb=jsonb_set(confirmation,'{issued,status}','"cancelled"')))
    returning *`,[before.actorId,before.clientId,before.dealId,before.issuerId,before.inspectionEdition,
      before.confirmation,next])

function issuerSession(db:PGlite,ticket?:InitialReceiptTicket){
  const ctx=reviewedProof()
  const {sources,proof,revoke}=ctx
  const original=sources.ownerDb
  const fault={rollback:false,loseReply:false}
  sources.ownerDb=async(owner,run,validate)=>{
    // Only the pre-existing mock #9 session handles buyer visibility.
    // All provider commands on the supplied SQL handle share a single tx.
    const result=await db.transaction(tx=>original(owner,session=>run({
      query:<T>(text:string,values?:unknown[])=>text===checkoutBuyerSql?
        session.query<T>(text,values):tx.query<T>(text,values),
    }),()=>{
      if(fault.rollback)revoke.abort()
      validate()
    }))
    if(fault.loseReply)throw Error('synthetic acknowledgement lost after commit')
    return result
  }
  sources.custody=createCheckoutCustody({proof:async()=>proof,lock,replace})
  sources.recovery=readPermission(()=>ticket,async sql=>{
    const {rows}=await lock(sql,buyer,dealId)
    return {count:rows.length,rows}
  }).read
  return {...ctx,fault}
}

test('issuer SQL survives reopening with one paired confirmation, then only its exact cancellation',async t=>{
  let db=new PGlite()
  t.after(()=>db.close())
  const reopen=async(ticket:InitialReceiptTicket)=>{
    const image=await db.dumpDataDir('none')
    await db.close()
    db=new PGlite({loadDataDir:image})
    return issuerSession(db,ticket)
  }
  await db.exec(`create table exercise_inspection (
    "issuerId" text not null, "inspectionEdition" text not null,
    "actorId" uuid not null, "clientId" uuid not null, "dealId" uuid not null,
    confirmation jsonb, primary key ("issuerId","inspectionEdition")
  )`)
  const first=issuerSession(db)
  assert.equal((await first.open().inspect()).state,'blocked')
  const insert='insert into exercise_inspection values ($1,$2,$3,$4,$5,null)'
  const values=['initial-issuer','I1',actorId,clientId,dealId]
  await db.query(insert,values)
  await assert.rejects(db.query(insert,values),{code:'23505'})
  const current=async()=>{
    const {rows}=await lock(db,buyer,dealId)
    assert.equal(rows.length,1)
    return rows[0]
  }
  const empty=await current()
  const rollback=await prepared(first)
  first.fault.rollback=true
  assert.equal((await rollback.accept()).state,'lookup')
  assert.deepEqual(await current(),empty)

  const retry=issuerSession(db),other=await prepared(issuerSession(db))
  const a=await prepared(retry)
  retry.fault.loseReply=true
  assert.equal((await a.accept()).state,'lookup')
  const accepted=await current()
  const pair=accepted.confirmation!
  assert.equal(pair.issued.status,'accepted')
  assert.equal(pair.draft.requestId,pair.issued.requestId)
  assert.notEqual((await other.accept()).state,'review')
  assert.deepEqual((await replace(db,empty,pair)).rows,[])
  assert.deepEqual(await current(),accepted)

  const ticket=receiptTicket(pair)
  const fresh=await reopen(ticket)
  const recovered=await fresh.open().receipt!()
  assert.deepEqual(recovered,{state:'review',requestId:pair.issued.requestId})
  assert.equal((await fresh.open().cancel!(crypto.randomUUID())).state,'lookup')
  assert.deepEqual(await current(),accepted)
  fresh.fault.loseReply=true
  assert.equal((await fresh.open().cancel!(pair.issued.requestId)).state,'lookup')
  const cancelled={...pair,issued:{...pair.issued,status:'cancelled' as const}}
  const after=await reopen(ticket)
  assert.deepEqual(await after.open().receipt!(),{state:'cancelled',requestId:pair.issued.requestId})
  assert.notEqual((await after.open().inspect()).state,'approved')
  assert.deepEqual((await replace(db,accepted,cancelled)).rows,[])
  assert.deepEqual((await replace(db,empty,pair)).rows,[])
  assert.deepEqual(await current(),{...accepted,confirmation:cancelled})
})

test('shared buyer connection rolls back changed company and lost replies only reopen the original ticket',async t=>{
  const pg=new PGlite()
  t.after(()=>pg.close())
  await pg.exec(`
    create schema auth;
    create function auth.uid() returns uuid language sql as $$select '${actorId}'::uuid$$;
    create table profiles(id uuid primary key, client_id uuid, role text);
    insert into profiles values ('${actorId}','${clientId}','client');
    create function my_client_id() returns uuid language sql as $$select client_id from profiles where id=auth.uid()$$;
    create table deals(id uuid,client_id uuid,archived_at timestamptz,simple_status text,updated_at timestamptz);
    insert into deals values ('${dealId}','${clientId}',null,'quoting','${exerciseNow}');
    create table exercise_inspection (
      "issuerId" text, "inspectionEdition" text, "actorId" uuid, "clientId" uuid, "dealId" uuid,
      confirmation jsonb, primary key ("issuerId","inspectionEdition"));
    insert into exercise_inspection values ('initial-issuer','I1','${actorId}','${clientId}','${dealId}',null);
  `)
  const ctx=reviewedProof()
  const {dealUpdatedAt}=(await pg.query<{dealUpdatedAt:string}>(checkoutBuyerSql,[dealId,clientId,actorId])).rows[0]
  Object.assign(ctx.pages.purchase.rows[0],{dealUpdatedAt})
  for(const page of Object.values(ctx.pages))Object.assign(page.subject,{dealUpdatedAt})
  let changed=false,discarded=0,rollbacks=0,writes=0,attempt:InitialReceiptTicket|undefined
  let fault:'company'|'login'|'reply'|null=null
  function connect(){
    const connection:BuyerConnection={
      now:ctx.sources.now,invalidated:new AbortController().signal,
      async begin(){await pg.query('begin');changed=false},
      async query<T>(text:string,params?:unknown[]){
        if(changed&&text===buyerSessionSql&&fault==='company')await pg.query('update profiles set client_id=null')
        return pg.query<T>(text,params)
      },
      async commit(){
        await pg.query('commit')
        if(changed&&fault==='reply')throw Error('lost acknowledgement')
      },
      async rollback(){await pg.query('rollback');rollbacks++},
      discard(){discarded++},
    }
    const shared=bindBuyerSession({...ctx.db,from:()=>{throw Error('unexpected table read')}},connection)
    const custody=createCheckoutCustody({
      proof:async()=>ctx.proof,
      lock(sql,scope,id){assert.ok(shared.owns(sql));return lock(pg,scope,id)},
      replace(sql,before,next){
        assert.ok(shared.owns(sql))
        writes++
        changed=true
        attempt=receiptTicket(next)
        if(fault==='login')ctx.state.login=clientId
        return replace(pg,before,next)
      },
    })
    const recovery=readPermission(()=>attempt,async sql=>{
      assert.ok(shared.owns(sql))
      const {rows}=await lock(pg,buyer,dealId)
      return {count:rows.length,rows}
    }).read
    return ()=>shared.checkout(dealId,{...ctx.sources,custody,recovery})
  }
  const open=connect()
  for(const failure of ['company','login'] as const){
    fault=failure
    const a=await prepared({...ctx,open})
    assert.notEqual((await a.accept()).state,'review')
    ctx.state.login=actorId
    assert.equal((await lock(pg,buyer,dealId)).rows[0].confirmation,null)
  }
  assert.equal(rollbacks,2)
  fault='reply'
  const a=await prepared({...ctx,open})
  assert.equal((await a.accept()).state,'lookup')
  assert.equal((await a.accept()).state,'lookup')
  assert.equal((await open().receipt!()).state,'lookup')
  assert.deepEqual([writes,rollbacks,discarded],[3,2,1])
  const original=(await lock(pg,buyer,dealId)).rows[0].confirmation!
  assert.deepEqual(await connect()().receipt!(),{state:'review',requestId:original.issued.requestId})
})
