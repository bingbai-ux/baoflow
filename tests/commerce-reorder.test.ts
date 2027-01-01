import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { confirmCheckout, reviewCart, selectLine, selectionKey, type Shop } from '../src/lib/commerce/checkout'
import { repeatSelection } from '../src/lib/commerce/cart-store'
import { reviewFingerprint, type CheckedDraft } from '../src/lib/commerce/draft'
import type { HistoryTransact } from '../src/lib/commerce/history'
import { bindReorder, type ReorderPort, type ReorderRecovery } from '../src/lib/commerce/reorder'
import { canReorder } from '../src/lib/commerce/reorder-eligibility'
import type { ClientScope } from '../src/lib/contracts/work'
import type { HandoffSummary } from '../src/lib/handoffs/types'
import { customerWorkspace } from '../src/lib/portal/customer-workspace'
import type { ShippingOrder } from '../src/lib/shipping/queue'
import { caseId, caseReceiver, caseTransaction, prepareCase } from './fixtures/commerce-db'
import { historyFixture, setDeadline } from './fixtures/commerce-history'
import { sampleChoices } from './fixtures/commerce'
import { buyer, exerciseNow, order100, paperCup, priceBook } from './fixtures/standard-cup'

// No database or separate receipt path. Exercise the real customer projection
// with synthetic account/deal pages and the existing assigned draft contract.
function exercise(rows:CheckedDraft[]=[]){
  const {state:input,sources,counts,sourceId}=historyFixture()
  const {quantity,unit}=input.basis.line
  const shipment:ShippingOrder={case_id:sourceId,id:'10000000-0000-4000-8000-000000000143',actor:'client',
    item_name:paperCup.name,unit,quantity,proof:null,
    plans:[{id:'10000000-0000-4000-8000-000000000144',shipping_ref:'便A',updated:exerciseNow,
      quantity,delivered:true,accepted:quantity,held:0,history:[],next:null,document:false}]}
  const calendar:HandoffSummary={desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,
    etaOn:null,etaFrom:null,actualOn:'2027-01-05',proposedOn:null,updatedAt:null,nextUpdateAt:null,
    risk:false,openCount:0,next:null,partial:false,planCount:1,receivedCount:1}
  const state=Object.assign(input,{scope:{...buyer} as ClientScope,target:caseId,delivered:'delivered',
    shipment,calendar,duplicate:false,loseReply:false,unavailable:false,afterSave:()=>{}})
  const reads=Object.assign(counts,{transactions:0,lookups:0,saves:0})
  const workspace=async()=>{
    reads.workspace++
    if(state.unavailable)throw Error('読取失敗')
    const {companyId,actorId}=state
    const account={section:'account',id:'account',company_id:companyId,ordinal:0,
      payload:{id:actorId,profileId:actorId,role:'client',company:'DEMO',orders:state.visible?[state.shipment]:[],
        dateMode:'inline',dates:state.visible?{[sourceId]:state.calendar}:{}}}
    const deal={section:'deal',id:'deal:'+sourceId,company_id:companyId,ordinal:1,
      payload:{id:sourceId,deal_code:'CUP',deal_name:paperCup.name,desired_delivery_date:null,
        last_activity_at:exerciseNow,simple_status:state.delivered,document:null}}
    const page=state.visible?[account,deal]:[account]
    if(state.duplicate)page.push({...deal,ordinal:2})
    return customerWorkspace({rpc(name:string){
      assert.equal(name,'phase1_customer_workspace')
      return {order(){return this},range(from:number,to:number){
        return {data:page.slice(from,to+1),count:page.length,error:null}
      }}
    }} as unknown as Parameters<typeof customerWorkspace>[0])
  }
  const transact:HistoryTransact=async run=>{
    reads.transactions++
    const pending:CheckedDraft[]=[]
    const result=await run({
      ...sources,
      current:async()=>({scope:state.scope,choices:structuredClone(state.choices),
        assignment:{actorId:state.scope.actorId,clientId:state.scope.clientId,dealId:state.target},
        deal:{id:state.target,client_id:state.scope.clientId,simple_status:'quoting',archived_at:null}}),
      workspace,
      agreement:async(scope,key)=>{
        reads.agreement++
        assert.deepEqual(scope,buyer)
        assert.equal(key.seq,state.order.seq)
        return structuredClone(state.order)
      },
      agreedLine:async(scope,key)=>{
        reads.agreedLine++
        assert.deepEqual([scope,key],[buyer,state.signed?.ref])
        return structuredClone(state.signed)
      },
      factoryNow:()=>state.now,
      byRequest:async id=>{reads.lookups++;return rows.find(r=>r.requestId===id)??null},
      bySelection:async(id,key)=>rows.find(r=>r.dealId===id && r.selectionKey===key)??null,
      save:async draft=>{reads.saves++;pending.push(draft);state.afterSave()},
    })
    rows.push(...pending)
    if(pending.length && state.loseReply)throw Error('応答不明')
    return result
  }
  const open=(owner:ClientScope=buyer,id:string=sourceId)=>bindReorder(transact,owner,id)
  return {state,reads,rows,open,port:open(),workspace,transact}
}

