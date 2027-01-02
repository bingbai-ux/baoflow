import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { CheckoutSession } from '../src/lib/commerce/customer-checkout'
import { createPortalUsageAction, type PortalUsageSource } from '../src/lib/commerce/portal-usage'
import type { BuyerUsageCommand, UsageIssuer, UsageTransaction } from '../src/lib/commerce/usage-owner'
import { sampleUsageContext } from './fixtures/commerce-usage'

const read={kind:'read'} as const,held={state:'held'},recheck={state:'recheck'}
const share=(version:string)=>({kind:'share',version,agreed:true,usage:{period:'day',text:'0.1250'}} as const)

function sample(){
  const {scope,offer,permission:original,nowMs}=sampleUsageContext()
  assert.ok(offer.packing)
  const master={
    product:{...offer.product,basis:{kind:'approved' as const,reference:'test-product'}},
    packing:{...offer.packing,basis:{kind:'approved' as const,reference:'test-packing'}},
  }
  const id=randomUUID(),unit=master.product.unit
  const state={actor:scope.actorId,company:scope.clientId,items:[id] as string[],unit,onHand:52,opens:0,saves:0,logins:0,
    lost:'',validating:()=>{},staging:()=>{}}
  const db={
    auth:{async getUser(){state.logins++;return {data:{user:{id:state.actor}},error:null}}},
    rpc(name:string){
      assert.equal(name,'phase1_customer_workspace')
      const rows=[{section:'account',id:'account',company_id:state.company,ordinal:0,
        payload:{id:state.actor,profileId:state.actor,role:'client',company:'合成法人',orders:[],dateMode:'inline',dates:{}}},
        ...state.items.map((item,i)=>({section:'stock',id:'stock:'+item,company_id:state.company,ordinal:i+1,
          payload:{id:item,unit:state.unit,quantity_on_hand:state.onHand,reserved_quantity:0}}))]
      return {order(){return this},range(){return {count:rows.length,data:rows,error:null}}}
    },
  } as unknown as CheckoutSession
  const permission={...original,purchaseComparison:'quantity-and-storage' as const}
  const grant=new AbortController(),assignment=new AbortController()
  const {evidenceId,consentId,consentRevision}=permission
  type Row=NonNullable<Awaited<ReturnType<UsageTransaction['declaration']>>>['record']
  let row:Row={scope,master,available:true,current:null,expected:{evidenceId,consentId,consentRevision,revision:0}}
  let edition=new AbortController(),writing=false
  const declarations:UsageIssuer={async transact(key,run,validate){
    assert.equal(key.actorId,scope.actorId)
    const before=row,signal=edition.signal,next=new AbortController()
    let staged=before
    try{
      await run({owner:scope,master,invalidated:new AbortController().signal,nowMs:()=>nowMs,
        permission:async()=>({record:permission,invalidated:grant.signal}),
        declaration:async()=>({record:staged,invalidated:staged===before?signal:next.signal}),
        async save(expected,value){
          if(writing||row!==before)return false
          assert.deepEqual(expected,row.expected)
          writing=true
          staged={...row,...value}
          state.staging()
          return true
        }})
      state.validating()
      validate()
      if(staged===before)return
      if(state.lost==='before')throw Error('応答不明')
      state.saves++
      edition.abort()
      row=staged
      edition=next
      if(state.lost==='after')throw Error('応答不明')
    }finally{if(staged!==before)writing=false}
  }}
  const records={declarations,resolve:async()=>({itemId:id,scope,offer:{...master,price:null},invalidated:assignment.signal})}
  const source:PortalUsageSource=async(owner,item)=>{
    assert.deepEqual([owner,item],[scope,id])
    state.opens++
    return records
  }
  const open=()=>createPortalUsageAction(async()=>db,source)
  const action=open()
  return {state,id,unit,scope,assignment,records,action,open,permission,db,source,
    rotate(){
      permission.consentRevision++
      row={...row,expected:{...row.expected,consentRevision:permission.consentRevision}}
      edition.abort()
      edition=new AbortController()
    },
    run:(command:BuyerUsageCommand)=>action(scope,id,command)}
}

test('同意の保存先と独立した試算は、本人の倉庫実数と単位だけを返し申告や撤回を受け付けない',async()=>{
  const {state,id,unit,scope,records,db,source}=sample()
  const session=async()=>db
  let reads=0
  const trial=createPortalUsageAction(session,null,async(owner,item)=>{
    assert.deepEqual([owner,item],[scope,id])
    reads++
    return records.resolve()
  })
  const version='a'.repeat(64)
  assert.deepEqual(await trial({...scope,actorId:randomUUID()},id,read),held)
  assert.deepEqual(await trial({...scope,clientId:randomUUID()},id,read),held)
  assert.deepEqual(await trial(scope,randomUUID(),read),held)
  assert.deepEqual(await trial(scope,id,{...read,onHand:80} as BuyerUsageCommand),held)
  assert.deepEqual(await trial(scope,id,share(version)),held)
  assert.deepEqual(await trial(scope,id,{kind:'withdraw',version}),held)
  assert.equal(reads,0)
  for(const onHand of [52,0]){
    state.onHand=onHand
    assert.deepEqual(await trial(scope,id,read),{state:'estimate',unit,onHand})
  }
  assert.deepEqual(await createPortalUsageAction(session,null)(scope,id,read),held)
  assert.deepEqual(await createPortalUsageAction(session,source,records.resolve)(scope,id,read),held)
  assert.deepEqual(await createPortalUsageAction(session,async()=>null)(scope,id,read),held)
  assert.deepEqual([reads,state.opens,state.saves],[2,0,0])
})

