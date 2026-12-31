import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buyer, exerciseNow, order100 as order, sales } from './fixtures/standard-cup'
import type { ApprovedOrder } from '../src/lib/contracts/operations'
import { previewTerms, type ConditionKey } from '../src/lib/process/contract-terms'
import { mockSources, prepareCollection, reconcileCollections, reviewCollection,
  type Payment, type ProductionChecks } from '../src/lib/finance/collections'
import { confirmed, exerciseSettlement, paidAttempt, reported } from '../src/lib/finance/exercise'

const openedMs=Date.parse(exerciseNow)
const input={method:'checkout',requestId:'Q1',openedMs,expiresMs:openedMs+3600000} as const
const second={...input,openedMs:openedMs+100,requestId:'Q2',method:'bank'} as const
const receipt={...order,receiptId:'R1',accepted:true,allShipments:true,acceptedMs:second.openedMs}
const ready:ProductionChecks={...order,specification:true,proof:true,factoryAdvance:true,factoryShipmentPayment:true,quality:true,productionComplete:true}
const first=prepareCollection(buyer,order,order,[],mockSources(),input)
const charge=paidAttempt(first,{merchantFeeJpy:42,bankNetJpy:1352})
const certified=(p: Payment)=>mockSources([reported(p)],[p],[confirmed(p)])
const setup=(choice: ConditionKey): ApprovedOrder=>({
  ...order,invoice:{...order.invoice,payment_conditions:
    previewTerms(order.invoice.total_jpy,{choice,freight:'',schedule:''})!.payment_conditions!},
})

test('紙カップ100個の前受と納品後入金、顧客支払と手数料とBAO着金が一致',()=>{
  const advance=exerciseSettlement(order,buyer,'settled',openedMs,42)
  assert.equal(advance.upfrontJpy,1394)
  assert.equal(advance.collectedJpy,1394)
  assert.equal(advance.merchantFeeJpy,42)
  assert.equal(advance.bankNetJpy,1352)
  assert.equal(advance.remainingJpy,1393)
  assert.ok(advance.funded && !advance.manufacture && !advance.ship)
  const settled=exerciseSettlement(order,buyer,'balance',openedMs,42)
  assert.equal(settled.creditedJpy,2787)
  assert.equal(settled.bankNetJpy+settled.merchantFeeJpy,settled.creditedJpy)
  assert.equal(settled.remainingJpy,0)
  assert.equal(settled.ship,false)
})

test('別顧客、承認取消、実注文、旧版や不正な合計、期限を拒否',()=>{
  for(const change of [{seq:2},{agreementId:'old'},{clientId:'other'},{dealId:'other'}])
    assert.throws(()=>prepareCollection(buyer,order,{...order,...change},[],mockSources(),input))
  for(const change of [{source:'record'},{status:'cancelled'},{currency:'USD'},
    {invoice:{...order.invoice,total_jpy:1}},{invoice:{...order.invoice,payment_conditions:
      {...order.invoice.payment_conditions,upfront_jpy:'1'}}}])
    assert.throws(()=>reconcileCollections({...order,...change} as ApprovedOrder,[first],certified(charge)))
  assert.throws(()=>reconcileCollections(setup('half'),[first],certified(charge)),/承認条件/)
  assert.throws(()=>prepareCollection({...buyer,clientId:'other'},order,order,[],mockSources(),input))
  assert.throws(()=>prepareCollection(buyer,order,order,[],mockSources(),{...input,expiresMs:openedMs}))
  for(const change of [{currency:'USD'},{clientId:'other'},{seq:2},{paidJpy:1395},
    {capturedMs:openedMs-1},{capturedMs:input.expiresMs}]) {
    const invalid={...charge,...change} as Payment
    assert.deepEqual(reconcileCollections(order,[first],certified(invalid),ready).holds,['unverified'])
  }
})

