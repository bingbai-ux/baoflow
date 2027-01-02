import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { openCustomerProofSelection, openCustomerPrintForm, preflightCustomerForm, readCustomerPrintValidity, readCustomerProof, type CustomerProofKey } from '../src/lib/product/customer-proof'
import { quoteArtwork, revise } from '../src/lib/product/artwork'
import { checkAdoptedMaster, reviewContent } from '../src/lib/product/catalog'
import { bindCupCatalog } from '../src/lib/product/catalog-adoption'
import { adoptedCup } from './fixtures/product-adoption'
import { initialCupFixture,initialCupQuotationFixture } from './fixtures/product-initial'
import { bindCustomerPrintQuote, openPrintUpload, openStoredPrintUpload, printUploadSource,
  type PrintQuoteGrant, type ResolvePrintUpload } from '../src/lib/product/print-upload'
import { connectPrintOwner, type PrintOwner, type PrintReview } from '../src/lib/product/print-owner'
import { readInitialCupProof, readInitialCupRelease, type InitialCupSource } from '../src/lib/product/initial-proof'
import { centred } from '../src/lib/product/placement'
import { reviewedCup, type RecordOfReview } from '../src/lib/product/revision'
import type { CustomerPrintSource, ReadActiveCupPrint, ReadPrintOriginals } from '../src/lib/product/submission'
import { cupReplyExample } from './fixtures/product-reply'
import { buyer, paperCup, priceBook } from './fixtures/standard-cup'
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
function source(data:Sample,change?:(name:string,read:number)=>void,orders=[data.order],
  workspace=[data.order],selected=key){
  const {orderId,variantId,specRevision}=selected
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
            orders:data.visible?workspace:[],dateMode:'unavailable',dates:null}}
          const page=data.visible?[account,{id:'deal:'+dealId,ordinal:1,section:'deal',company_id:data.companyId,
            payload:{id:dealId,document:null,simple_status:'paid'}}]:[account]
          return {order(){return this},range(){return {data:structuredClone(page),error:null,count:page.length}}}
        }
        case 'phase1_shipping_queue':
          assert.deepEqual(input,{p_actor:'client',p_order_id:orderId})
          return {data:structuredClone(orders),error:null}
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

test('顧客画面の発注番号だけで初回と差戻しを区別。事前の追加照会や原本の返却なし',async()=>{
  for(const state of ['initial','returned'] as const){
    const data=returned()
    if(state==='initial'){data.proof.history=[];data.order.proof='upload'}
    else data.latest.id=id(70)
    const before=structuredClone(data)
    const {db,calls}=source(data)
    const target={id:orderId}
    const {guidance,check}=await openCustomerProofSelection(db,target)
    assert.deepEqual(guidance,{...answer(state,'client'),rights:'unknown'})
    assert.deepEqual(calls,['who','phase1_customer_workspace','phase1_shipping_queue','phase1_proofs',
      'phase1_upload_scope','phase1_shipping_queue','phase1_proofs','phase1_upload_scope','who','phase1_customer_workspace'])
    assert.deepEqual(await check(db,target,choose()),selection(state==='initial'?'initial':'replacement'))
    if(state==='returned')assert.deepEqual(await check(db,target,choose('V3','two')),selection('sameContent'))
    assert.deepEqual(data,before)
  }
})

test('案件番号との取り違え、版の混入、本人外、複数発注・複数校正、規格失効は操作不可',async()=>{
  for(const target of [{id:dealId},{id:orderId,plan:''},{id:orderId,plan:[id(11)]},
    {id:orderId,plan:id(11)},{id:orderId,...key}]){
    const {db,calls}=source(returned())
    const {guidance,check}=await openCustomerProofSelection(db,target)
    assert.deepEqual(guidance,{...answer('blocked'),rights:'unknown'})
    assert.deepEqual(await check(db,target,choose()),selection('held'))
    assert.ok(!calls.includes('phase1_proofs'))
  }
  const cases:[string,(data:Sample,orders:ShippingOrder[])=>void][]=[
    ['blocked',s=>s.actorId=id(81)],['blocked',s=>s.visible=false],['blocked',(s,orders)=>orders.pop()],
    ['duplicate',(s,orders)=>orders.push(s.order)],['duplicate',s=>s.rows.push(s.proof)],
    ['missing',s=>s.rows.pop()],['blocked',s=>s.proof.role='factory'],['blocked',s=>s.proof.variantId=''],
    ['blocked',s=>s.proof.dealId=id(71)],['scopeLost',s=>s.scope=false],['unavailable',s=>s.failure='phase1_proofs'],
  ]
  for(const [state,change] of cases){
    const data=returned(),orders=[data.order]
    change(data,orders)
    const {db}=source(data,undefined,orders)
    const {guidance,check}=await openCustomerProofSelection(db,{id:orderId})
    assert.deepEqual(guidance,{...answer(state),rights:'unknown'})
    assert.deepEqual(await check(db,{id:orderId},choose()),selection('held'))
  }
})

test('同じ100個の2商品を顧客の一覧と発注で突合し、他の商品の案内では原稿を開かない',async()=>{
  const a=returned(),b=returned(),second={...key,orderId:id(91),variantId:id(92),specRevision:id(93),proofId:id(94)}
  a.order.item_name=a.proof.label='紙カップ (350ml)'
  a.order.proof='upload'
  a.proof.history=[]
  b.order.item_name=b.proof.label='紙カップ (400ml)'
  b.order.id=b.proof.orderId=second.orderId
  b.proof.variantId=second.variantId
  b.proof.revision=second.specRevision
  b.latest.id=second.proofId
  const workspace=[structuredClone(b.order),a.order]
  const first=source(a,undefined,[a.order],workspace)
  const last=source(b,undefined,[b.order],workspace,second)
  const target={id:second.orderId}
  const notAnOrder=await openCustomerProofSelection(first.db,{id:dealId})
  assert.deepEqual(notAnOrder.guidance,{...answer('blocked'),rights:'unknown'})
  assert.equal(first.calls.includes('phase1_proofs'),false)
  const initial=await openCustomerProofSelection(first.db,{id:orderId})
  const returnedCup=await openCustomerProofSelection(last.db,target)
  assert.deepEqual(initial.guidance,{...answer('initial','client'),rights:'unknown'})
  assert.deepEqual(returnedCup.guidance,{...answer('returned','client'),rights:'unknown'})
  assert.deepEqual(await returnedCup.check(last.db,target,choose()),selection('replacement'))
  workspace[0].item_name=a.order.item_name
  const stale=await openCustomerProofSelection(last.db,target)
  assert.deepEqual(stale.guidance,{...answer('changed'),rights:'unknown'})
  let reads=0
  const draft=choose()
  draft.file.arrayBuffer=async()=>{reads++;return new ArrayBuffer(0)}
  assert.deepEqual(await stale.preflight(last.db,target,draft),preflightResult('held'))
  assert.deepEqual(await returnedCup.preflight(last.db,target,draft),preflightResult('held'))
  assert.deepEqual(await initial.preflight(last.db,target,draft),preflightResult('held'))
  assert.equal(reads,0)
})

test('同一発注の配送便を照合。製造開始後は履歴の状態だけでファイルを確認しない',async()=>{
  const data=sample()
  data.proof.started=true
  data.order.proof=null
  const plan=id(61)
  data.order.plans=[plan,id(62)].map(id=>({id,shipping_ref:'試験便',quantity:50,updated:'2026-12-31',
    delivered:false,history:[],next:null,accepted:0,held:0,document:false}))
  const {db,calls}=source(data)
  for(const target of [{id:orderId,plan},{id:orderId}]){
    const {guidance,check}=await openCustomerProofSelection(db,target)
    assert.deepEqual(guidance,{...answer('started'),rights:'unknown'})
    assert.deepEqual(await check(db,target,choose()),selection('held'))
  }
  assert.ok(!calls.includes('phase1_upload_scope'))
  const other={...data.order,plans:data.order.plans.slice(1)}
  const blocked=await openCustomerProofSelection(source(data,undefined,[other]).db,{id:orderId,plan})
  assert.deepEqual(blocked.guidance,{...answer('blocked'),rights:'unknown'})
})