test('検収済みの全便と日程が揃う案件だけ再注文。配達報告・部分受領・不良・未出荷を除く',async()=>{
  const {state,workspace}=exercise()
  const {shipment,calendar}=state
  const [plan]=shipment.plans
  const inspect=async()=>{
    const {deals:[deal],dates}=await workspace()
    return canReorder(deal,dates)
  }
  assert.equal(await inspect(),true)
  // Even if the calendar still shows full receipt, inspect the current job.
  for(const change of [{accepted:0},{accepted:99},{accepted:99,held:1},{accepted:0,delivered:false}]){
    shipment.plans=[{...plan,...change}]
    assert.equal(await inspect(),false)
  }
  shipment.plans=[]
  assert.equal(await inspect(),false)
  const first={...plan,quantity:50,accepted:50}
  const last={...first,id:crypto.randomUUID(),shipping_ref:'便B',document:true}
  shipment.plans=[first,last]
  assert.equal(await inspect(),false)
  calendar.planCount=calendar.receivedCount=2
  assert.equal(await inspect(),true)
  shipment.plans=[{...first,held:1,accepted:49},last]
  assert.equal(await inspect(),false)
})

test('到着日のみの旧案件・日程欠落・提案中・確認待ちの帳票では再注文しない',async()=>{
  const {workspace}=exercise()
  const {deals:[deal],dates}=await workspace()
  const day=dates.rows[deal.id]
  assert.equal(canReorder({...deal,simple_status:'shipped'},dates),false)
  assert.equal(canReorder({...deal,jobs:undefined},dates),false)
  assert.equal(canReorder({...deal,jobs:[]},dates),false)
  assert.equal(canReorder(deal,undefined),false)
  assert.equal(canReorder(deal,{...dates,error:'取得失敗'}),false)
  assert.equal(canReorder(deal,{rows:{},error:null}),false)
  const pending:Partial<HandoffSummary>[]=[{planCount:0,receivedCount:0},{actualOn:null},{actualOn:'2027-02-31'},
    {partial:true},{receivedCount:0},{planCount:2,receivedCount:2},{proposedOn:'2027-01-06'},
    {risk:true},{dateIssue:'stale'},{openCount:1},{awaitingPlan:true}]
  for(const change of pending){
    const rows={[deal.id]:{...day,...change}}
    assert.equal(canReorder(deal,{rows,error:null}),false)
  }
  const doc={id:crypto.randomUUID(),deal:deal.id}
  for(const stage of ['reply','invoice','pending','revision','hold','settled','approved'] as const){
    assert.equal(canReorder({...deal,document:{...doc,stage}},dates),stage==='settled'||stage==='approved')
  }
  assert.equal(canReorder({...deal,document:undefined},dates),false)
  assert.equal(canReorder({...deal,document:{...doc,deal:caseId,stage:'settled'}},dates),false)
})

async function view(port:ReorderPort){
  const snapshot=await port.inspect()
  assert.equal(snapshot.state,'ready')
  return snapshot
}

async function request(shop:Shop,quantity=100){
  const line=selectLine(shop,quantity,null)
  assert.equal(line.state,'line')
  const summary=reviewCart(shop,[line],'transfer')
  assert.equal(summary.state,'summary')
  const next=confirmCheckout(shop,[line],'transfer',summary.stamp,crypto.randomUUID())
  assert.equal(next.state,'review')
  return [next.intent,{payment:summary.payment,fingerprint:await reviewFingerprint(summary)}] as const
}

test('納品済みの1件を同じ読取で表示。公開した情報だけで数量変更し別案件の下書き1件を照会',async()=>{
  const {port,rows,reads,state}=exercise()
  const original=structuredClone([state.basis,state.signed,state.order])
  const {shop,line}=await view(port)
  assert.deepEqual([reads.transactions,reads.workspace,reads.basis,reads.agreement,reads.agreedLine,reads.supply],[1,1,1,1,1,1])
  assert.deepEqual([shop.scope,line,shop.design?.revision,shop.plans,shop.financing],[buyer,state.basis.line,'D1',[],null])
  assert.ok(!('storage' in shop))
  assert.deepEqual([shop.rates.direct,shop.rates.perCarton,shop.rates.cartonMonth],[0,null,null])
  for(const value of [state.basis.factory.factoryId,order100.agreementId,order100.dealId,caseId,'D2','DEMO-3'])
    assert.equal(JSON.stringify(shop).includes(value),false)
  assert.equal(port.sourceId,state.basis.ref.dealId)
  const first=await request(shop)
  const proposed=await request(shop,5000)
  assert.equal((await port.accept(...first)).state,'blocked')
  assert.deepEqual(await port.verify(100),{state:'ready',line,totalJpy:2787})
  const next=await port.verify(5000)
  assert.deepEqual(next,{state:'ready',line:{...line,quantity:5000},totalJpy:132000})
  assert.equal(rows.length,0)
  const reply=await port.accept(...proposed)
  assert.equal(reply.state,'review')
  assert.equal(reply.dealId,caseId)
  assert.deepEqual(await port.status(reply.requestId),reply)
  assert.deepEqual(await port.inspect(),{state:'checked'})
  state.actorId=caseId
  assert.equal((await port.inspect()).state,'blocked')
  state.actorId=buyer.actorId
  assert.equal((await port.accept(...first)).state,'blocked')
  assert.deepEqual([rows.length,reads.saves,rows[0].payment,rows[0].lines],[1,1,'transfer',[next.line]])
  assert.deepEqual([state.basis,state.signed,state.order],original)
})