test('同一再試行は同じ依頼、改変した重複・不明時の再決済や銀行への切替は拒否',()=>{
  const again=prepareCollection(buyer,order,order,[first],mockSources(),input)
  assert.deepEqual(again,first)
  assert.notEqual(again.order,first.order)
  assert.throws(()=>prepareCollection(buyer,order,order,[first],mockSources(),{...input,method:'bank'}))
  assert.throws(()=>reconcileCollections(order,[first,{...first,expectedJpy:1}],certified(charge)))
  for(const source of [mockSources(),mockSources([reported(charge)]),mockSources([],[charge]),
    mockSources([{...reported(charge),verified:false}],[charge],[confirmed(charge)]),
    mockSources([reported(charge)],[charge]),mockSources([reported(charge)],[charge],[{...confirmed(charge),reviewer:sales}])]) {
    const r=reconcileCollections(order,[first],source,ready)
    assert.ok(!r.funded && !r.ship && !r.manufacture && r.holds.length===1)
    assert.throws(()=>prepareCollection(buyer,order,order,[first],source,second,receipt))
  }
})

test('署名済み通知と再取得結果が揃っても銀行着金が違えば未反映、再照合で復帰',()=>{
  const mismatch=confirmed({...charge,bankNetJpy:1351})
  const r=reconcileCollections(order,[first],mockSources([reported(charge)],[charge],[mismatch]),ready)
  assert.deepEqual(r.holds,['payout'])
  assert.equal(r.collectedJpy,1394)
  assert.equal(r.creditedJpy,0)
  const duplicate=mockSources([reported(charge),reported(charge)],[charge],[confirmed(charge)])
  const replay=reconcileCollections(order,[first,first],duplicate,ready)
  assert.equal(replay.creditedJpy,1394)
  assert.ok(replay.manufacture && replay.ship)
})

test('部分・全額返金、異議申立、成功の遅延到着で製造・出荷を再開しない',()=>{
  for (const [refundJpy,disputedJpy] of [[400,0],[1394,0],[0,1394]]) {
    const corrected={...charge,version:2,refundJpy,disputedJpy,bankNetJpy:1352-refundJpy-disputedJpy}
    const notices=[reported(corrected),reported(charge),reported(corrected)]
    const result=reconcileCollections(order,[first],mockSources(notices,[corrected],[confirmed(corrected)]),ready)
    assert.deepEqual(result.holds,[disputedJpy?'dispute':'reversed'])
    assert.equal(result.creditedJpy,1394-refundJpy-disputedJpy)
    assert.ok(!result.funded && !result.manufacture && !result.ship)
    for (const events of [notices,[{...reported(corrected),eventId:reported(charge).eventId},reported(charge)]]) {
      const stale=mockSources(events,[charge],[confirmed(charge)])
      assert.deepEqual(reconcileCollections(order,[first],stale,ready).holds,['unverified'])
    }
  }
  const altered={...charge,merchantFeeJpy:41,bankNetJpy:1353}
  const source=mockSources([reported(charge),reported(altered)],[charge],[confirmed(charge)])
  assert.deepEqual(reconcileCollections(order,[first],source,ready).holds,['unverified'])
})

test('納品後残額・全額後払には同一契約の納品証跡が必要',()=>{
  for(const proof of [undefined,{...receipt,accepted:false},{...receipt,seq:2},{...receipt,receiptId:''},
    {...receipt,allShipments:false},{...receipt,acceptedMs:second.openedMs+1}])
    assert.throws(()=>prepareCollection(buyer,order,order,[first],certified(charge),second,proof),/納品確認/)
  const balance=prepareCollection(buyer,order,order,[first],certified(charge),second,receipt)
  assert.equal(balance.expectedJpy,1393)
  const postpaid=setup('credit')
  assert.throws(()=>prepareCollection(buyer,postpaid,postpaid,[],mockSources(),input),/納品確認/)
  assert.equal(prepareCollection(buyer,postpaid,postpaid,[],mockSources(),second,receipt).expectedJpy,2787)
  const prepaid=setup('full')
  assert.equal(prepareCollection(buyer,prepaid,prepaid,[],mockSources(),input).expectedJpy,2787)
})

