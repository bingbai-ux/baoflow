import assert from 'node:assert/strict'
import test from 'node:test'
import { confirmCheckout, reviewCart, selectLine, type Shop } from '../src/lib/commerce/checkout'
import { reviewFingerprint, type CheckedDraft } from '../src/lib/commerce/draft'
import type { HistoryTransact } from '../src/lib/commerce/history'
import { bindReorder, type ReorderPort } from '../src/lib/commerce/reorder'
import { canReorder } from '../src/lib/commerce/reorder-eligibility'
import type { ClientScope } from '../src/lib/contracts/work'
import type { HandoffSummary } from '../src/lib/handoffs/types'
import { customerWorkspace } from '../src/lib/portal/customer-workspace'
import type { ShippingOrder } from '../src/lib/shipping/queue'
import { caseId } from './fixtures/commerce-db'
import { historyFixture, setDeadline } from './fixtures/commerce-history'
import { buyer, exerciseNow, order100, paperCup, priceBook } from './fixtures/standard-cup'

// No database or separate receipt path. Exercise the real customer projection
// with synthetic account/deal pages and the existing assigned draft contract.
function exercise(){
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
  const rows:CheckedDraft[]=[]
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
  return {state,reads,rows,open,port:open(),workspace}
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