test('表示前の再確認・別人・別法人・役割切替・未納品・重複・不在・読取失敗を原本読取前に拒否',async()=>{
  const {open,reads,port,state}=exercise()
  assert.equal((await port.verify(100)).state,'blocked')
  assert.equal(reads.transactions,0)
  const owner={...buyer,actorId:caseId}
  const wrong=open(owner)
  owner.actorId=buyer.actorId
  for(const p of [wrong,open({...buyer,clientId:caseId}),open(buyer,caseId),open(buyer,crypto.randomUUID())])
    assert.equal((await p.inspect()).state,'blocked')
  const before=structuredClone({scope:state.scope,actorId:state.actorId,companyId:state.companyId,
    delivered:state.delivered,duplicate:false,visible:true,unavailable:false})
  for(const change of [{actorId:caseId},{companyId:caseId},{scope:{...buyer,role:'sales'}},{delivered:'shipping'},
    {delivered:undefined},{duplicate:true},{visible:false},{unavailable:true}]){
    Object.assign(state,before,change)
    const rejected=await port.inspect()
    assert.equal(rejected.state,'blocked')
    assert.deepEqual(Object.keys(rejected).sort(),['reason','state'])
  }
  assert.deepEqual([reads.basis,reads.agreement,reads.lookups,reads.saves],[0,0,0,0])
})

test('同じ仕入先情報が原本と写しに混入しても、価格帯や梱包の非公開項目を購入者に渡さない',async()=>{
  const {state,port,rows}=exercise()
  const secret={factoryId:'PRIVATE-FACTORY',cost:'PRIVATE-COST'}
  const price={...priceBook,...secret,tiers:priceBook.tiers.map(row=>({...row,...secret}))}
  const packing={...state.basis.factory.packing,...secret}
  const factory={...state.basis.factory,packing}
  state.basis={...state.basis,factory}
  state.signed={...state.signed!,factory:structuredClone(factory),price:structuredClone(price)}
  state.supply={...state.supply!,price,packing}
  state.choices=[{...state.choices[0],offer:structuredClone(state.supply)}]
  const snapshot=await view(port)
  assert.doesNotMatch(JSON.stringify(snapshot),/factoryId|PRIVATE-|cost/)
  const input=await request(snapshot.shop)
  assert.equal((await port.verify(100)).state,'ready')
  assert.equal((await port.accept(...input)).state,'review')
  assert.equal(rows.length,1)
})

test('期限到達は前回の仕様・デザインと数量だけを参照。権利・料金不明なら参照にも進まない',async()=>{
  for(const caseName of ['expired','no fee','rights','linked']){
    const {port,state,rows}=exercise()
    setDeadline(state,new Date(state.now).toISOString())
    if(caseName==='no fee'){
      const rates={...state.basis.rates,direct:null}
      state.basis={...state.basis,rates}
      state.signed={...state.signed!,rates}
      state.choices=state.choices.map(c=>({...c,rates}))
    }
    if(caseName==='rights')state.choices=state.choices.map(c=>({...c,design:{...c.design!,rights:'pending'}}))
    if(caseName==='linked'){
      const price={...state.supply!.price!,minimumUnits:100,factoryReviewId:crypto.randomUUID()}
      state.signed={...state.signed!,price}
      state.supply={...state.supply!,price}
      state.choices=[{...state.choices[0],offer:state.supply}]
    }
    const snapshot=await port.inspect()
    if(caseName==='expired'){
      assert.equal(snapshot.state,'expired')
      assert.deepEqual([snapshot.shop.offer.price,snapshot.line,snapshot.shop.design?.revision],[null,state.basis.line,'D1'])
      assert.ok(Object.values(snapshot.shop.rates).every(v=>v===null))
      assert.doesNotMatch(JSON.stringify(snapshot),/2787|2533|totalJpy|grossJpy|unitJpy|expiresAt|instalments/)
    }else{
      assert.equal(snapshot.state,'quote')
      assert.deepEqual(Object.keys(snapshot).sort(),['reason','state'])
    }
    assert.equal((await port.verify(100)).state,'blocked')
    assert.equal(rows.length,0)
  }
})

