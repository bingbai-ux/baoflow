import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { CheckoutSession } from '../src/lib/commerce/customer-checkout'
import { readUsageStatement, type UsageOriginals, type UsageCommand } from '../src/lib/commerce/usage'
import { bindBuyerUsage, createBuyerUsageAction, readIssuedUsage, type UsageIssuer } from '../src/lib/commerce/usage-owner'
import { sampleUsageContext } from './fixtures/commerce-usage'
import { comparePurchase } from '../src/lib/commerce/purchase-comparison'
import { storageShop } from './fixtures/commerce-storage'

function fixture(){
  const {scope,offer,permission:issued,nowMs}=sampleUsageContext()
  const permission={...issued}
  assert.ok(offer.packing)
  const master={
    product:{...offer.product,basis:{kind:'approved' as const,reference:'test-product'}},
    packing:{...offer.packing,basis:{kind:'approved' as const,reference:'test-packing'}},
  }
  const state={actor:scope.actorId,lost:false,stop:false,saves:0}
  const db={
    auth:{async getUser(){return {data:{user:{id:state.actor}},error:null}}},
    rpc(name:string){
      assert.equal(name,'phase1_customer_workspace')
      const page=[{section:'account',id:'account',company_id:scope.clientId,ordinal:0,payload:{
        id:scope.actorId,profileId:scope.actorId,role:'client',company:'合成法人',orders:[],dateMode:'inline',dates:{}}}]
      return {order(){return this},range(){return {data:page,count:1,error:null}}}
    },
  } as unknown as CheckoutSession
  const {evidenceId,consentId,consentRevision}=permission
  const expected={evidenceId,consentId,consentRevision,revision:0}
  type Row=NonNullable<Awaited<ReturnType<UsageOriginals['declaration']>>>['record']
  let row:Row={scope,master,available:true,expected,current:null}
  const grant=new AbortController()
  let edition=new AbortController()
  const originals:UsageOriginals={
    nowMs:()=>nowMs,permission:async()=>({record:permission,invalidated:grant.signal}),
    declaration:async()=>({record:row,invalidated:edition.signal}),
  }
  const issuer:UsageIssuer={async transact(key,run,validate){
    assert.equal(key.actorId,scope.actorId)
    let staged=row
    const next=new AbortController()
    await run({...originals,owner:scope,master,invalidated:new AbortController().signal,
      declaration:async()=>({record:staged,invalidated:staged===row?edition.signal:next.signal}),
      async save(version,change){
        assert.deepEqual(version,row.expected)
        staged={...row,...change}
        return true
      }})
    if(state.stop)grant.abort()
    validate()
    if(staged!==row){
      state.saves++
      edition.abort()
      edition=next
      row=staged
      if(state.lost)throw Error('応答不明')
    }
  }}
  const read=()=>readUsageStatement(scope,master,originals)
  return {db,master,issuer,permission,scope,expected,state,read}
}

test('本人の任意申告は最新版だけを更新。応答不明は再照会し、訂正・撤回後の旧版を補充へ渡さない',async()=>{
  const {db,master,issuer,scope,expected,state,read}=fixture()
  const service=bindBuyerUsage(db,master,issuer)
  const supply=()=>readIssuedUsage(scope,master,issuer)
  assert.equal(await supply(),null)
  assert.equal(await readIssuedUsage(scope,master,null),null)
  const daily={kind:'share',agreed:true,usage:{period:'day',text:'10'}} as const
  const monthly={...daily,usage:{period:'month',text:'300'}} as const
  const held={state:'held'},recheck={state:'recheck'}
  assert.deepEqual(await service.read(),{state:'read',expected,current:null,available:true})
  assert.equal(await read(),null)
  state.actor=randomUUID()
  assert.deepEqual(await service.change(expected,daily),held)
  state.actor=scope.actorId
  assert.deepEqual(await service.change(expected,{...daily,agreed:false} as unknown as UsageCommand),held)
  assert.equal(state.saves,0)
  state.lost=true
  assert.deepEqual(await service.change(expected,daily),recheck)
  state.lost=false
  assert.deepEqual(await service.change(expected,daily),recheck)
  const latest=await service.read(),first=await read()
  assert.ok(latest.state==='read'&&latest.current?.revision===1&&first)
  assert.deepEqual(first.statement,latest.current)
  assert.deepEqual(await bindBuyerUsage(db,master,issuer).change(expected,daily),held)
  assert.equal(state.saves,1)
  const dailySource=await supply()
  assert.ok(dailySource)
  assert.deepEqual(dailySource.statement,latest.current)
  assert.equal(await readIssuedUsage({...scope,clientId:randomUUID()},master,issuer),null)
  assert.equal(await readIssuedUsage(scope,{...master,packing:{...master.packing,packingRevision:randomUUID()}},issuer),null)
  const revised=await service.change(latest.expected,monthly)
  assert.ok(revised.state==='read'&&revised.current?.quantity===300&&first.invalidated.aborted)
  const second=await read()
  assert.ok(second&&second.statement.revision===2&&dailySource.invalidated.aborted)
  const changed=await supply()
  assert.deepEqual(changed?.statement,second.statement)
  const removed=await service.change(revised.expected,{kind:'withdraw'})
  assert.ok(removed.state==='read'&&removed.current===null&&second.invalidated.aborted&&changed?.invalidated.aborted)
  assert.equal(await read(),null)
  assert.equal(await supply(),null)
  state.stop=true
  assert.deepEqual(await service.change(removed.expected,daily),recheck)
  assert.equal(state.saves,3)
  assert.equal(await read(),null)
})

