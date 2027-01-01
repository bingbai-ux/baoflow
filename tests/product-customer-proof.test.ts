import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { openCustomerProofSelection, readCustomerProof, type CustomerProofKey } from '../src/lib/product/customer-proof'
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
  return {db,read:(target:CustomerProofKey=key)=>readCustomerProof(db,target),calls}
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

const selection=(state:string)=>({state,rights:'unknown',upload:false,manufacture:false})
const draft=(label:string)=>'%PDF-1.4\n% synthetic '+label+'\n%%EOF'
const choose=(version='V3',content='three')=>({version,file:new File([draft(content)],'test.pdf',{type:'application/pdf'})})
function returned(){
  const s=sample()
  s.latest.decisions[1].verdict='return'
  s.order.proof='returned'
  s.prior.digest=createHash('sha256').update(draft('one')).digest('hex')
  s.latest.digest=createHash('sha256').update(draft('two')).digest('hex')
  return s
}

test('初稿の選択でファイルの形式だけを照合。図面・利用権・入稿・製造許可を推定しない',async()=>{
  const s=sample(),pin={...key,proofId:null}
  s.proof.history=[]
  s.order.proof='upload'
  const {db,calls}=source(s)
  const before=structuredClone(s)
  const {guidance,check}=await openCustomerProofSelection(db,pin)
  assert.deepEqual(guidance,{...answer('initial','client'),rights:'unknown'})
  assert.deepEqual(await check(db,pin,choose('V1')),selection('initial'))
  assert.equal(calls.filter(name=>name==='phase1_upload_scope').length,4)
  assert.equal(calls.filter(name=>name==='phase1_proofs').length,4)
  // Same header and trailer test as the existing route. This is not an image-quality check.
  const signature=new Uint8Array([137,80,78,71,13,10,26,10,73,69,78,68,174,66,96,130])
  const image=new File([signature],'test.png',{type:'image/png'})
  assert.deepEqual(await check(db,pin,{version:'V1',file:image}),selection('initial'))
  for(const label of ['  ','<仮>', 'a'.repeat(81),'https://example.invalid']){
    assert.deepEqual(await check(db,pin,choose(label)),selection('invalidVersion'))
  }
  for(const file of [
    new File([draft('one')],'a.png',{type:'image/png'}),
    new File(['broken'],'a.pdf',{type:'application/pdf'}),
    new File([new Uint8Array(4*1024*1024+1)],'a.pdf',{type:'application/pdf'})
  ])assert.deepEqual(await check(db,pin,{version:'V1',file}),selection('invalidFile'))
  assert.deepEqual(s,before)
  s.proof.history=[s.prior]
  s.order.proof='returned'
  assert.deepEqual(await check(db,pin,choose('V1')),selection('held'))
})

test('差し戻し後に最新版と過去版の番号重複・同内容・別原稿を区別し、履歴を返さない',async()=>{
  const s=returned(),before=structuredClone(s)
  const {guidance,check}=await openCustomerProofSelection(source(s).db,key)
  assert.deepEqual(guidance,{...answer('returned','client'),rights:'unknown'})
  for(const version of [' V1 ','V2'])assert.deepEqual(await check(source(s).db,key,choose(version)),selection('duplicateVersion'))
  for(const text of ['one','two'])assert.deepEqual(await check(source(s).db,key,choose('V3',text)),selection('sameContent'))
  assert.deepEqual(await check(source(s).db,key,choose()),selection('replacement'))
  assert.deepEqual(s,before)
})

test('別法人、別の本人、別案件、旧版、読取不能、製造後は同じ原稿でも確認結果を返さない',async()=>{
  const changes:((s:Sample)=>unknown)[]=[
    s=>s.companyId=id(31),s=>s.actorId=s.profileId=id(32),s=>s.client=false,s=>s.visible=false,
    s=>s.proof.dealId=id(33),s=>s.proof.revision=id(34),s=>s.proof.role='factory',s=>s.scope=false,
    s=>s.rows.pop(),s=>s.rows.push(s.proof),s=>s.proof.history.pop(),s=>s.prior.digest='c'.repeat(64),
    s=>s.latest.decisions[1].basis='訂正',s=>s.failure='phase1_proofs',
    s=>{s.proof.started=true;s.order.proof=null;s.latest.decisions[1].verdict='approve'}
  ]
  for(const change of changes){
    const s=returned(),other=returned()
    const {check}=await openCustomerProofSelection(source(s).db,key)
    change(other)
    assert.deepEqual(await check(source(other).db,key,choose('V2','two')),selection('held'))
    assert.deepEqual(await check(source(s).db,key,choose()),selection('held'))
  }
  for(const state of ['review','approved','started'] as const){
    const s=sample()
    if(state==='review'){s.latest.decisions=[];s.order.proof='review'}
    if(state==='started'){s.proof.started=true;s.order.proof=null}
    const {guidance,check}=await openCustomerProofSelection(source(s).db,key)
    assert.equal(guidance.state,state)
    assert.deepEqual(await check(source(returned()).db,key,choose()),selection('held'))
  }
  for(const field of Object.keys(key)){
    const {check}=await openCustomerProofSelection(source(returned()).db,key)
    assert.deepEqual(await check(source(returned()).db,{...key,[field]:id(35)},choose()),selection('held'))
  }
})

test('ファイル読取後の照合で消失・権限喪失を検出。遅れて届いた原稿の判定は使わない',async()=>{
  for(const action of ['scope','history','viewer','file']){
    const s=returned(),{db}=source(s),candidate=choose()
    const {check}=await openCustomerProofSelection(db,key)
    const bytes=candidate.file.arrayBuffer.bind(candidate.file)
    candidate.file.arrayBuffer=async()=>{
      if(action==='scope')s.scope=false
      if(action==='history')s.proof.history.pop()
      if(action==='viewer')s.companyId=id(38)
      if(action==='file')candidate.file=choose('V3','two').file
      return bytes()
    }
    assert.deepEqual(await check(db,key,candidate),selection('held'))
  }
  const {db}=source(returned()),slow=choose()
  const {check}=await openCustomerProofSelection(db,key)
  const bytes=slow.file.arrayBuffer.bind(slow.file)
  let newer:Awaited<ReturnType<typeof check>>|undefined
  slow.file.arrayBuffer=async()=>{
    newer=await check(db,key,choose('V3','two'))
    return bytes()
  }
  assert.deepEqual(await check(db,key,slow),selection('held'))
  assert.deepEqual(newer,selection('sameContent'))
})

test('画面を開く途中に表示版が変わったら、元の案内もファイル判定も引き継がない',async()=>{
  const target={...key}
  const {db}=source(returned(),(name,n)=>{
    if(name==='phase1_proofs' && n===2)target.specRevision=id(39)
  })
  const {guidance,check}=await openCustomerProofSelection(db,target)
  assert.deepEqual(guidance,{...answer('changed'),rights:'unknown'})
  assert.deepEqual(await check(db,key,choose()),selection('held'))
})