test('同額で元の合意版だけ変わっても、確認・再表示・仮保存中のどこでも旧確認と混ぜない',async()=>{
  for(const phase of ['verify','inspect','save']){
    const {state,port,open,rows,reads}=exercise()
    const {shop}=await view(port)
    const change=()=>{
      const ref={...state.basis.ref,seq:2}
      state.basis={...state.basis,ref}
      state.signed={...state.signed!,ref:structuredClone(ref)}
      state.order={...state.order,seq:2}
    }
    if(phase==='save'){
      assert.equal((await port.verify(100)).state,'ready')
      state.afterSave=change
      assert.equal((await port.accept(...await request(shop))).state,'quote')
    }else{
      change()
      assert.equal((await (phase==='inspect'?port.inspect():port.verify(100))).state,'quote')
    }
    assert.equal((await port.inspect()).state,'quote')
    const fresh=open()
    const {line}=await view(fresh)
    assert.deepEqual(await fresh.verify(100),{state:'ready',line,totalJpy:2787})
    assert.deepEqual([reads.saves,rows.length],[phase==='save'?1:0,0])
  }
})

test('数量の競合と未登録の価格帯。最後の確認だけ有効で旧数量・別案件・別支払は拒否',async()=>{
  for(const mode of ['stale','unlisted','target','company','card','valid']){
    const {port,rows}=exercise()
    const {shop}=await view(port)
    const old=await request(shop)
    const next=await request(shop,5000)
    const first=port.verify(100)
    const last=port.verify(5000)
    assert.equal((await first).state,'blocked')
    assert.equal((await last).state,'ready')
    if(mode==='unlisted')assert.equal((await port.verify(501)).state,'quote')
    const [intent,proof]=mode==='stale'?old:next
    const result=await port.accept({...intent,...(mode==='target'?{dealId:caseId}:mode==='company'?{clientId:caseId}:{})},
      mode==='card'?{...proof,payment:'card'}:proof)
    assert.equal(result.state,mode==='valid'?'review':'blocked')
    assert.equal(rows.length,mode==='valid'?1:0)
    if(result.state!=='review')assert.equal(await port.status(intent.requestId),null)
  }
})

test('再確認後と保存中の期限到達、元案件の未納品への差戻し、割当・役割変更は保存しない',async()=>{
  for(const phase of ['accept','save'])for(const field of ['deadline','status','target','role']){
    const {state,port,rows,reads}=exercise()
    const {shop}=await view(port)
    assert.equal((await port.verify(100)).state,'ready')
    const change=()=>{
      if(field==='deadline')state.now=Date.parse(priceBook.expiresAt)
      if(field==='status')state.delivered='shipping'
      if(field==='target')state.target=crypto.randomUUID()
      if(field==='role')Object.assign(state.scope,{role:'sales'})
    }
    if(phase==='save')state.afterSave=change
    else change()
    const input=await request(shop)
    const result=await port.accept(...input)
    assert.equal(result.state,field==='deadline'?'quote':'blocked')
    assert.equal(await port.status(input[0].requestId),null)
    assert.deepEqual([rows.length,reads.saves],[0,phase==='save'?1:0])
    if(field==='deadline'){
      const expired=await port.inspect()
      assert.equal(expired.state,'expired')
      assert.deepEqual([expired.shop.offer.price,expired.line],[null,state.basis.line])
      assert.equal((await port.verify(100)).state,'blocked')
      assert.equal((await port.accept(...input)).state,'blocked')
      assert.equal(rows.length,0)
    }
  }
})

test('明示拒否で保存ゼロなら同じ合意の再表示と再確認を経てやり直せる。拒否の控えは発行しない',async()=>{
  const {state,port,rows,reads}=exercise()
  const {shop}=await view(port)
  const input=await request(shop)
  assert.equal((await port.verify(100)).state,'ready')
  state.delivered='shipping'
  const reply=await port.accept(...input)
  assert.equal(reply.state,'blocked')
  assert.equal(await port.status(input[0].requestId),null)
  assert.deepEqual([reads.saves,reads.lookups,rows.length],[0,0,0])
  state.delivered='delivered'
  assert.equal((await port.verify(100)).state,'blocked')
  assert.equal((await port.accept(...input)).state,'blocked')
  const current=await view(port)
  const retry=await request(current.shop,5000)
  assert.equal((await port.accept(...retry)).state,'blocked')
  assert.equal((await port.verify(5000)).state,'ready')
  const saved=await port.accept(...retry)
  assert.equal(saved.state,'review')
  assert.equal(await port.status(input[0].requestId),null)
  assert.deepEqual(await port.status(saved.requestId),saved)
  assert.deepEqual([reads.saves,rows.length,rows[0].lines[0].quantity],[1,1,5000])
})

