import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { CheckoutSession } from '../src/lib/commerce/customer-checkout'
import { readUsageStatement, type UsageOriginals, type UsageCommand } from '../src/lib/commerce/usage'
import { bindBuyerUsage, type UsageIssuer } from '../src/lib/commerce/usage-owner'
import { sampleUsageContext } from './fixtures/commerce-usage'

test('本人の任意申告は最新版だけを更新。応答不明は再照会し、訂正・撤回後の旧版を補充へ渡さない',async()=>{
  const {scope,offer,permission,nowMs}=sampleUsageContext()
  assert.ok(offer.packing)
  const master={
    product:{...offer.product,basis:{kind:'approved' as const,reference:'test-product'}},
    packing:{...offer.packing,basis:{kind:'approved' as const,reference:'test-packing'}},
  }
  let actor=scope.actorId
  const db={
    auth:{async getUser(){return {data:{user:{id:actor}},error:null}}},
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
  let edition=new AbortController(),lost=false,stop=false,saves=0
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
    if(stop)grant.abort()
    validate()
    if(staged!==row){
      saves++
      edition.abort()
      edition=next
      row=staged
      if(lost)throw Error('応答不明')
    }
  }}
  const service=bindBuyerUsage(db,master,issuer)
  const read=()=>readUsageStatement(scope,master,originals)
  const daily={kind:'share',agreed:true,usage:{period:'day',text:'10'}} as const
  const monthly={...daily,usage:{period:'month',text:'300'}} as const
  const held={state:'held'},recheck={state:'recheck'}
  assert.deepEqual(await service.read(),{state:'read',expected,current:null,available:true})
  assert.equal(await read(),null)
  actor=randomUUID()
  assert.deepEqual(await service.change(expected,daily),held)
  actor=scope.actorId
  assert.deepEqual(await service.change(expected,{...daily,agreed:false} as unknown as UsageCommand),held)
  assert.equal(saves,0)
  lost=true
  assert.deepEqual(await service.change(expected,daily),recheck)
  lost=false
  assert.deepEqual(await service.change(expected,daily),recheck)
  const latest=await service.read(),first=await read()
  assert.ok(latest.state==='read'&&latest.current?.revision===1&&first)
  assert.deepEqual(first.statement,latest.current)
  assert.deepEqual(await bindBuyerUsage(db,master,issuer).change(expected,daily),held)
  assert.equal(saves,1)
  const revised=await service.change(latest.expected,monthly)
  assert.ok(revised.state==='read'&&revised.current?.quantity===300&&first.invalidated.aborted)
  const second=await read()
  assert.ok(second&&second.statement.revision===2)
  const removed=await service.change(revised.expected,{kind:'withdraw'})
  assert.ok(removed.state==='read'&&removed.current===null&&second.invalidated.aborted)
  assert.equal(await read(),null)
  stop=true
  assert.deepEqual(await service.change(removed.expected,daily),recheck)
  assert.equal(saves,3)
  assert.equal(row.current,null)
})
