import assert from 'node:assert/strict'
import test from 'node:test'
import { readCustomerProof, type CustomerProofKey } from '../src/lib/product/customer-proof'
import type { Proof } from '../src/lib/process/artwork'
import type { ShippingOrder } from '../src/lib/shipping/queue'

const id=(n:number)=>'20000000-0000-4000-8000-'+String(n).padStart(12,'0')
const key={dealId:id(1),orderId:id(2),variantId:id(3),specRevision:id(4),proofId:id(6)}
const {dealId,orderId,variantId,specRevision}=key
const answer=(state:string,next:string|null=null)=>({state,next,upload:false,manufacture:false})
type File=Proof['history'][number]
function sample(){
  const prior:File={id:id(5),version:'V1',digest:'a'.repeat(64),at:'2026-12-31T12:00:00+09:00',
    decisions:[{party:'client',verdict:'return',at:'2026-12-31T03:00:00.000001Z',basis:'合成の差戻し理由'}]}
  const latest:File={id:key.proofId,version:'V2',digest:'b'.repeat(64),at:'2026-12-31T03:00:00.000002Z',
    decisions:[{party:'factory',verdict:'approve',at:'2026-12-31T03:00:00.000003Z',basis:'合成の工場回答'},
      {party:'client',verdict:'approve',at:'2026-12-31T03:00:00.000004Z',basis:'合成の顧客回答'}]}
  const proof:Proof={role:'client',dealId,orderId,variantId,revision:specRevision,diagram:null,
    label:'紙カップ',started:false,history:[latest,prior]}
  const order:ShippingOrder={actor:'client',case_id:dealId,id:orderId,item_name:proof.label,
    quantity:100,unit:'個',proof:'approved',plans:[]}
  return {proof,latest,prior,order,rows:[proof],actorId:id(7),profileId:id(7),companyId:id(8),
    client:true,visible:true,scope:true,failure:''}
}

type Sample=ReturnType<typeof sample>
// The #9 workspace, shipment parser and proof status logic run normally. Only
// the signed-in connection is simulated. There is no staff or storage client.
function source(data:Sample,change?:(name:string,read:number)=>void){
  const calls:string[]=[]
  function hit(name:string){
    calls.push(name)
    change?.(name,calls.filter(n=>n===name).length)
    if(data.failure===name)throw Error('synthetic read error')
  }
  const db={
    auth:{async getUser(){hit('who');return {data:{user:{id:data.actorId}},error:null}}},
    rpc(name:string,input:object){
      hit(name)
      switch(name){
        case 'phase1_customer_workspace':{
          assert.deepEqual(input,{p_dates:true})
          const account={id:'account',ordinal:0,section:'account',company_id:data.companyId,payload:{
            role:data.client?'client':'factory',id:data.profileId,profileId:data.profileId,company:'試験会社',
            orders:data.visible?[data.order]:[],dateMode:'unavailable',dates:null}}
          const page=data.visible?[account,{id:'deal:'+dealId,ordinal:1,section:'deal',company_id:data.companyId,
            payload:{id:dealId,document:null,simple_status:'paid'}}]:[account]
          return {order(){return this},range(){return {data:structuredClone(page),error:null,count:page.length}}}
        }
        case 'phase1_shipping_queue':
          assert.deepEqual(input,{p_actor:'client',p_order_id:orderId})
          return {data:structuredClone([data.order]),error:null}
        case 'phase1_proofs':
          assert.deepEqual(input,{p_deal_id:dealId,p_order_id:orderId})
          return {data:data.rows,error:null}
        case 'phase1_upload_scope':
          assert.deepEqual(input,{p_deal_id:dealId,p_order_id:orderId,p_variant_id:variantId,p_revision:specRevision})
          return {data:data.scope,error:null}
        default:throw Error('unexpected operation')
      }
    }
  } as unknown as Parameters<typeof readCustomerProof>[0]
  return {read:(target:CustomerProofKey=key)=>readCustomerProof(db,target),calls}
}

test('正式図面なしの紙カップで未提出・V1差戻し・V2双方確認・製造開始を区別する',async()=>{
  const data=sample()
  const {read,calls}=source(data)
  const before=structuredClone(data)
  assert.deepEqual(await read(),answer('approved'))
  assert.deepEqual(data,before)
  assert.deepEqual(calls,['who','phase1_customer_workspace','phase1_shipping_queue','phase1_proofs',
    'phase1_upload_scope','phase1_shipping_queue','phase1_proofs','phase1_upload_scope','who','phase1_customer_workspace'])
  data.proof.started=true
  data.order.proof=null
  assert.deepEqual(await read(),answer('started'))
  data.proof.started=false
  data.proof.history=[data.prior]
  data.order.proof='returned'
  assert.deepEqual(await read({...key,proofId:data.prior.id}),answer('returned','client'))
  data.proof.history=[]
  data.order.proof='upload'
  assert.deepEqual(await read({...key,proofId:null}),answer('initial','client'))
  assert.deepEqual(await read(),answer('missing'))
})