test('応答不明は発行した確認だけから照会。再表示、二重受付、新しい確認での番号照会を禁止',async()=>{
  const {state,port,open,reads,rows}=exercise()
  const {shop}=await view(port)
  const input=await request(shop)
  const {requestId}=input[0]
  assert.equal((await port.verify(100)).state,'ready')
  state.loseReply=true
  const lost=assert.rejects(port.accept(...input),/応答不明/)
  assert.equal((await port.accept(...input)).state,'blocked')
  await lost
  assert.equal((await port.inspect()).state,'blocked')
  assert.equal((await port.verify(5000)).state,'blocked')
  assert.equal((await port.accept(...input)).state,'blocked')
  const other=open()
  await view(other)
  assert.equal((await other.verify(100)).state,'ready')
  assert.equal(await other.status(requestId),null)
  assert.equal(await port.status(crypto.randomUUID()),null)
  state.unavailable=true
  await assert.rejects(port.status(requestId),/読取失敗/)
  state.unavailable=false
  assert.equal((await port.inspect()).state,'blocked')
  state.actorId=caseId
  assert.equal(await port.status(requestId),null)
  state.actorId=buyer.actorId
  state.delivered='shipping'
  assert.equal(await port.status(requestId),null)
  state.delivered='delivered'
  state.now=Date.parse(priceBook.expiresAt)
  const receipt=await port.status(requestId)
  assert.deepEqual(receipt,{state:'review',requestId,dealId:caseId,fingerprint:input[1].fingerprint})
  assert.deepEqual([reads.lookups,reads.saves,rows.length],[2,1,1])
})

async function prepare(port:ReorderPort,quantity=5000,requestId=String(crypto.randomUUID())){
  const {shop}=await view(port)
  const [intent,confirmation]=await request(shop,quantity)
  const {fingerprint}=confirmation
  const selection=await repeatSelection(port.sourceId,intent.lines)
  assert.equal((await port.verify(quantity)).state,'ready')
  const proof=await port.prepareRecovery(requestId,fingerprint)
  assert.ok(proof && /^[0-9a-f]{64}$/.test(proof))
  const pending:ReorderRecovery={requestId,fingerprint,selection,proof}
  return {pending,issued:{requestId,proof},input:[{...intent,requestId},confirmation] as const}
}

test('発行元も旧演習の指定もない読取では、正しい端末控えと同じ下書きがあっても復旧しない',async()=>{
  const {transact,port,open,rows,reads}=exercise()
  const unmarked=()=>bindReorder(run=>transact(tx=>{
    const ordinary={...tx}
    assert.equal(ordinary.isolatedDraftRecovery,true)
    delete ordinary.isolatedDraftRecovery
    return run(ordinary)
  }),buyer,port.sourceId)
  const first=unmarked(),fresh=unmarked()
  const {pending,input}=await prepare(first)
  const result=await first.accept(...input)
  assert.equal(result.state,'review')
  const before=structuredClone(rows)
  assert.equal(await first.status(pending.requestId),null)
  assert.equal(await fresh.recover(pending),null)
  for(const client of [first,fresh]){
    assert.equal((await client.inspect()).state,'blocked')
    assert.equal((await client.accept(...input)).state,'blocked')
  }
  assert.deepEqual(await open().recover(pending),result)
  assert.deepEqual([reads.saves,rows],[1,before])
})

test('旧演習と同じ読取元でも発行元があれば受付・取消の両方を再照合する',async()=>{
  const {transact,port,rows,reads}=exercise()
  const {sourceId}=port
  let status:'accepted'|'cancelled'='accepted',checks=0
  const open=()=>bindReorder(run=>transact(tx=>run({...tx,deliveryEdition:'synthetic-edition',
    readIssued:async()=>{
      checks++
      return {count:1,rows:[{actorId:buyer.actorId,clientId:buyer.clientId,dealId:caseId,sourceId,
        status,...issued}]}
    },
  })),buyer,sourceId)
  const first=open()
  const {pending,issued,input}=await prepare(first)
  const result=await first.accept(...input)
  assert.equal(result.state,'review')
  const before=structuredClone(rows)
  assert.deepEqual(await first.status(pending.requestId),result)
  assert.deepEqual(await open().recover(pending),result)
  assert.equal(checks,4)
  status='cancelled'
  assert.equal(await first.status(pending.requestId),null)
  assert.equal(await open().recover(pending),null)
  assert.equal(checks,6)
  assert.deepEqual([reads.saves,rows],[1,before])
})