test('試算の照会中に採用品・梱包・本人・単位・倉庫実数の一致が崩れれば保留する',async()=>{
  for(const mismatch of ['packing','pending','unit','company','balance','withdrawn']){
    const {state,id,scope,assignment,records,db}=sample()
    const trial=createPortalUsageAction(async()=>db,null,async()=>{
      const row=await records.resolve()
      if(mismatch==='packing')return {...row,offer:{...row.offer,
        packing:{...row.offer.packing,specRevision:'other'}}}
      if(mismatch==='pending')return {...row,offer:{...row.offer,product:{...row.offer.product,
        basis:{kind:'pending',reference:'unapproved'}}}}
      if(mismatch==='unit')state.unit='kg'
      if(mismatch==='company')state.company=randomUUID()
      if(mismatch==='balance')state.onHand++
      if(mismatch==='withdrawn')assignment.abort()
      return row
    })
    assert.deepEqual(await trial(scope,id,read),held,mismatch)
  }
})

test('本人の在庫から申告する。同じ版を並行保存しても一度だけ反映し、撤回できる',async()=>{
  const {state,scope,id,run,open,unit}=sample()
  const initial=await run(read)
  assert.ok(initial.state==='read'&&initial.usage===null)
  assert.equal(state.logins,2)
  const cmd=share(initial.version)
  const responses=await Promise.all([run(cmd),open()(scope,id,cmd)])
  assert.equal(responses.filter(x=>x.state==='read').length,1)
  assert.equal(state.saves,1)
  const saved=await run(read)
  assert.ok(saved.state==='read')
  assert.deepEqual(saved,{state:'read',usage:cmd.usage,unit,version:saved.version})
  assert.deepEqual(await run(cmd),held)
  const withdrawn=await run({kind:'withdraw',version:saved.version})
  assert.ok(withdrawn.state==='read'&&withdrawn.usage===null)
  assert.equal(state.saves,2)
})

test('担当外・別会社・欠落や重複・余分な指示から発行元を開かず、古い同意版も拒否する',async()=>{
  const {scope,id,action,state,run,rotate}=sample()
  assert.deepEqual(await action({...scope,actorId:randomUUID()},id,read),held)
  state.company=randomUUID()
  assert.deepEqual(await run(read),held)
  state.company=scope.clientId
  state.items=[id,id]
  assert.deepEqual(await run(read),held)
  state.items=[]
  assert.deepEqual(await run(read),held)
  state.items=[id]
  assert.deepEqual(await run({...read,actorId:scope.actorId} as BuyerUsageCommand),held)
  const extra={...share('a'.repeat(64)),usage:{period:'day',text:'8',sku:'other'}} as const
  assert.deepEqual(await run(extra),held)
  assert.equal(state.opens,0)
  const initial=await run(read)
  assert.ok(initial.state==='read')
  rotate()
  assert.deepEqual(await run(share(initial.version)),held)
  assert.equal(state.saves,0)
})

test('確定前の在庫権失効、発行元差替え、ログイン変更では保存結果を表示しない',async()=>{
  for(const reason of ['stock','issuer','login']){
    const {state,records,assignment,run}=sample()
    const initial=await run(read)
    assert.ok(initial.state==='read')
    if(reason==='login')state.staging=()=>{state.actor=randomUUID()}
    else state.validating=()=>{
      if(reason==='stock')assignment.abort()
      else records.declarations={...records.declarations}
    }
    assert.deepEqual(await run(share(initial.version)),recheck)
    assert.equal(state.saves,0)
  }
})

test('保存応答が不明なら確定前後とも再実行せず、同じ本人・在庫から最新の原本を確認する',async()=>{
  for(const timing of ['before','after']){
    const {state,scope,action,run}=sample()
    const initial=await run(read)
    assert.ok(initial.state==='read')
    state.lost=timing
    const cmd=share(initial.version)
    assert.deepEqual(await run(cmd),recheck)
    state.lost=''
    const other=randomUUID()
    state.items.push(other)
    assert.deepEqual(await action(scope,other,read),held)
    assert.deepEqual(await run(cmd),held)
    assert.equal(state.opens,2)
    const latest=await run(read)
    assert.ok(latest.state==='read')
    assert.deepEqual(latest.usage,timing==='after'?cmd.usage:null)
    assert.equal(state.saves,timing==='after'?1:0)
    assert.equal((await run(cmd)).state,timing==='after'?'held':'read')
    assert.equal(state.saves,1)
  }
})