test('本人表示は元の値・期間・単位と照合版だけ。会社の指定や同意・商品・梱包の差替えを確定しない',async()=>{
  const {db,master,issuer,scope,permission,state,read}=fixture()
  const catalog={offer:async()=>({...master,price:null})}
  const open=()=>createBuyerUsageAction(async()=>db,master.packing,catalog,issuer)
  const action=open(),held={state:'held'}
  const initial=await action({kind:'read'})
  assert.ok(initial.state==='read')
  assert.match(initial.version,/^[a-f0-9]{64}$/)
  assert.deepEqual(initial,{state:'read',version:initial.version,unit:master.product.unit,usage:null})
  const usage={period:'month',text:'1.000000'} as const
  const save={kind:'share',version:initial.version,agreed:true,usage} as const
  state.actor=randomUUID()
  assert.deepEqual(await action({kind:'read'}),held)
  state.actor=scope.actorId
  const mixed={...save,clientId:scope.clientId}
  assert.deepEqual(await action(mixed),held)
  assert.deepEqual(await action({...save,usage:{text:'0.03333333',period:'day'}}),held)
  permission.untilMs--
  assert.deepEqual(await action(save),held)
  permission.untilMs++
  const original=master.product.basis.reference
  master.product.basis.reference+='-2'
  assert.deepEqual(await action(save),held)
  master.product.basis.reference=original
  master.packing.unitsPerCarton++
  assert.deepEqual(await action(save),held)
  assert.equal(state.saves,0)
  const selected=await action({kind:'read'})
  assert.ok(selected.state==='read')
  state.lost=true
  const submitted={...save,version:selected.version}
  assert.deepEqual(await action(submitted),{state:'recheck'})
  state.lost=false
  const current=await open()({kind:'read'})
  assert.ok(current.state==='read')
  assert.deepEqual(current,{state:'read',version:current.version,unit:master.product.unit,usage})
  assert.notEqual(current.version,selected.version)
  assert.deepEqual(await open()(submitted),held)
  assert.equal(state.saves,1)
  const prior=await read()
  assert.ok(prior&&prior.statement.period==='month'&&prior.statement.quantity===1000000&&prior.statement.scale===1000000)
  // Only the buyer explicitly choosing the original input feeds comparison.
  // The replenishment permission is not itself a pricing or comparison grant.
  const shop=storageShop('m3')
  assert.ok(shop.offer.price)
  const comparisonShop={...shop,offer:{...master,price:{...shop.offer.price,basis:{kind:'approved' as const,reference:'test-price'}}},
    storage:{...shop.storage,kind:'issued-customer' as const,packing:master.packing}}
  const compare=(value:typeof current.usage|null)=>comparePurchase(comparisonShop,
    {item:0,months:3,usage:value,planId:'monthly-3',payment:'card'},null)
  assert.equal(compare(null)?.demand.required,null)
  const comparison=compare(current.usage)
  assert.equal(comparison?.demand.required,3)
  assert.ok(comparison?.rows.some(r=>r.state==='estimate'&&r.serviceNetJpy.storage===3499))
  const supplied=await readIssuedUsage(scope,master,issuer)
  assert.deepEqual(supplied?.statement,prior.statement)
  assert.equal(state.saves,1)
  const removed=await action({kind:'withdraw',version:current.version})
  assert.ok(removed.state==='read'&&removed.usage===null&&prior.invalidated.aborted&&supplied?.invalidated.aborted)
  assert.deepEqual(await open()({kind:'read'}),removed)
  assert.equal(await read(),null)
})