test('端末の確認済み印は同じ案件・D1・100個・2,787円でも合意版を区別し、受付の根拠にはならない',async()=>{
  const {port,open,reads,rows,state}=exercise()
  const first=await view(port)
  const mark=async(snapshot:typeof first,quantity=100)=>
    repeatSelection(port.sourceId,[{...snapshot.line,quantity}],snapshot.agreementTag)
  const accepted=[await mark(first)]
  const same=await view(open())
  assert.equal(accepted.includes(await mark(same)),true)
  const ref={...state.basis.ref,seq:2}
  state.order={...state.order,seq:2}
  state.basis={...state.basis,ref}
  state.signed={...state.signed!,ref:structuredClone(ref)}
  const updated=open()
  const next=await view(updated)
  assert.deepEqual([next.shop,next.line],[first.shop,first.line])
  assert.deepEqual(await updated.verify(100),{state:'ready',line:first.line,totalJpy:2787})
  assert.equal(accepted.includes(await mark(next)),false)
  assert.equal(accepted.includes(await mark(same,5000)),false)
  assert.match(first.agreementTag,/^[a-f0-9]{64}$/)
  assert.notEqual(next.agreementTag,first.agreementTag)
  const legacy=await repeatSelection(port.sourceId,[first.line])
  assert.ok(!accepted.includes(legacy))
  assert.notEqual(await mark(next),legacy)
  assert.throws(()=>repeatSelection(port.sourceId,[first.line],''))
  assert.doesNotMatch(JSON.stringify(next),new RegExp([ref.agreementId,ref.offerId,caseId].join('|')))
  assert.equal(await updated.status(accepted[0]),null)
  assert.deepEqual([reads.saves,reads.lookups,rows.length],[0,0,0])
})

test('合意変更後も旧受付を再送しない。新版の印・旧版の照合値を混ぜず本人が同版でのみ再照会',async()=>{
  const {port,open,state,rows,reads}=exercise()
  const original=await view(port)
  const {input,pending:legacy}=await prepare(port,100)
  const selection=await repeatSelection(port.sourceId,input[0].lines,original.agreementTag)
  const pending={...legacy,selection}
  state.loseReply=true
  await assert.rejects(port.accept(...input),/応答不明/)
  const unchanged=structuredClone(rows)
  const actual=await port.status(pending.requestId)
  assert.equal(actual?.state,'review')
  assert.deepEqual(await open().recover(pending),actual)
  assert.deepEqual(await open().recover(legacy),actual)
  const previous={basis:state.basis,order:state.order,signed:state.signed}
  const ref={...state.basis.ref,seq:2}
  state.order={...state.order,seq:2}
  state.basis={...state.basis,ref}
  state.signed={...state.signed!,ref:structuredClone(ref)}
  const next=await view(open())
  const other=await repeatSelection(port.sourceId,input[0].lines,next.agreementTag)
  assert.notEqual(other,selection)
  for(const item of [pending,legacy,{...pending,selection:other}]){
    const reader=open()
    assert.equal(await reader.recover(item),null)
    assert.equal((await reader.inspect()).state,'blocked')
    assert.equal((await reader.accept(...input)).state,'blocked')
  }
  assert.deepEqual(await port.status(pending.requestId),actual)
  Object.assign(state,previous)
  assert.equal(await open().recover({...pending,selection:other}),null)
  assert.deepEqual(await open().recover(pending),actual)
  assert.deepEqual([reads.saves,rows],[1,unchanged])
})

test('照合値を作るのは最後に確認した数量・番号だけ。準備失敗は受付ゼロ',async()=>{
  const {port,reads,open,rows}=exercise()
  const id=crypto.randomUUID()
  const {shop}=await view(port)
  const hundred=await request(shop)
  const {fingerprint}=hundred[1]
  assert.equal(await port.prepareRecovery(id,fingerprint),null)
  assert.equal((await port.verify(100)).state,'ready')
  assert.equal(await port.prepareRecovery(caseId,fingerprint),null)
  assert.equal(await port.prepareRecovery(id,'0'.repeat(64)),null)
  const first=await port.prepareRecovery(id,fingerprint)
  assert.ok(first)
  assert.equal(await port.prepareRecovery(crypto.randomUUID(),fingerprint),null)
  assert.deepEqual([reads.saves,rows.length],[0,0])
  assert.equal((await port.verify(100)).state,'ready')
  const proof=await port.prepareRecovery(id,fingerprint)
  assert.ok(proof && proof!==first)
  const result=await port.accept({...hundred[0],requestId:id},hundred[1])
  assert.equal(result.state,'review')
  const pending={requestId:id,selection:await repeatSelection(port.sourceId,hundred[0].lines),fingerprint,proof}
  assert.equal(await open().recover({...pending,proof:first}),null)
  assert.deepEqual(await open().recover(pending),result)
  assert.deepEqual([reads.saves,rows.length],[1,1])
})