test('顧客・工場の未回答と差戻し。旧稿の回答を新版へ引き継がない',async()=>{
  const data=sample()
  const {read}=source(data)
  const [factory,client]=data.latest.decisions
  data.latest.decisions=[]
  data.order.proof='review'
  assert.deepEqual(await read(),answer('review','client'))
  data.latest.decisions=[factory]
  assert.deepEqual(await read(),answer('review','client'))
  data.latest.decisions=[client]
  data.order.proof='factory'
  assert.deepEqual(await read(),answer('review','factory'))
  data.latest.decisions=[factory,{...client,verdict:'return'}]
  data.order.proof='returned'
  assert.deepEqual(await read(),answer('returned','client'))
  assert.deepEqual(await read({...key,proofId:data.prior.id}),answer('stale'))
  assert.deepEqual(await read({...key,proofId:null}),answer('stale'))
})

test('担当・会社・規格・対象外の発注と権限の喪失で本文も操作も出さない',async()=>{
  for(const mutate of [
    (s:Sample)=>s.actorId=id(9),(s:Sample)=>s.visible=false,(s:Sample)=>s.proof.role='staff',
    (s:Sample)=>s.proof.role='factory',(s:Sample)=>s.proof.orderId=id(99),
    (s:Sample)=>s.proof.dealId=id(99),(s:Sample)=>s.proof.variantId=id(99),
    (s:Sample)=>s.order.id=id(99)
  ]){
    const s=sample()
    mutate(s)
    assert.deepEqual(await source(s).read(),answer('blocked'))
  }
  const s=sample()
  s.scope=false
  assert.deepEqual(await source(s).read(),answer('scopeLost'))
  s.proof.revision=id(14)
  assert.deepEqual(await source(s).read(),answer('stale'))
  s.client=false
  assert.deepEqual(await source(s).read(),answer('unavailable'))
})

test('二重掲載、判定重複、欠落、順序違い、進捗の食い違いは完了扱いしない',async()=>{
  const cases:[string,(s:Sample)=>unknown][]=[
    ['duplicate',s=>s.rows.push(s.proof)],['duplicate',s=>s.latest.id=s.prior.id],
    ['duplicate',s=>s.latest.version=s.prior.version],['duplicate',s=>s.latest.decisions.push(s.latest.decisions[0])],
    ['missing',s=>s.rows.pop()],['missing',s=>s.latest.digest=''],['missing',s=>s.latest.decisions[0].basis=' '],
    ['missing',s=>s.latest.at='2026-02-31T00:00:00Z'],['missing',s=>s.latest.at='2026-12-31T03:00:00'],
    ['changed',s=>s.proof.history.reverse()],['changed',s=>s.prior.decisions[0].verdict='approve'],
    ['changed',s=>s.latest.decisions[0].at='2026-12-31T03:00:00.000001Z'],
    ['changed',s=>s.order.proof='review'],['changed',s=>s.proof.started=true],
    ['changed',s=>s.proof.label='別商品'],['unavailable',s=>s.failure='phase1_proofs']
  ]
  for(const [state,change] of cases){
    const data=sample()
    change(data)
    assert.deepEqual(await source(data).read(),answer(state))
  }
})

test('読取中の取下げ・再ログイン・別法人・製造開始・校正内容の変更で以前の結果を返さない',async()=>{
  const cases:[string,string,(s:Sample)=>unknown][]=[
    ['who','blocked',s=>s.actorId=s.profileId=id(13)],
    ['phase1_customer_workspace','blocked',s=>s.companyId=id(11)],
    ['phase1_customer_workspace','blocked',s=>s.visible=false],
    ['phase1_upload_scope','scopeLost',s=>s.scope=false],
    ['phase1_proofs','changed',s=>s.rows.pop()],
    ['phase1_proofs','changed',s=>s.latest.digest='f'.repeat(64)],
    ['phase1_proofs','changed',s=>s.latest.decisions[1].verdict='return'],
    ['phase1_proofs','changed',s=>s.latest.decisions[1].basis='訂正'],
    ['phase1_shipping_queue','changed',s=>{s.order.proof=null;s.proof.started=true}],
    ['phase1_proofs','unavailable',s=>s.failure='phase1_proofs']
  ]
  for(const [step,state,change] of cases){
    const data=sample()
    const api=source(data,(name,n)=>{if(step===name&&n===2)change(data)})
    assert.deepEqual(await api.read(),answer(state))
  }
})
