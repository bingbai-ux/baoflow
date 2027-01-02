import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { CheckoutSession } from '../src/lib/commerce/customer-checkout'
import { bindBuyerSession } from '../src/lib/commerce/buyer-session'
import { readUsageStatement, type UsageOriginals, type UsageCommand } from '../src/lib/commerce/usage'
import { bindBuyerUsage, bindStockUsageAction, bindUsagePublication, createBuyerUsageAction, readIssuedUsage, type UsageIssuer } from '../src/lib/commerce/usage-owner'
import { sampleUsageContext } from './fixtures/commerce-usage'
import { comparePurchase } from '../src/lib/commerce/purchase-comparison'
import { storageShop } from './fixtures/commerce-storage'

function fixture(purchaseComparison?:'quantity-and-storage'){
  const {scope,offer,permission:issued,nowMs}=sampleUsageContext()
  const permission={...issued,...(purchaseComparison?{purchaseComparison}:{})}
  assert.ok(offer.packing)
  const master={
    product:{...offer.product,basis:{kind:'approved' as const,reference:'test-product'}},
    packing:{...offer.packing,basis:{kind:'approved' as const,reference:'test-packing'}},
  }
  const state={actor:scope.actorId,company:scope.clientId,lost:false,stop:false,saves:0,
    items:[] as {id:string;unit:string}[],beforeValidate:()=>{}}
  const db={
    auth:{async getUser(){return {data:{user:{id:state.actor}},error:null}}},
    rpc(name:string){
      assert.equal(name,'phase1_customer_workspace')
      const page=[{section:'account',id:'account',company_id:state.company,ordinal:0,payload:{
        id:scope.actorId,profileId:scope.actorId,role:'client',company:'合成法人',orders:[],dateMode:'inline',dates:{}}},
        ...state.items.map((item,i)=>({section:'stock',id:'stock:'+item.id,company_id:state.company,ordinal:i+1,
          payload:{...item,quantity_on_hand:777,reserved_quantity:0}}))]
      return {order(){return this},range(){return {data:page,count:page.length,error:null}}}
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
    state.beforeValidate()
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

test('見積が閉じた後も本人の在庫から申告の原入力を確認し、訂正・撤回を補充へ反映する',async()=>{
  const {db,master,scope,issuer,state}=fixture('quantity-and-storage')
  const publication=bindUsagePublication(issuer)!
  const id=randomUUID(),unit=master.product.unit
  state.items=[{id,unit}]
  const resolve=async()=>({scope,itemId:id,offer:{...master,price:null},invalidated:new AbortController().signal})
  const open=()=>bindStockUsageAction(async()=>db,scope,id,resolve,publication.declarations)!
  const supply=()=>publication.declaration(scope,master)
  const initial=await open()({kind:'read'})
  assert.ok(initial.state==='read'&&initial.usage===null)
  const usage={period:'month',text:'1.000000'} as const
  state.lost=true
  assert.deepEqual(await open()({kind:'share',version:initial.version,agreed:true,usage}),{state:'recheck'})
  state.lost=false
  const first=await open()({kind:'read'}),supplied=await supply()
  assert.ok(first.state==='read'&&supplied)
  assert.deepEqual(first,{state:'read',version:first.version,unit,usage})
  const correction={kind:'share',version:first.version,agreed:true,usage:{period:'day',text:'0.25'}} as const
  const revised=await open()(correction),latest=await supply()
  assert.ok(revised.state==='read'&&supplied.invalidated.aborted&&latest?.statement.revision===2)
  assert.deepEqual(revised.usage,correction.usage)
  assert.deepEqual(await open()(correction),{state:'held'})
  const removed=await open()({kind:'withdraw',version:revised.version})
  assert.ok(removed.state==='read'&&removed.usage===null&&latest.invalidated.aborted)
  assert.equal(await supply(),null)
  assert.equal(state.saves,3)
  assert.deepEqual(state.items,[{id,unit}])
})

test('補充だけに同意した旧申告は補充に残し、在庫本人は確認・撤回できるが両用途の保存はできない',async()=>{
  const {db,master,scope,issuer,expected,state}=fixture()
  const publication=bindUsagePublication(issuer)!
  const share={kind:'share',agreed:true,usage:{period:'day',text:'10'}} as const
  const prior=await bindBuyerUsage(db,master,publication.declarations).change(expected,share)
  assert.ok(prior.state==='read'&&prior.current)
  const stock=await publication.declaration(scope,master)
  assert.deepEqual(stock?.statement,prior.current)
  const itemId=randomUUID()
  state.items=[{id:itemId,unit:master.product.unit}]
  const resolve=async()=>({scope,itemId,offer:{...master,price:null},invalidated:new AbortController().signal})
  const action=bindStockUsageAction(async()=>db,scope,itemId,resolve,publication.declarations)!
  const view=await action({kind:'read'})
  assert.ok(view.state==='read'&&view.usage?.text==='10'&&view.replenishmentOnly)
  assert.deepEqual(await action({...share,version:view.version}),{state:'held'})
  assert.equal(state.saves,1)
  const withdrawn=await action({kind:'withdraw',version:view.version})
  assert.ok(withdrawn.state==='read'&&withdrawn.usage===null&&withdrawn.replenishmentOnly&&stock?.invalidated.aborted)
  assert.equal(await publication.declaration(scope,master),null)
})

test('在庫の本人・会社・一意な品目と単位を固定し、他の在庫の照合版や確定直前の任命失効を拒む',async()=>{
  const {db,master,scope,issuer,state}=fixture('quantity-and-storage')
  const id=randomUUID(),other=randomUUID(),unit=master.product.unit
  const assignment=new AbortController(),session=async()=>db
  const mapped={scope,itemId:id,offer:{...master,price:null},invalidated:assignment.signal}
  let calls=0
  const resolve=async()=>{calls++;return mapped}
  const read={kind:'read'} as const,held={state:'held'}
  assert.equal(bindStockUsageAction(session,scope,id,null,issuer),null)
  assert.equal(bindStockUsageAction(session,scope,id,resolve,null),null)
  const action=bindStockUsageAction(session,scope,id,resolve,issuer)!
  state.items=[{id:other,unit}]
  assert.deepEqual(await action(read),held)
  state.items=[{id,unit},{id,unit}]
  assert.deepEqual(await action(read),held)
  state.items=[{id,unit},{id:other,unit}]
  state.company=randomUUID()
  assert.deepEqual(await action(read),held)
  state.company=scope.clientId
  assert.deepEqual(await bindStockUsageAction(session,{...scope,actorId:randomUUID()},id,resolve,issuer)!(read),held)
  assert.equal(calls,0)
  state.items[0].unit='別単位'
  assert.deepEqual(await action(read),held)
  state.items[0].unit=unit
  mapped.scope={...scope,clientId:randomUUID()}
  assert.deepEqual(await action(read),held)
  mapped.scope=scope
  mapped.itemId=other
  assert.deepEqual(await action(read),held)
  const otherRow=await bindStockUsageAction(session,scope,other,resolve,issuer)!(read)
  mapped.itemId=id
  const row=await action(read)
  assert.ok(row.state==='read'&&otherRow.state==='read')
  const share={kind:'share',agreed:true,usage:{period:'day',text:'2'},version:row.version} as const
  assert.deepEqual(await action({...share,version:otherRow.version}),held)
  state.beforeValidate=()=>assignment.abort()
  assert.deepEqual(await action(share),{state:'recheck'})
  assert.deepEqual(await action(read),held)
  assert.equal(state.saves,0)
})

test('本人の任意申告は最新版だけを更新。応答不明は再照会し、訂正・撤回後の旧版を補充へ渡さない',async()=>{
  const {db,master,issuer,scope,expected,state,read}=fixture()
  const publication=bindUsagePublication(issuer)
  assert.ok(publication)
  const service=bindBuyerUsage(db,master,publication.declarations)
  const supply=()=>publication.declaration(scope,master)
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
  assert.equal(await publication.declaration({...scope,clientId:randomUUID()},master),null)
  assert.equal(await publication.declaration(scope,{...master,packing:{...master.packing,packingRevision:randomUUID()}}),null)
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
  const {db,master,issuer,scope,permission,state,read}=fixture('quantity-and-storage')
  const publication=bindUsagePublication(issuer)
  assert.ok(publication)
  const catalog={offer:async()=>({...master,price:null})}
  const open=()=>createBuyerUsageAction(async()=>db,master.packing,catalog,publication.declarations)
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
  const supplied=await publication.declaration(scope,master)
  assert.deepEqual(supplied?.statement,prior.statement)
  assert.equal(state.saves,1)
  const removed=await action({kind:'withdraw',version:current.version})
  assert.ok(removed.state==='read'&&removed.usage===null&&prior.invalidated.aborted&&supplied?.invalidated.aborted)
  assert.deepEqual(await open()({kind:'read'}),removed)
  assert.equal(await read(),null)
})

test('同じ申告元だけを購入・補充へ接続。差替え、同意失効後に旧版を再使用しない',async()=>{
  assert.equal(bindUsagePublication(null),null)
  const {issuer,scope,db,master,state,expected}=fixture()
  const published=bindUsagePublication(issuer)
  assert.ok(published)
  const forbidden=async()=>assert.fail('申告窓口の接続で購入処理を開始しない')
  const session=bindBuyerSession({...db,from:()=>assert.fail('対象外')},{
    begin:forbidden,commit:forbidden,query:forbidden,rollback:forbidden,
    now:()=>assert.fail('対象外'),discard:()=>assert.fail('対象外'),invalidated:new AbortController().signal,
  })
  const deal=randomUUID()
  assert.equal('statement' in session.checkout(deal,null),false)
  const checkout=session.checkout(deal,null,{declarations:published.declarations})
  assert.ok(checkout.statement)
  assert.deepEqual(await checkout.statement(0,{kind:'read'}),{state:'held'})
  assert.equal(state.saves,0)
  const service=bindBuyerUsage(db,master,published.declarations)
  const share={kind:'share',agreed:true,usage:{text:'0.25',period:'day'}} as const
  const result=await service.change(expected,share)
  assert.equal(result.state,'read')
  const old=await published.declaration(scope,master)
  assert.ok(old)
  assert.deepEqual(old.statement,result.current)
  const original=issuer.transact
  let replaced=0
  issuer.transact=async()=>{replaced++}
  assert.equal(await published.declaration(scope,master),null)
  assert.ok(old.invalidated.aborted)
  issuer.transact=original
  assert.deepEqual(await service.read(),{state:'held'})
  assert.equal(await published.declaration(scope,master),null)
  const fresh=bindUsagePublication(issuer)!
  const current=await fresh.declaration(scope,master)
  assert.ok(current)
  state.stop=true
  assert.equal(await fresh.declaration(scope,master),null)
  assert.ok(current.invalidated.aborted)
  assert.deepEqual([state.saves,replaced],[1,0])
})