test('番号だけ、旧形式、別の確認内容、偽の発行元は拒否し再送しない',async()=>{
  const {state,port,rows,reads}=exercise()
  const {pending,input}=await prepare(port)
  state.loseReply=true
  await assert.rejects(port.accept(...input),/応答不明/)
  const {requestId,fingerprint,selection}=pending
  const actual={state:'review',requestId,dealId:caseId,fingerprint}
  const original=structuredClone(rows)
  const next=exercise(structuredClone(rows))
  assert.equal(await next.port.status(requestId),null)
  const malformed=[requestId,{requestId},{requestId,fingerprint,selection},
    {...pending,requestId:crypto.randomUUID()},{...pending,selection:'0'.repeat(64)},
    {...pending,fingerprint:'1'.repeat(64)},{...pending,proof:'2'.repeat(64)},
    {...pending,actorId:buyer.actorId},{...pending,historyReview:crypto.randomUUID()}]
  for(const value of malformed){
    const reader=next.open()
    assert.equal(await reader.recover(value as ReorderRecovery),null)
    assert.equal((await reader.accept(...input)).state,'blocked')
  }
  const [saved]=original
  const other=selectLine(sampleChoices[1],5000,null)
  assert.equal(other.state,'line')
  assert.equal(other.grossJpy,132000)
  const lines=[other.selection]
  for(const change of [{lines,selectionKey:selectionKey(lines)},{lines},{payment:'card'},
    {actorId:caseId},{clientId:caseId},{dealId:order100.dealId},{target:caseId},
    {fingerprint:'0'.repeat(64)},{selectionKey:'changed'},{state:'cancelled'},
    {historyReview:crypto.randomUUID()},{historyReview:undefined},{historyReview:requestId}]){
    next.rows[0]=Object.assign({...saved},change) as CheckedDraft
    assert.equal(await next.open().recover(pending),null)
    rows[0]=structuredClone(next.rows[0])
    assert.equal(await port.status(requestId),null)
  }
  rows[0]=structuredClone(saved)
  assert.deepEqual(await port.status(requestId),actual)
  next.rows[0]=structuredClone(saved)
  assert.deepEqual(await next.port.recover(pending),actual)
  assert.equal(await next.port.status(requestId),null)
  assert.deepEqual(await next.port.inspect(),{state:'checked'})
  assert.equal((await next.port.verify(5000)).state,'blocked')
  assert.equal((await next.port.accept(...input)).state,'blocked')
  assert.deepEqual([reads.saves,next.reads.saves,next.rows],[1,0,original])
})

test('照会ごとに本人・法人・割当・元注文・同額の合意版・期限・利用権・費用を再確認',async()=>{
  const {state,port,rows}=exercise()
  const original=structuredClone([state.order,state.basis,state.signed])
  const {input,pending}=await prepare(port)
  const receipt=await port.accept(...input)
  assert.equal(receipt.state,'review')
  type Current=ReturnType<typeof exercise>['state']
  const changes:((s:Current)=>void)[]=[
    s=>{s.scope={...buyer,actorId:caseId}},s=>{s.scope={...buyer,clientId:caseId}},
    s=>{Object.assign(s.scope,{role:'sales'})},s=>{s.actorId=caseId},s=>{s.companyId=caseId},
    s=>{s.target=crypto.randomUUID()},s=>{s.visible=false},
    s=>{s.delivered='cancelled'},s=>{s.calendar.partial=true},s=>{s.calendar.openCount=1},
    s=>{s.now=Date.parse(priceBook.expiresAt)},s=>{setDeadline(s,'2027-02-30T12:00:00Z')},
    s=>{s.supply=null},s=>{Object.assign(s.order,{status:'cancelled'})},
    s=>{s.choices=s.choices.map(c=>({...c,design:{...c.design!,rights:'pending'}}))},
    s=>{s.choices=s.choices.map(c=>({...c,invoiceTaxPercent:null}))},
    s=>{
      const rates={...s.basis.rates,direct:null}
      s.basis={...s.basis,rates}
      s.signed={...s.signed!,rates}
      s.choices=s.choices.map(c=>({...c,rates}))
    },
    s=>{
      const ref={...s.basis.ref,seq:2}
      s.order={...s.order,seq:2}
      s.basis={...s.basis,ref}
      s.signed={...s.signed!,ref:structuredClone(ref)}
    },
  ]
  for(const change of changes){
    const current=exercise(structuredClone(rows))
    assert.deepEqual(await current.port.recover(pending),receipt)
    change(current.state)
    assert.equal(await current.port.recover(pending),null)
    assert.equal((await current.port.inspect()).state,'blocked')
    assert.equal((await current.port.accept(...input)).state,'blocked')
    assert.deepEqual([current.reads.saves,current.rows],[0,rows])
  }
  const fresh=exercise(structuredClone(rows))
  assert.equal(await fresh.open({...buyer,actorId:caseId}).recover(pending),null)
  assert.equal(await fresh.open({...buyer,clientId:caseId}).recover(pending),null)
  assert.equal(await fresh.open(buyer,crypto.randomUUID()).recover(pending),null)
  // The customer projection rejects a duplicated page before it returns a workspace.
  fresh.state.duplicate=true
  await assert.rejects(fresh.port.recover(pending),/会社と入出庫の記録を照合できません/)
  fresh.state.duplicate=false
  fresh.state.unavailable=true
  await assert.rejects(fresh.port.recover(pending),/読取失敗/)
  assert.equal((await fresh.port.accept(...input)).state,'blocked')
  fresh.state.unavailable=false
  assert.deepEqual(await fresh.port.recover(pending),receipt)
  assert.deepEqual([state.order,state.basis,state.signed],original)
})