test('出荷前残金、製造完了、品質、工場前払、版を独立に判定',()=>{
  const current=setup('half')
  const a=prepareCollection(buyer,current,current,[],mockSources(),input)
  const pre=reconcileCollections(current,[a],certified(charge),ready)
  assert.ok(pre.funded && pre.manufacture && !pre.ship)
  const b=prepareCollection(buyer,current,current,[a],certified(charge),second)
  const source=mockSources([reported(charge)],[charge],[confirmed(charge),confirmed(paidAttempt(b))])
  const check=(overrides:Partial<ProductionChecks>)=>reconcileCollections(current,[a,b],source,{...ready,...overrides})
  assert.ok(check({}).ship)
  assert.ok(!check({quality:false}).ship && !check({productionComplete:false}).ship)
  assert.ok(!check({factoryShipmentPayment:false}).ship)
  for(const change of [{seq:2},{specification:false},{proof:false},{factoryAdvance:false}]){
    const r=check(change)
    assert.ok(!r.manufacture && !r.ship)
  }
  assert.throws(()=>prepareCollection(buyer,current,current,[a,b],source,{...input,requestId:'Q3'}))
})

test('銀行の一部入金は不足分のみ、過入金・同一明細・申告だけなら保留',()=>{
  const bank=prepareCollection(buyer,order,order,[],mockSources(),{...input,method:'bank'})
  const partial=paidAttempt(bank,{paidJpy:900,bankNetJpy:900})
  const source=mockSources([],[],[confirmed(partial)])
  const b=prepareCollection(buyer,order,order,[bank],source,second)
  assert.equal(b.expectedJpy,494)
  const paid=paidAttempt(b)
  const all=mockSources([],[],[confirmed(partial),confirmed(paid)])
  assert.equal(reconcileCollections(order,[bank,b],all).creditedJpy,1394)
  for(const duplicate of [{...confirmed(paid),reportId:confirmed(partial).reportId},
    confirmed({...paid,providerId:partial.providerId}),{...confirmed(paid),statementId:''}]) {
    const r=reconcileCollections(order,[bank,b],mockSources([],[],[confirmed(partial),duplicate]),ready)
    assert.ok(!r.manufacture && r.creditedJpy===900 && r.holds.includes('unverified'))
  }
  const over=paidAttempt(bank,{paidJpy:1500,bankNetJpy:1500})
  assert.deepEqual(reconcileCollections(order,[bank],mockSources([],[],[confirmed(over)])).holds,['overpaid'])
  assert.throws(()=>reconcileCollections(order,[bank],mockSources([],[],[confirmed(over),confirmed(partial)])))
})

test('注文照会は毎回本人で実施、旧版リンク・取消・照会失敗を代替しない',async()=>{
  let current:ApprovedOrder|null=order
  let calls=0
  const operations={nowMs:()=>openedMs,agreement:async(scope:unknown,ref:unknown)=>{
    calls++
    assert.deepEqual(scope,buyer)
    assert.deepEqual(ref,order)
    return current
  }}
  await assert.rejects(reviewCollection(operations,{...buyer,clientId:'other'},order,[],mockSources(),input))
  assert.equal(calls,0)
  const attempt=await reviewCollection(operations,buyer,order,[],mockSources(),input)
  assert.deepEqual(attempt,first)
  current={...order,seq:2}
  await assert.rejects(reviewCollection(operations,buyer,order,[attempt],certified(charge),input))
  current=null
  await assert.rejects(reviewCollection(operations,buyer,order,[],mockSources(),input))
  assert.equal(calls,3)
  const failed={nowMs:()=>openedMs,agreement:async()=>{throw new Error('読込失敗')}}
  await assert.rejects(reviewCollection(failed,buyer,order,[],mockSources(),input),/読込失敗/)
})

test('決済候補の発行と再読は承認版の照会後に有効期間を再確認する',async()=>{
  for (const now of [openedMs-1, input.expiresMs, NaN]) {
    let clock=openedMs
    const ops={agreement:async()=>{clock=now;return order},nowMs:()=>clock}
    await assert.rejects(reviewCollection(ops,buyer,order,[first],mockSources(),input),/期限/)
    await assert.rejects(reviewCollection(ops,buyer,order,[],mockSources(),input),/期限/)
  }
})