test('発注が同じでも読取中の版変更と、表示後の別人・別の最新版への切替を検知',async()=>{
  const page={id:orderId}
  for(const field of ['revision','latest']){
    const data=returned()
    const {db}=source(data,(name,n)=>{
      if(name==='phase1_proofs'&&n===2){
        if(field==='revision')data.proof.revision=id(76)
        else data.latest.id=id(77)
      }
    })
    const {guidance,check}=await openCustomerProofSelection(db,page)
    assert.deepEqual(guidance,{...answer('changed'),rights:'unknown'})
    assert.deepEqual(await check(db,page,choose()),selection('held'))
  }
  for(const change of ['actor','company','latest','page','started']){
    const {db}=source(returned())
    const {check}=await openCustomerProofSelection(db,page)
    const current=change==='started'?sample():returned()
    if(change==='actor')current.actorId=current.profileId=id(73)
    if(change==='company')current.companyId=id(74)
    if(change==='latest')current.latest.id=id(75)
    if(change==='started'){current.proof.started=true;current.order.proof=null}
    const choice=choose()
    let reads=0
    choice.file.arrayBuffer=async()=>{reads++;return new ArrayBuffer(0)}
    const target=change==='page'?{id:id(78)}:page
    assert.deepEqual(await check(source(current).db,target,choice),selection('held'))
    assert.equal(reads,0)
    assert.deepEqual(await check(db,page,choose()),selection('held'))
  }
})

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
  for(const label of ['  ','<仮>','V\0X','a'.repeat(81),'https://example.invalid']){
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

test('事前検査。送信フォームで版名が変わる場合は同版を新しい差替えと案内しない',async()=>{
  // Same multipart encoding and parsing as #9, entirely in memory.
  for(const version of ['V\ud800','V\n2','V\r2']){
    const form=new FormData()
    form.set('version',version)
    const stored=(await new Response(form).formData()).get('version')
    assert.equal(typeof stored,'string')
    assert.notEqual(stored,version)
    const s=returned()
    s.latest.version=String(stored)
    const target={id:orderId},{db}=source(s)
    const {guidance,check}=await openCustomerProofSelection(db,target)
    assert.equal(guidance.state,'returned')
    const file=choose(version)
    let reads=0
    const bytes=file.file.arrayBuffer.bind(file.file)
    file.file.arrayBuffer=async()=>{reads++;return bytes()}
    assert.deepEqual(await check(db,target,file),selection('invalidVersion'))
    assert.equal(reads,0)
    assert.deepEqual(await check(db,target,choose(s.latest.version)),selection('duplicateVersion'))
    assert.deepEqual(await check(db,target,choose(' 校正🚀3 ')),selection('replacement'))
  }
})

test('事前検査。既存ファイルの版名や内容識別子が記録形式と異なる場合も再利用できない',async()=>{
  const target={id:orderId}
  for(const patch of [{digest:[returned().prior.digest]},{version:' V1 '},{version:'V\0X'}]){
    const s=returned()
    Object.assign(s.prior,patch)
    const {db}=source(s)
    const {guidance,check}=await openCustomerProofSelection(db,target)
    assert.deepEqual(guidance,{...answer('missing'),rights:'unknown'})
    assert.deepEqual(await check(db,target,choose('V3','one')),selection('held'))
  }
})

const preflightResult=(state:string,details:unknown=null)=>({...selection(state),details,printFit:'unknown'})
function onePixel(){
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  return new File([bytes],'private.png',{type:'image/png'})
}
async function pdfFile(sizes:[number,number][],custom=false){
  const {PDFDocument,PDFName,PDFNumber}=await import('pdf-lib')
  const doc=await PDFDocument.create()
  for(const size of sizes)doc.addPage(size)
  if(custom)doc.getPage(0).node.set(PDFName.of('UserUnit'),PDFNumber.of(2))
  const bytes=await doc.save({addDefaultPage:false})
  return new File([Uint8Array.from(bytes)],'private.pdf',{type:'application/pdf'})
}

test('入稿前の初回確認は本人の発注番号から一度だけ読み、画像の寸法だけを示す',async()=>{
  const s=returned(),target={id:orderId}
  s.proof.history=[]
  s.order.proof='upload'
  const before=structuredClone(s),{db,calls}=source(s)
  const {preflight}=await openCustomerProofSelection(db,target)
  const file=onePixel(),read=file.arrayBuffer.bind(file)
  let reads=0
  file.arrayBuffer=async()=>{reads++;return read()}
  assert.deepEqual(await preflight(db,target,{version:'V1',file}),preflightResult('initial',
    {kind:'imageHeader',format:'png',width:1,height:1,unit:'px'}))
  assert.equal(reads,1)
  assert.equal(calls.filter(name=>name==='phase1_proofs').length,4)
  const jpg=new File([new Uint8Array([255,216,255,192,0,11,8,0,23,0,31,1,1,17,0,255,217])],
    'synthetic.jpeg',{type:'image/jpeg'})
  assert.deepEqual(await preflight(db,target,{version:'V1',file:jpg}),preflightResult('initial',
    {kind:'imageHeader',format:'jpg',width:31,height:23,unit:'px'}))
  assert.deepEqual(s,before)
})

test('入稿前の差替え確認はPDFの異なる用紙枠・寸法不明・0ページ・構造未確認を区別する',async()=>{
  const s=returned(),before=structuredClone(s),{db}=source(s)
  const {preflight,check}=await openCustomerProofSelection(db,key)
  const sizes:[number,number][]=[[600,300],[240,720]]
  for(const custom of [true,false]){
    const file=await pdfFile(sizes,custom)
    const output=await preflight(db,key,{version:'V3',file})
    assert.deepEqual(output,preflightResult('replacement',{kind:'pdf',pageCount:2,unit:'pt',
      mediaBoxes:[custom?null:{width:600,height:300},{width:240,height:720}]}))
  }
  assert.deepEqual(await preflight(db,key,{version:'V3',file:await pdfFile([])}),
    preflightResult('replacement',{kind:'pdf',pageCount:0,unit:'pt',mediaBoxes:[]}))
  const image=new File([onePixel()],'mismatch.jpg',{type:'image/png'})
  for(const input of [choose(),{version:'V3',file:image}]){
    assert.deepEqual(await check(db,key,input),selection('replacement'))
    assert.deepEqual(await preflight(db,key,input),preflightResult('replacement',{kind:'unverified'}))
  }
  assert.deepEqual(await preflight(db,key,choose('V3','/Encrypt')),preflightResult('invalidFile'))
  assert.deepEqual(s,before)
})

test('入稿前の重複版は開かず、同じ内容や読取不能でも寸法・原本・識別子は返さない',async()=>{
  const s=returned(),file=onePixel(),{db}=source(s)
  s.prior.digest=createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex')
  const before=structuredClone(s)
  const {preflight}=await openCustomerProofSelection(db,key)
  const read=file.arrayBuffer.bind(file)
  let reads=0
  file.arrayBuffer=async()=>{reads++;return read()}
  assert.deepEqual(await preflight(db,key,{version:' V1 ',file}),preflightResult('duplicateVersion'))
  assert.equal(reads,0)
  assert.deepEqual(await preflight(db,key,{version:'V3',file}),preflightResult('sameContent'))
  assert.equal(reads,1)
  file.arrayBuffer=async()=>{throw Error('synthetic read failure')}
  assert.deepEqual(await preflight(db,key,{version:'V3',file}),preflightResult('held'))
  assert.deepEqual(s,before)
})

test('入稿前の本人・会社・権限・規格・校正変更は選択前なら読まず、途中でも非開示',async()=>{
  const cases:((s:Sample)=>unknown)[]=[s=>s.actorId=s.profileId=id(34),s=>s.companyId=id(35),
    s=>s.scope=false,s=>s.proof.revision=id(36),s=>s.latest.id=id(37),s=>s.latest.decisions[1].basis='訂正']
  for(const change of cases)for(const during of [false,true]){
    const s=returned(),{db}=source(s),file=onePixel(),target={id:orderId}
    const {preflight}=await openCustomerProofSelection(db,target)
    const read=file.arrayBuffer.bind(file)
    let reads=0
    file.arrayBuffer=async()=>{reads++;if(during)change(s);return read()}
    if(!during)change(s)
    assert.deepEqual(await preflight(db,target,{version:'V3',file}),preflightResult('held'))
    assert.equal(reads,during?1:0)
    assert.deepEqual(await preflight(source(returned()).db,target,choose()),preflightResult('held'))
  }
})

test('入稿前確認中に選び直した版・原稿や新しい通常確認に古い寸法を混ぜない',async()=>{
  for(const action of ['file','version','check']){
    const {db}=source(returned()),input={version:'V3',file:onePixel()}
    const {preflight,check}=await openCustomerProofSelection(db,key)
    const read=input.file.arrayBuffer.bind(input.file)
    let latest:Awaited<ReturnType<typeof check>>|undefined
    input.file.arrayBuffer=async()=>{
      if(action==='version')input.version='V4'
      if(action==='file')input.file=onePixel()
      if(action==='check')latest=await check(db,key,choose('V3','two'))
      return read()
    }
    assert.deepEqual(await preflight(db,key,input),preflightResult('held'))
    if(action==='check')assert.deepEqual(latest,selection('sameContent'))
  }
})

// The independent print review describes the new original, never a decision on V2.
async function printReview(initial=false,quantity=100){
  const data=returned(),target={id:orderId},input={version:'V3',file:onePixel()}
  const {productId,master,selected}=structuredClone(cupReplyExample)
  data.actorId=data.profileId=buyer.actorId
  data.companyId=buyer.clientId
  data.order.quantity=quantity
  data.proof.revision=paperCup.specRevision
  data.proof.diagram=structuredClone(master.diagram)
  if(initial){data.proof.history=[];data.order.proof='upload'}
  const {db}=source(data,undefined,[data.order],[data.order],{...key,specRevision:paperCup.specRevision})
  const opened=await openCustomerProofSelection(db,target)
  const draft={...revise(buyer,paperCup,'green'),declared:true}
  const digest=createHash('sha256').update(new Uint8Array(await input.file.arrayBuffer())).digest('hex')
  const artwork={draft,digest,originalWidth:1,originalHeight:1,placement:{...centred}}
  const rights:RecordOfReview={...reviewedCup(master),designId:draft.ref.id,designRevision:draft.ref.revision,
    clientId:buyer.clientId,item:'rights',state:'verified',recordId:id(80),reviewerId:id(81)}
  const line={quote_id:selected.quoteId,price_revision:priceBook.priceRevision,quantity:100,quantity_unit:'個',
    name:paperCup.name,variant_label:'350ml',unit_jpy:25.33,net_jpy:2533}
  const agreement={id:id(82),deal_id:dealId,status:'agreed' as const,seq:1,snapshot:{revision:id(83),lines:[line]}}
  const variant={id:variantId,product_id:productId,spec_revision:paperCup.specRevision,
    quantity_unit:paperCup.unit,specification:structuredClone(paperCup.specification)}
  const order={id:orderId,deal_id:dealId,source_quote_id:selected.quoteId,factory_id:master.carton.factoryId,
    status:'ordered' as const,quantity:100,snapshot:{variant_id:variantId,spec_revision:variant.spec_revision,
      quantity_unit:variant.quantity_unit,quantity:100,specification:structuredClone(variant.specification),
      diagram:structuredClone(data.proof.diagram),item_name:data.proof.label,agreement_revision:agreement.snapshot.revision,
      pcs_per_carton:100,carton_width_cm:23,carton_depth_cm:23,carton_height_cm:33,gross_weight_kg:1.38}}
  const evidence={productId,orderId,previousProofId:initial?null:data.latest.id,agreementId:agreement.id,seq:1,
    agreementRevision:agreement.snapshot.revision,line:structuredClone(line),artwork:structuredClone(artwork),records:[rights]}
  const viewer={role:'client' as const,actorId:data.actorId,clientId:data.companyId}
  const sourceRow={viewer,deal:{id:dealId,client_id:buyer.clientId,archived_at:null},
    product:{id:productId,deal_id:dealId},variant,order,agreement,master,artwork,evidence,activeRightsId:rights.recordId}
  const read:ReadActiveCupPrint=async()=>[sourceRow]
  const check=(reader=read)=>opened.preflightWithReview(db,target,input,reader)
  return {input,check,data,sourceRow,opened,db,target}
}
const recordHeld={...preflightResult('held'),rightsRecord:'held'}
const imageDetails={kind:'imageHeader',format:'png',width:1,height:1,unit:'px'}
test('利用権記録の照合は初回・差戻し時の同じ印刷対象だけ。本人確認と1回の画像読取を共用し許諾は出さない',async()=>{
  for(const initial of [true,false]){
    const {input,check,data,sourceRow,opened,db,target}=await printReview(initial)
    const before=structuredClone({data,sourceRow})
    const bytes=input.file.arrayBuffer.bind(input.file)
    const steps:string[]=[]
    input.file.arrayBuffer=async()=>{steps.push('file');return bytes()}
    const result=await check(async key=>{
      steps.push('review')
      assert.deepEqual(key,{dealId,orderId,variantId})
      return [sourceRow]
    })
    const ordinary=preflightResult(initial?'initial':'replacement',imageDetails)
    assert.deepEqual(steps,['review','file','review'])
    assert.deepEqual(result,{...ordinary,rightsRecord:'matched'})
    assert.deepEqual(await opened.preflight(db,target,input),ordinary)
    assert.deepEqual({data,sourceRow},before)
  }
})

test('利用権記録の欠落・失効・重複・別人・別の画像版や印刷、別発注・別梱包・旧稿流用では寸法も案内しない',async()=>{
  const differentQuantity=await printReview(false,200)
  assert.deepEqual(await differentQuantity.check(),recordHeld)
  type Row=Awaited<ReturnType<typeof printReview>>['sourceRow']
  const cases:((s:Row)=>void)[]=[
    s=>{s.evidence.records=[]},s=>{s.evidence.records.push(s.evidence.records[0])},
    s=>{s.activeRightsId=id(82)},s=>{s.viewer.actorId=id(83)},s=>{s.viewer.clientId=id(84)},
    s=>{s.artwork.draft.declared=false},s=>{s.artwork.draft.ink='berry'},s=>{s.artwork.placement.downMm++},
    s=>{s.evidence.artwork.digest='f'.repeat(64)},s=>{s.evidence.orderId=id(84)},
    s=>{s.evidence.previousProofId=id(5)},s=>{s.order.snapshot.pcs_per_carton=20},s=>{s.master.diagram.sha256='d'.repeat(64)},
    s=>{s.artwork.originalWidth=s.evidence.artwork.originalWidth=2},
    s=>{Object.assign(s.evidence,{link:{proofId:key.proofId}})},
  ]
  for(const change of cases){
    const {sourceRow,check}=await printReview()
    change(sourceRow)
    assert.deepEqual(await check(),recordHeld,String(change))
  }
  for(const patch of [{state:'declined'},{state:'waiting'},{reviewerId:buyer.actorId},{designRevision:id(91)},
    {clientId:id(90)},{packingRevision:id(38)}] as const){
    const {check,sourceRow:{evidence}}=await printReview()
    evidence.records[0]={...evidence.records[0],...patch}
    assert.deepEqual(await check(),recordHeld)
  }
  const {input,check,sourceRow}=await printReview()
  let reads=0
  input.file.arrayBuffer=async()=>{reads++;return new ArrayBuffer(0)}
  for(const result of [null,[],[{...sourceRow,activeRightsId:null}],[sourceRow,sourceRow]]){
    assert.deepEqual(await check(async()=>result),recordHeld)
  }
  assert.equal(reads,0)
})

test('利用権は画像の同名・同寸、別形式、自己申告や同じ版名だけで引き継がない',async()=>{
  const {input,check}=await printReview()
  const bytes=new Uint8Array(await input.file.arrayBuffer())
  bytes[45]^=1
  input.file=new File([bytes],'private.png',{type:'image/png'})
  assert.deepEqual(await check(),recordHeld)
  input.file=await pdfFile([[600,400]])
  assert.deepEqual(await check(),recordHeld)
  input.file=onePixel()
  input.version='V2'
  assert.deepEqual(await check(),recordHeld)
})

test('選択中の権利失効・審査記録差替え・本人や校正の変更を読み直し、遅れた結果を破棄する',async()=>{
  for(const change of ['expired','replaced','buyer','proof','selection','newer','scope']){
    const {input,check,data,sourceRow,opened,db,target}=await printReview()
    const bytes=input.file.arrayBuffer.bind(input.file)
    let active=true
    input.file.arrayBuffer=async()=>{
      if(change==='expired')active=false
      if(change==='replaced')sourceRow.evidence.records[0]={...sourceRow.evidence.records[0],reviewerId:id(99)}
      if(change==='buyer')data.actorId=data.profileId=id(92)
      if(change==='proof')data.latest.id=id(93)
      if(change==='scope')data.scope=false
      if(change==='selection')input.file=onePixel()
      if(change==='newer')await opened.check(db,target,choose())
      return bytes()
    }
    assert.deepEqual(await check(async()=>active?[sourceRow]:[]),recordHeld,change)
  }
})

test('既存の校正フォームを発注と表示版に結び、追加の保存や許可なしで判定する',async()=>{
  const data=returned(),{db,calls}=source(data)
  const displayed={...key,actorId:data.actorId,companyId:data.companyId}
  const form=new FormData(),file=onePixel()
  const fields={orderId,dealId,variantId,revision:specRevision,version:'V3',requestId:id(9)}
  for(const [name,value] of Object.entries(fields))form.set(name,value)
  form.set('file',file)
  const read=()=>preflightCustomerForm(db,displayed,form)
  const held=preflightResult('held')
  assert.deepEqual(await read(),preflightResult('replacement',
    {kind:'imageHeader',format:'png',unit:'px',width:1,height:1}))
  assert.equal(calls.filter(name=>name==='phase1_proofs').length,2)
  form.set('version',' V2 ')
  assert.deepEqual(await read(),preflightResult('duplicateVersion'))
  form.set('version','V3')
  const bytes=file.arrayBuffer.bind(file)
  let reads=0
  file.arrayBuffer=async()=>{reads++;return bytes()}
  for(const field of ['orderId','dealId','variantId','revision'] as const){
    form.set(field,id(11))
    assert.deepEqual(await read(),held)
    form.set(field,fields[field])
  }
  form.append('file',file)
  assert.deepEqual(await read(),held)
  form.set('file',file)
  for(const patch of [{actorId:id(12)},{companyId:id(13)},{proofId:id(5)},{proofId:null}])
    assert.deepEqual(await preflightCustomerForm(db,{...displayed,...patch},form),held)
  data.scope=false
  assert.deepEqual(await read(),held)
  assert.equal(reads,0)
  data.scope=true
  file.arrayBuffer=async()=>{form.set('version','V4');return bytes()}
  assert.deepEqual(await read(),held)
  file.arrayBuffer=async()=>{data.scope=false;return bytes()}
  assert.deepEqual(await read(),held)
  assert.equal(data.scope,false)
})

async function submittedPrint(){
  const {sourceRow,data,db,target}=await printReview()
  data.latest.decisions[1].verdict='approve'
  data.order.proof='approved'
  // Keep this synthetic history in the past independently of the server clock.
  for(const file of data.proof.history){
    file.at=file.at.replace('2026','2020')
    for(const answer of file.decisions)answer.at=answer.at.replace('2026','2020')
  }
  const {master,artwork,product,order,variant,evidence}=sourceRow
  const pin={...reviewedCup(master),clientId:buyer.clientId,designId:artwork.draft.ref.id,
    designRevision:artwork.draft.ref.revision}
  const rights=evidence.records[0]
  const records=[rights,...(['drawing','material','packing','food'] as const).map((item,i)=>({
    ...pin,item,state:'verified' as const,recordId:id(101+i),reviewerId:id(111+i)}))]
  const selected={dealId,orderId,variantId,clientId:buyer.clientId,specRevision:data.proof.revision,proofId:data.latest.id}
  const link={...pin,...selected,proof:structuredClone(data.proof),digest:data.latest.digest}
  const details={material:master.product.material,processing:'マット加工',print_method:'オフセット',print_color_count:'1色'}
  const source={...sourceRow,variant:{...variant,...details},order:{...order,snapshot:{...order.snapshot,...details}},
    evidence:{...evidence,records,link}}
  const print={key:selected,version:data.latest.version,digest:data.latest.digest,artwork,rights,
    purpose:'商品包装への印刷',surface:{id:id(121),version:'F1',sha256:'c'.repeat(64)},
    validFrom:'2020-01-01T00:00:00Z',validUntil:'2099-01-01T00:00:00Z'}
  const adopted=structuredClone({order:source.order,product,master,print})
  const current={source,print,sample:null}
  const controller=new AbortController()
  const read:ReadPrintOriginals=async input=>{
    assert.deepEqual(input,{...selected,actorId:buyer.actorId})
    return {adopted,current,invalidated:controller.signal}
  }
  return {data,db,target,adopted,current,controller,read,check:()=>readCustomerPrintValidity(db,target,read)}
}

test('本人の発注選択から入稿時の印刷面・利用権・現素材と双方の回答を照合。現物と製造は別',async()=>{
  const {check,current,adopted,db,data,target,controller,read}=await submittedPrint()
  const matched={state:'matched',clientProof:'matched',factoryProof:'matched',physicalSample:'unknown',
    approve:false,upload:false,manufacture:false,order:false}
  assert.deepEqual(await check(),matched)
  assert.deepEqual(await readCustomerPrintValidity(db,target,async key=>{
    const row=await read(key)
    return row&&{...row,current:{...current,sample:{recordId:id(132),print:adopted.print,state:'verified'}}}
  }),{...matched,physicalSample:'matched'})
  data.latest.decisions.shift()
  data.order.proof='factory'
  current.source.evidence.link.proof=structuredClone(data.proof)
  assert.deepEqual(await check(),{...matched,state:'pending',factoryProof:'pending'})
  data.latest.decisions=[]
  data.order.proof='review'
  current.source.evidence.link.proof=structuredClone(data.proof)
  assert.deepEqual(await check(),{...matched,state:'pending',factoryProof:'pending',clientProof:'pending'})
  current.source.evidence.link.orderId=id(119)
  assert.equal((await check()).state,'held')
  current.source.evidence.link.orderId=orderId
  controller.abort()
  assert.equal((await check()).state,'held')
})

test('別発注同名・用途・面・素材・画像の差替え、失効、別の本人で旧版の回答を出さない',async()=>{
  const {db,target,data,check,adopted,current,read}=await submittedPrint()
  const held={state:'held',clientProof:'held',factoryProof:'held',physicalSample:'unknown',
    approve:false,upload:false,manufacture:false,order:false}
  assert.deepEqual(await readCustomerPrintValidity(db,target),held)
  type Case=typeof current
  const changes:((row:Case)=>void)[]=[
    c=>{c.source.order.id=id(132)},
    c=>{c.print.purpose='広告'},
    c=>{c.print.surface.sha256='d'.repeat(64)},
    c=>{c.source.variant.material='別の素材'},
    c=>{c.source.artwork.digest=c.source.evidence.artwork.digest='e'.repeat(64)},
    c=>{c.print.rights={...c.print.rights,state:'declined'}},
  ]
  for(const change of changes){
    const copy=structuredClone(current)
    change(copy)
    assert.deepEqual(await readCustomerPrintValidity(db,target,async key=>{
      const row=await read(key)
      return row&&{...row,current:copy}
    }),held)
  }
  adopted.print.validUntil=current.print.validUntil='2021-01-01T00:00:00Z'
  assert.deepEqual(await check(),held)
  adopted.print.validUntil=current.print.validUntil='2099-01-01T00:00:00Z'
  assert.deepEqual(await readCustomerPrintValidity(db,target,async key=>{
    const row=await read(key)
    data.actorId=data.profileId=id(201)
    return row
  }),held)
})

test('合成の採用原本と見積から本人の入稿開始・登録直前・登録後を同じ版で照合。改版や失効は保留',async()=>{
  const pdf=await pdfFile([[300,120]])
  const drawingDigest=createHash('sha256').update(new Uint8Array(await pdf.arrayBuffer())).digest('hex')
  const {decision,original,studio,drawing,store,review,rights,period,key:cupKey}=await adoptedCup(drawingDigest)
  const {data,db,input,sourceRow:row}=await printReview(true)
  const {product,carton,minimumUnits}=original
  const materialRevision=studio.detail.material.revision
  const master={product,detail:studio.detail,carton:{...carton,materialRevision},minimumUnits,diagram:drawing}
  const {packingRevision}=carton.packing
  const {specRevision}=product
  const {factoryId}=carton
  const content=reviewContent(master,checkAdoptedMaster(master))
  assert.ok(content)
  const draft={...quoteArtwork.revise(buyer,product,'green'),declared:true}
  const artwork={...row.artwork,draft}
  const {digest}=artwork
  const pin={content,materialRevision,packingRevision,factoryId,specRevision,clientId:buyer.clientId,
    designId:draft.ref.id,designRevision:draft.ref.revision}
  const records=(['rights','material','drawing','packing','food'] as const).map((item,i)=>({
    ...pin,item,state:'verified' as const,recordId:id(201+i),reviewerId:id(211+i)}))
  const adoption={decision,shapeRevision:studio.shapeRevision}
  const use={adoption,surface:{id:id(225),version:'F1',sha256:'c'.repeat(64)},purpose:'商品包装に印刷',
    rights:records[0],validFrom:original.validFrom,validUntil:original.expiresAt}
  data.proof.diagram=drawing
  const details={material:product.material,processing:'マット加工',print_method:'オフセット',print_color_count:'1色'}
  const order={...row.order,snapshot:{...row.order.snapshot,diagram:drawing,...details}}
  const variant={...row.variant,...details}
  const evidence={...row.evidence,artwork,records}
  const active={...row,order,variant,master,artwork,evidence,use,activeRightsId:records[0].recordId}
  const key={dealId,orderId,variantId,specRevision}
  const displayed={...key,proofId:null,actorId:buyer.actorId,companyId:buyer.clientId}
  const form=new FormData()
  for(const [name,value] of Object.entries({dealId,orderId,variantId,requestId:id(226),revision:specRevision,version:input.version}))
    form.set(name,value)
  form.set('file',input.file)
  const controller=new AbortController()
  const quote={dealId,companyId:buyer.clientId,productId:row.product.id,factoryId,variantId,specRevision,
    quoteId:order.source_quote_id,priceRevision:evidence.line.price_revision,quantity:order.quantity}
  const link={key:quote,decisionId:decision.id,originalId:original.id,packingRevision}
  let submittedRead:ReadPrintOriginals=async()=>null
  const source:CustomerPrintSource={invalidated:controller.signal,submitted:key=>submittedRead(key),
    active:async()=>[active],catalog:{read:store.read,forQuote:async k=>{assert.deepEqual(k,quote);return [link]}}}
  const start=()=>openCustomerPrintForm(db,displayed,source)
  const save=async(change:()=>void=()=>{},sha=digest)=>{
    const opening=await start()
    assert.equal(opening.validity.state,'initial')
    change()
    return opening.beforeSave(db,form,sha)
  }
  const held={state:'held',upload:false,manufacture:false,order:false}
  assert.equal((await openCustomerPrintForm(db,displayed)).validity.state,'held')
  assert.deepEqual(await save(undefined,'c'.repeat(64)),held)
  assert.deepEqual(await save(()=>{data.scope=false}),held)
  data.scope=true
  assert.deepEqual(await save(()=>{studio.detail.material.revision='changed'}),held)
  assert.equal((await start()).validity.state,'held')
  studio.detail.material.revision=materialRevision
  assert.deepEqual(await save(()=>{use.validUntil=original.validFrom}),held)
  assert.equal((await start()).validity.state,'held')
  use.validUntil=original.expiresAt
  assert.deepEqual(await save(()=>{link.decisionId=id(229)}),held)
  link.decisionId=decision.id
  const stale=await start()
  assert.deepEqual(await save(),{...held,state:'matched'})

  // #9 supplies its server-computed identity. All storage is in memory.
  const proofId=id(230)
  const receipt={...key,actorId:buyer.actorId,requestId:id(226),fileId:proofId,version:input.version,digest}
  const bytes=new Uint8Array(await input.file.arrayBuffer())
  const other=bytes.slice()
  other[other.length-1]^=1
  const reviewUpload={mode:'submission' as const,companyId:buyer.clientId,previousProofId:null,originals:source}
  const resolve:ResolvePrintUpload=async()=>reviewUpload
  const submit=(resolver=resolve,file=bytes)=>openPrintUpload(db,receipt,form,file,resolver)
  assert.equal((await submit(async()=>null)).state,'held')
  assert.equal((await submit(async()=>'ordinary')).state,'ordinary')
  assert.equal((await submit(resolve,other)).state,'held')
  assert.equal((await submit(async()=>({...reviewUpload,companyId:id(232)}))).state,'held')
  assert.equal((await submit(async()=>({...reviewUpload,previousProofId:id(233)}))).state,'held')
  const mismatch=await submit()
  assert.equal(mismatch.state,'checked')
  assert.equal(await mismatch.beforeRegister(new Blob([other])),false)
  assert.equal(await mismatch.beforeRegister(input.file),false)
  const changed=await submit()
  assert.equal(changed.state,'checked')
  link.decisionId=id(234)
  assert.equal(await changed.beforeRegister(input.file),false)
  link.decisionId=decision.id
  const verified=await submit()
  assert.equal(verified.state,'checked')
  assert.equal(await verified.beforeRegister(input.file),true)
  // The upload route can read only the object it just addressed. A 409
  // has already supplied that blob, while a new upload needs a fresh read.
  let downloads=0
  const route=(issuer:ResolvePrintUpload|null,object:Blob=input.file)=>
    openStoredPrintUpload(db,receipt,form,bytes,issuer,async()=>{
      downloads++
      return {error:null,data:object}
    })
  assert.deepEqual(await route(printUploadSource),{state:'held'})
  assert.deepEqual(await route(async()=>'ordinary'),{state:'ordinary'})
  assert.deepEqual(await route(async()=>({...reviewUpload,companyId:id(232)})),{state:'held'})
  const duplicate=await route(resolve)
  assert.equal(duplicate.state,'checked')
  assert.equal(await duplicate.beforeRegister(input.file),true)
  assert.equal(downloads,0)
  const registered={data:{id:proofId,replayed:false},error:null}
  assert.equal(await duplicate.afterRegister({...registered,error:{message:'unknown'}}),false)
  const replaced=await route(resolve,new Blob([other]))
  assert.equal(replaced.state,'checked')
  assert.equal(await replaced.beforeRegister(),false)
  assert.equal(await replaced.beforeRegister(input.file),false)
  assert.equal(downloads,1)
  // Normal provider with read-only, in-memory #9 files. No socket or writes.
  const print={...use,artwork,digest,version:input.version,key:{...key,proofId,clientId:buyer.clientId}}
  const adopted=structuredClone({order,product:row.product,master,print})
  let stage:PrintReview['registration']='unknown'
  let stored=input.file
  const service={
    async rpc(name:string,{p_actor,p_token,p_id}:{p_actor:string;p_token:null;p_id:string}){
      if(name!=='phase1_file_path'||p_actor!==buyer.actorId||p_token!==null||
        !(p_id===drawing.id||p_id===data.proof.history[0]?.id))throw Error('unexpected file lookup')
      const proof=p_id===proofId
      return {error:null,data:{path:dealId+'/'+variantId+'/'+p_id+(proof?'.png':'.pdf'),
        proof,digest:proof?digest:drawingDigest,stamp:{object:id(proof?244:245),generation:'first'}}}
    },
    storage:{from(bucket:string){
      assert.equal(bucket,'bao-spec-proofs')
      return {download:async(path:string)=>({error:null,data:path.endsWith('.pdf')?pdf:stored})}
    }}
  } as unknown as typeof db
  const retained={...pin,...key,proofId,digest}
  const owner:PrintOwner={catalog:source.catalog,async read(who,selection){
    if(who.actorId!==buyer.actorId||selection.proofId!==proofId)return null
    return [{scope:'packaging-print',active,adopted,receipt,registration:stage,previous:[],sample:null,
      link:retained,invalidated:controller.signal}]
  }}
  const normal=()=>submit(connectPrintOwner(service,owner).resolve)
  assert.equal((await submit(connectPrintOwner(service).resolve)).state,'held')
  assert.equal((await normal()).state,'held') // unknown, not in history: never write again
  stage='reserved'
  retained.materialRevision='other'
  assert.equal((await normal()).state,'held')
  retained.materialRevision=materialRevision
  data.actorId=data.profileId=id(240)
  assert.equal((await normal()).state,'held')
  data.actorId=data.profileId=buyer.actorId
  const reserved=await route(connectPrintOwner(service,owner).resolve)
  assert.equal(reserved.state,'checked')
  assert.equal(await reserved.beforeRegister(),true)
  assert.equal(downloads,2)
  // Only project a synthetic successful #9 submission, no storage or RPC writes.
  data.proof.history=[{id:proofId,version:input.version,digest,at:'2026-02-01T00:00:00Z',decisions:[]}]
  data.order.proof='review'
  assert.deepEqual(await stale.beforeSave(db,form,digest),held)
  const submitted={...active,evidence:{...evidence,link:{...pin,...key,proofId,digest,proof:structuredClone(data.proof)}}}
  stage='unknown'
  assert.equal(await reserved.afterRegister(registered),true)
  assert.equal(await duplicate.afterRegister(registered),false)
  assert.deepEqual(await route(connectPrintOwner(service,owner).resolve),{state:'registered'})
  assert.equal(downloads,3)
  assert.deepEqual(await normal(),{state:'registered'})
  stored=pdf
  assert.deepEqual(await normal(),{state:'held'})
  stored=input.file
  stage='registered'
  const originals={...source,submitted:async()=>({adopted,current:{source:submitted,print,sample:null},invalidated:controller.signal})}
  submittedRead=originals.submitted
  assert.equal(await verified.afterRegister(proofId),true)
  assert.equal(await verified.afterRegister(proofId),false)
  const receiptOnly:ResolvePrintUpload=async()=>({...reviewUpload,mode:'receipt'})
  assert.equal((await submit(receiptOnly)).state,'registered')
  assert.deepEqual(await route(receiptOnly,new Blob([other])),{state:'held'})
  assert.deepEqual(await route(async()=>({...reviewUpload,mode:'receipt',previousProofId:id(233)})),{state:'held'})
  assert.equal((await submit()).state,'held')
  const read=()=>readCustomerPrintValidity(db,{...key,proofId},originals)
  assert.equal((await read()).state,'pending')
  // Simulate independent permission for this exact receipt in memory. Each
  // request starts with a fresh server binding, with only the edition carried over.
  const selected={...key,proofId}
  const permission:PrintQuoteGrant=structuredClone({...period,...cupKey,buyer,purpose:'quote-preview' as const,
    decision,factoryId,catalogId:product.catalogId,drawing,rightsId:rights.id,shapeRevision:studio.shapeRevision,
    materialRevision,packingRevision,receipt,previousProofId:null,use})
  const bind=(grants:readonly PrintQuoteGrant[]=[permission])=>bindCustomerPrintQuote(db,selected,{originals,
    forProof:async(owner,k,proof)=>owner.actorId===buyer.actorId&&owner.clientId===buyer.clientId&&
      k.sku===cupKey.sku&&proof.proofId===proofId?grants:null})
  const preview=await bind().studio(cupKey)
  assert.equal(preview.state,'quote')
  const ask={...cupKey,edition:preview.props.quoteEdition,quantity:carton.packing.unitsPerCarton+1}
  const unavailable={state:'held',purchase:false,manufacture:false,publish:false}
  const estimate=await bind().readQuote(ask)
  const withQuote=connectPrintOwner(service,{...owner,forProof:async()=>[permission]})
  assert.deepEqual(await (await withQuote.quote(db,selected)).readQuote(ask),estimate)
  assert.deepEqual(estimate,{...ask,state:'draft',unit:carton.packing.unit,cartons:2,partial:true,
    purchase:false,manufacture:false,publish:false})
  for(const field of [drawing.id,drawing.sha256,records[0].recordId,proofId,digest,use.purpose,decision.id,rights.id])
    assert.ok(!JSON.stringify([preview.props,estimate]).includes(field))
  assert.deepEqual(await bindCustomerPrintQuote(db,selected).readQuote(ask),unavailable)
  assert.deepEqual(await bind([]).readQuote(ask),unavailable)
  assert.deepEqual(await bind([permission,permission]).readQuote(ask),unavailable)
  for(const change of [{receipt:{...receipt,fileId:id(235)}},{receipt:{...receipt,digest:'a'.repeat(64)}},
    {use:{...use,purpose:'別の目的'}},{use:{...use,rights:{...use.rights,recordId:id(236)}}},
    {use:{...use,surface:{...use.surface,version:'F2'}}},{drawing:{...drawing,sha256:'a'.repeat(64)}},
    {expiresAt:period.validFrom},{previousProofId:id(237)},{decision:{...decision,id:id(238)}}])
    assert.equal((await bind([{...permission,...change}]).studio(cupKey)).state,'held')
  data.actorId=data.profileId=id(239)
  assert.deepEqual(await route(receiptOnly),{state:'held'})
  assert.deepEqual(await bind().readQuote(ask),unavailable)
  data.actorId=data.profileId=buyer.actorId
  const renewed={...permission,validFrom:'2026-01-02T00:00:00Z'}
  const fresh=await bind([renewed]).studio(cupKey)
  assert.equal(fresh.state,'quote')
  assert.notEqual(fresh.props.quoteEdition,ask.edition)
  assert.deepEqual(await bind([renewed]).readQuote(ask),unavailable)
  const status=await review({id:original.id,action:'inspect'})
  assert.equal(status.state,'review')
  const returned=await review({id:original.id,action:'return',reviewKey:status.reviewKey,reason:'合成差戻し'})
  assert.equal(returned.state,'returned')
  assert.deepEqual(await normal(),{state:'held'})
  assert.deepEqual(await (await withQuote.quote(db,selected)).readQuote(ask),unavailable)
  assert.equal((await read()).state,'held')
  assert.equal((await submit(receiptOnly)).state,'held')
  assert.deepEqual(await route(receiptOnly),{state:'held'})
  assert.deepEqual(await bind().readQuote(ask),unavailable)
})

test('初回見積の本人照会は発注を仮定せず発行元の校正版と採用・素材を照合し、購入権限は返さない',async t=>{
  type Issued=NonNullable<Awaited<ReturnType<InitialCupSource['selected']>>>[number]
  const lastActivityAt='2026-12-31T05:00:00Z',selection={buyer,dealId,lastActivityAt}
  const {source,design,issuerId,inspectionEdition,decisionId,materialRevision,packingRevision,proofId,proofVersion,
    validFrom,validUntil,invalidated,withdraw}=await initialCupFixture(selection)
  const issued=(await source.selected(selection))?.[0]
  const history=(await source.current(selection,issuerId))?.[0]?.history
  assert.ok(issued&&history)
  let actor:string=buyer.actorId,status='quoting'
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},rpc:(name:string)=>{
    assert.equal(name,'phase1_customer_workspace')
    const page=[{id:'account',ordinal:0,section:'account',company_id:buyer.clientId,payload:{id:actor,
      profileId:actor,company:'試験会社',role:'client',orders:[],dateMode:'unavailable',dates:null}},
      {id:'deal:'+dealId,ordinal:1,section:'deal',company_id:buyer.clientId,
        payload:{id:dealId,document:null,simple_status:status,last_activity_at:lastActivityAt}}]
    return {order(){return this},range(){return {count:2,data:page,error:null}}}
  }} as unknown as Parameters<typeof readInitialCupProof>[0]
  const read=(changes:Partial<InitialCupSource>={})=>readInitialCupProof(db,dealId,{...source,...changes})
  assert.equal(await readInitialCupProof(db,dealId),null)
  const view=await read()
  assert.ok(view)
  assert.deepEqual(view,{...selection,design,issuerId,inspectionEdition,decisionId,materialRevision,packingRevision,
    proofId,proofVersion,validFrom,validUntil,invalidated})
  actor=id(343)
  assert.equal(await read(),null)
  actor=buyer.actorId
  status='paid'
  assert.equal(await read(),null)
  status='quoting'
  for(const changed of [{issuerId:id(342)},{inspectionEdition:'initial-1'},{proof:{...issued.proof,version:'V1'}}])
    assert.equal(await read({selected:async()=>[{...issued,...changed}]}),null)
  for(const changed of [{line:{...issued.line,processing:null}},{line:{...issued.line,print_method:'未定'}},
    {validUntil:issued.issuedAt},{proof:{...issued.proof,id:history[1].id}}]){
    const incomplete:Issued={...issued,...changed}
    assert.equal(await read({selected:async()=>[incomplete],current:async()=>[{issued:incomplete,history,invalidated}]}),null)
  }
  const entry=await source.catalog.read(issued.use.adoption.decision.originalId)
  assert.ok(entry?.original.studio)
  const {studio}=entry.original
  const detail={...studio.detail,material:{...studio.detail.material,revision:'差替版'}}
  const changed={...entry,original:{...entry.original,studio:{...studio,detail}}}
  assert.equal(await read({catalog:{read:async()=>changed}}),null)
  assert.deepEqual(await read(),view)
  await t.test('初回控えの工場確認番号を選定回答・採用資料・購入審査の各原本で照合する',async()=>{
    const line={quoteId:id(420),priceRevision:id(421)}
    const factoryReviewId=id(422)
    const purchase={...line,factoryId:cupReplyExample.selected.factoryId,quantity:100}
    const reviewed={...purchase,factoryReviewId}
    const legacy=await initialCupQuotationFixture(selection,line)
    assert.equal(await readInitialCupRelease(db,dealId,legacy.source,reviewed),null)
    const f=await initialCupQuotationFixture(selection,{...line,factoryReviewId})
    const assigned=f.source.quotation!
    const catalog=bindCupCatalog(assigned.sales,{...f.source.catalog,forQuote:assigned.forQuote})
    const target={id:dealId,quote:line.quoteId}
    const sales=await catalog.readForInitial(target)
    assert.equal(sales.state,'adopted')
    assert.deepEqual(sales.selected,reviewed)
    assert.deepEqual([sales.companyId,sales.decisionId,sales.spec.specRevision,sales.spec.packing.packingRevision,
      sales.manufacture,sales.purchase,sales.publish],
      [buyer.clientId,f.decisionId,f.product.specRevision,f.packingRevision,false,false,false])
    assert.doesNotMatch(JSON.stringify(await catalog.read(target)),/factoryId|factoryReviewId|companyId|selected/)
    const read=()=>readInitialCupRelease(db,dealId,f.source,sales.selected)
    const current=await read()
    assert.ok(current)
    const {proof,...supply}=current
    assert.deepEqual(supply,{factoryReviewId,product:f.product,factory:f.factory,minimumUnits:100})
    assert.deepEqual([proof.decisionId,proof.materialRevision,proof.packingRevision],
      [f.decisionId,f.materialRevision,f.packingRevision])
    assert.doesNotMatch(JSON.stringify(proof),/factoryId|factoryReviewId|packing":|unitPrice|named_place|quoteId/)
    assert.doesNotMatch(JSON.stringify(current),/unitPrice|named_place|authority|invitation|selling_price|manufacture/)
    assert.equal(await readInitialCupProof(db,dealId,f.source,purchase),null)
    assert.equal(await readInitialCupRelease(db,dealId,f.source,{...reviewed,factoryReviewId:id(423)}),null)
    // The retained technical assessment and the present one must both
    // exist. A stop followed by a new clearance is a different edition.
    const verify=(quality:typeof assigned.quality)=>readInitialCupRelease(db,dealId,
      {...f.source,quotation:{...assigned,quality}},sales.selected)
    assert.equal(await verify(undefined),null)
    assert.equal(await verify(async()=>null),null)
    f.marks.all.decision='hold'
    assert.equal(await read(),null)
    f.marks.all.decision='cleared'
    f.marks.all.revision++
    assert.equal(await read(),null)
    f.marks.all.revision--
    f.marks.cup.through='2020-01-01'
    assert.equal(await read(),null)
    f.marks.cup.through='2099-12-31'
    const equipment=f.quality.equipment
    f.replaceEquipment({...equipment,revision:equipment.revision+1})
    assert.ok(proof.invalidated.aborted&&!f.invalidated.aborted&&!f.appointment.signal.aborted)
    assert.equal(await read(),null)
    f.replaceEquipment(equipment)
    assert.ok(proof.invalidated.aborted&&await read())
    // Restoring the original values cannot revive an interrupted review.
    let reads=0
    assert.equal(await verify(async subject=>{
      if(++reads===2)f.replaceEquipment(equipment)
      return assigned.quality!(subject)
    }),null)
    assert.equal(reads,2)
    let dossiers=0
    assert.equal(await verify(async subject=>{
      if(++dossiers===2)f.marks.cup.decision='checking'
      return assigned.quality!(subject)
    }),null)
    assert.equal(dossiers,2)
    f.marks.cup.decision='approved'
    assert.ok(await read())
    f.link.factoryReviewId=undefined
    assert.equal((await catalog.readForInitial(target)).state,'held')
    assert.equal(await read(),null)
    f.link.factoryReviewId=id(423)
    assert.equal(await read(),null)
    f.link.factoryReviewId=factoryReviewId
    const previous=f.confirmation.revision
    f.link.reply.confirmationRevision=f.confirmation.revision=randomUUID()
    assert.equal(await read(),null)
    f.link.reply.confirmationRevision=f.confirmation.revision=previous
    actor=id(425)
    assert.equal(await read(),null)
    actor=buyer.actorId
    const renewed=await read()
    assert.ok(renewed&&!renewed.proof.invalidated.aborted)
    f.appointment.abort()
    assert.ok(renewed.proof.invalidated.aborted)
    assert.equal(await read(),null)
  })
  await t.test('初回控えの工場評価は照会中の日付変更だけを保留。承認期間と照会日を分離する',async context=>{
    const start=Date.parse('2027-01-07T14:59:59Z')
    context.mock.timers.enable({apis:['Date'],now:start})
    const issue={quoteId:id(431),priceRevision:id(432),factoryReviewId:id(433)}
    const purchase={...issue,factoryId:cupReplyExample.selected.factoryId,quantity:100}
    const f=await initialCupQuotationFixture(selection,issue)
    const release=()=>readInitialCupRelease(db,dealId,f.source,purchase)
    const before=await release()
    assert.equal(before?.proof.factoryCheckedOn,'2027-01-07')
    assert.equal(before?.proof.validUntil,f.validUntil)
    // Change day before the first factory read, then after its final recheck.
    for(const boundary of [1,2]){
      context.mock.timers.setTime(start)
      let logins=0
      const crossing={...db,auth:{getUser:async()=>{
        if(++logins===boundary)context.mock.timers.tick(1000)
        return db.auth.getUser()
      }}} as unknown as typeof db
      assert.equal(await readInitialCupRelease(crossing,dealId,f.source,purchase),null)
      assert.ok(logins>=boundary)
    }
    const fresh=await release()
    assert.equal(fresh?.proof.factoryCheckedOn,'2027-01-08')
    assert.equal(fresh?.proof.validUntil,f.validUntil)
    // Even a matching current certificate cannot predate its actual issue.
    const [original]=(await f.source.current(selection,f.issuerId))!
    const later={...original.issued,quotation:{...original.issued.quotation!,quality:f.quality}}
    const records={...f.source,selected:async()=>[later],current:async()=>[{...original,issued:later}]}
    assert.ok(await readInitialCupRelease(db,dealId,records,purchase))
    f.quality.equipment.issuedOn='2027-01-08'
    assert.equal(await readInitialCupRelease(db,dealId,records,purchase),null)
    f.quality.equipment.issuedOn='2026-01-01'
    f.marks.cup.through='2027-01-07'
    assert.equal(await release(),null)
    context.mock.timers.setTime(start)
    assert.equal((await release())?.proof.validUntil,'2027-01-07T15:00:00.000Z')
  })
  await t.test('初回の採用資料・工場回答・梱包・採用権限が揃う場合だけ同じ校正版を返す',async()=>{
    const publication={quoteId:id(408),priceRevision:id(409)}
    const purchase={...publication,factoryId:cupReplyExample.selected.factoryId,quantity:100}
    const f=await initialCupQuotationFixture(selection,publication)
    publication.quoteId=id(410)
    const fixed=f.source.quotation!
    const inspect=(patch:Partial<InitialCupSource>={})=>readInitialCupProof(db,dealId,{...f.source,...patch},purchase)
    const sales=()=>bindCupCatalog(fixed.sales,{...f.source.catalog,forQuote:fixed.forQuote})
      .read({id:dealId,quote:purchase.quoteId})
    const selected=await sales()
    assert.equal(selected.state,'adopted')
    const current=await inspect()
    assert.ok(current)
    assert.equal(current.decisionId,selected.decisionId)
    assert.deepEqual([current.decisionId,current.packingRevision,current.inspectionEdition],
      [f.decisionId,f.packingRevision,f.inspectionEdition])
    assert.doesNotMatch(JSON.stringify(current),/authority|factoryId|unitPrice|supply|invitation|sha256|quoteId/)
    assert.equal(await readInitialCupProof(db,dealId,f.source),null)
    assert.equal(await readInitialCupProof(db,dealId,source,purchase),null)
    assert.equal(await readInitialCupProof(db,dealId,{...source,quotation:fixed},purchase),null)
    assert.equal(await inspect({quotation:undefined}),null)
    assert.equal(await read({quotation:fixed}),null)
    for(const changed of [{quoteId:id(410)},{priceRevision:id(411)},{factoryId:id(412)},{quantity:101}]){
      assert.equal(await readInitialCupProof(db,dealId,f.source,{...purchase,...changed}),null)
    }
    const switching={...purchase}
    assert.equal(await readInitialCupProof(db,dealId,{...f.source,selected:async key=>{
      switching.quoteId=id(413)
      return f.source.selected(key)
    }},switching),null)
    for(const links of [null,[],[f.link,f.link],[{...f.link,packingRevision:id(401)}],[{...f.link,reply:undefined}]])
      assert.equal(await inspect({quotation:{...fixed,forQuote:async()=>links}}),null)
    for(const [row,change] of [[f.link.reply,{confirmationRevision:id(414)}],[f.link.reply,{salesId:id(415)}],
      [f.link.reply,{invitationId:id(416)}],[f.link.reply,{confirmationId:id(417)}],
      [f.deal,{sales_user_id:id(418)}],[f.deal,{client_id:id(419)}],[f.confirmation,{current:false}]] as const){
      const saved={...row}
      Object.assign(row,change)
      assert.equal((await sales()).state,'held')
      assert.equal(await inspect(),null)
      Object.assign(row,saved)
    }
    // A fresh sales selection cannot silently replace the buyer's prior edition.
    const retained=f.confirmation.revision
    f.link.reply.confirmationRevision=f.confirmation.revision=randomUUID()
    assert.equal((await sales()).state,'adopted')
    assert.equal(await inspect(),null)
    f.link.reply.confirmationRevision=f.confirmation.revision=retained
    let linksRead=0
    assert.equal(await inspect({quotation:{...fixed,forQuote:async key=>++linksRead===1?fixed.forQuote(key):null}}),null)
    assert.equal(linksRead,2)
    for(const change of [{revision:2},{actorId:id(402)},{factoryId:id(403)},{originalId:id(404)},
      {status:'withdrawn' as const},{validUntil:f.validFrom}]){
      const record={...f.authority,...change}
      assert.equal(await inspect({quotation:{...fixed,authority:async()=>[{record,invalidated:f.appointment.signal}]}}),null)
    }
    assert.equal(await inspect({quotation:{...fixed,authority:async()=>null}}),null)
    const entry=await f.source.catalog.read(f.link.originalId)
    assert.ok(entry)
    const o=entry.original
    for(const position of [{row:3},{page:1}]){
      const original={...o,row:{...o.row,...position},
        reading:{...o.reading,cells:o.reading.cells.map(cell=>({...cell,...position}))},
        cartonCells:o.cartonCells.map(cell=>({...cell,...position}))}
      assert.equal(await inspect({catalog:{read:async()=>({...entry,original})}}),null)
    }
    const {quote}=f
    const before=structuredClone(quote)
    for(const change of [{invitation:id(405)},{price_revision:id(406)},{id:id(410)},
      {line:{...before.line,pcs_per_carton:99}},{line:{...before.line,gross_weight_kg:1.37}},
      {line:{...before.line,supply_terms:{...before.line.supply_terms,named_place:'別の引渡し場所'}}},
      {factory_unit_price_usd:0.2,line:{...before.line,unit_price_usd:0.2}}]){
      Object.assign(quote,before,change)
      assert.equal(await inspect(),null)
    }
    Object.assign(quote,before)
    actor=id(407)
    assert.equal(await inspect(),null)
    actor=buyer.actorId
    assert.ok(await inspect())
    let accesses=0
    assert.equal(await inspect({quotation:{...fixed,authority:async key=>{
      if(++accesses===2)f.appointment.abort()
      return fixed.authority(key)
    }}}),null)
    assert.equal(current.invalidated.aborted,true)
  })
  let reads=0
  assert.equal(await read({current:async()=>{
    if(++reads===2)withdraw()
    return [{issued,history,invalidated}]
  }}),null)
  assert.equal(view.invalidated.aborted,true)
  assert.equal(await read(),null)
})