test('読取中の期限到達・割当変更・保存行差替えでは控えを返さない',async()=>{
  const {port,rows}=exercise()
  const {input,pending}=await prepare(port)
  assert.equal((await port.accept(...input)).state,'review')
  for(const change of ['expires','authority','issuer','last tick','clock reversal']){
    const fresh=exercise(structuredClone(rows))
    let ticks=0
    const reader=bindReorder(run=>fresh.transact(tx=>run({...tx,
      factoryNow:()=>{
        if(++ticks===3){
          if(change==='last tick')return Date.parse(priceBook.expiresAt)
          if(change==='clock reversal')return fresh.state.now-1
        }
        return fresh.state.now
      },
      byRequest:async id=>{
        const row=structuredClone(await tx.byRequest(id))
        if(change==='expires')fresh.state.now=Date.parse(priceBook.expiresAt)
        if(change==='authority')fresh.state.target=crypto.randomUUID()
        if(change==='issuer')Object.assign(fresh.rows[0],{historyReview:crypto.randomUUID()})
        return row
      }})),buyer,port.sourceId)
    assert.equal(await reader.recover(pending),null)
    assert.deepEqual([fresh.reads.saves,fresh.rows.length],[0,1])
  }
})

// Rebuild every reader and the PGlite instance. The only durable business
// data is the existing draft JSON. The device carries no raw issuer or price.
function session(db:PGlite,mode:'read'|'rollback'|'lost'){
  const {workspace}=exercise()
  const {sources,sourceId}=historyFixture()
  const runCase=caseTransaction(db,{failBeforeCommit:mode==='rollback'})
  const transact:HistoryTransact=async run=>{
    let submitted=false
    const result=await runCase(tx=>run({...tx,...sources,workspace,
      save:async draft=>{
        if(mode==='read')throw Error('照会中の再送')
        submitted=true
        await tx.save(draft)
      },
    }))
    if(submitted && mode==='lost')throw Error('確定後の応答消失')
    return result
  }
  return bindReorder(transact,{...buyer},sourceId)
}

test('PGliteを再生成。保存直前取消と確定後の応答消失を区別し元の確認処理なしで1件だけ照会',async()=>{
  let db=new PGlite()
  try{
    await prepareCase(db)
    const all=async()=>(await db.query<{draft:CheckedDraft & {historyReview:string}}>(
      'select draft from exercise_review')).rows
    const cancelled=await (async()=>{
      const port=session(db,'rollback')
      const {pending,input}=await prepare(port)
      await assert.rejects(port.accept(...input),/synthetic interruption/)
      return pending
    })()
    assert.deepEqual(await all(),[])
    assert.equal(await session(db,'read').recover(cancelled),null)
    const device=await (async()=>{
      const port=session(db,'lost')
      const {pending,input}=await prepare(port,5000,cancelled.requestId)
      await assert.rejects(port.accept(...input),/確定後の応答消失/)
      return JSON.stringify(pending)
    })()
    const saved=await all()
    assert.equal(saved.length,1)
    assert.equal(saved[0].draft.lines[0].quantity,5000)
    assert.equal(device.includes(saved[0].draft.historyReview),false)
    assert.doesNotMatch(device,/historyReview|clientId|actorId|price|totalJpy|addressId/)
    const image=await db.dumpDataDir('none')
    await db.close()
    db=new PGlite({loadDataDir:image})
    const pending=JSON.parse(device) as ReorderRecovery
    const {requestId,fingerprint}=pending
    const reauthenticated=session(db,'read')
    assert.equal(await reauthenticated.status(requestId),null)
    assert.equal(await reauthenticated.recover(cancelled),null)
    assert.deepEqual(await reauthenticated.recover(pending),{state:'review',requestId,dealId:caseId,fingerprint})
    assert.equal(await caseReceiver(db).status(requestId),null)
    assert.deepEqual(await all(),saved)
  }finally{await db.close()}
})

test('合成の指定本人と法人にだけ既存の見積案件を割当',async()=>{
  const db=new PGlite()
  const viewer={role:'client',actorId:crypto.randomUUID(),clientId:crypto.randomUUID()} as const
  try{
    await prepareCase(db,viewer)
    const own=await caseTransaction(db,{scope:viewer})(tx=>tx.current())
    assert.deepEqual(own?.assignment,{actorId:viewer.actorId,clientId:viewer.clientId,dealId:caseId})
    // The existing SQL adapter returns rows[0] when an assignment is absent.
    assert.equal(await caseTransaction(db)(tx=>tx.current()),undefined)
  }finally{await db.close()}
})
