import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buyer, exerciseNow, order100 as order, sales } from './fixtures/standard-cup'
import type { ApprovedOrder } from '../src/lib/contracts/operations'
import { previewTerms, type ConditionKey } from '../src/lib/process/contract-terms'
import { collectionAccess, mockSources, prepareCollection, readCollections, reconcileCollections, reviewCollection,
  UnresolvedCollection, type CollectionReader, type CollectionRevision, type Payment, type ProductionChecks } from '../src/lib/finance/collections'
import { confirmed, exerciseRecords, exerciseSettlement, paidAttempt, reported } from '../src/lib/finance/exercise'
import { settlementReader } from './fixtures/finance-collections'

const openedMs=Date.parse(exerciseNow)
const input={method:'checkout',requestId:'Q1',openedMs,expiresMs:openedMs+3600000} as const
const second={...input,openedMs:openedMs+100,requestId:'Q2',method:'bank'} as const
const receipt={...order,receiptId:'R1',accepted:true,allShipments:true,acceptedMs:second.openedMs}
const ready:ProductionChecks={...order,specification:true,proof:true,factoryAdvance:true,factoryShipmentPayment:true,quality:true,productionComplete:true}
const first=prepareCollection(buyer,order,order,[],mockSources(),input)
const charge=paidAttempt(first,{merchantFeeJpy:42,bankNetJpy:1352})
const certified=(p: Payment)=>mockSources([reported(p)],[p],[confirmed(p)])

function assigned(reader:CollectionReader){
  const access=collectionAccess(order,reader)
  assert.equal(access.state,'ready')
  return access.key
}

test('前受の再照合は管理者と担当、顧客、案件、注文版が一致するまで記録を読まない',async()=>{
  const reader=settlementReader('normal'),key=assigned(reader)
  const {actor,assignment}=reader.access()
  assert.ok(assignment)
  let reads=0
  reader.read=async()=>{reads++;throw Error('権限外の読取')}
  for(const access of [{actor:null,assignment},{actor:sales,assignment},{actor,assignment:null},
    ...[{actorId:'other'},{dealId:'other'},{clientId:'other'},{agreementId:'other'},{seq:2},{revision:0}]
      .map(patch=>({actor,assignment:{...assignment,...patch}}))]){
    reader.access=()=>access
    assert.notEqual(collectionAccess(order,reader).state,'ready')
    await assert.rejects(readCollections(order,reader,key),/権限/)
  }
  assert.equal(reads,0)
})

test('読取開始後の担当変更、同じ担当への再割当、遅延した旧版、同版の差替え、依頼欠落で保留を解除しない',async()=>{
  const reader=settlementReader('normal'),key=assigned(reader)
  const {actor,assignment}=reader.access()
  assert.ok(assignment)
  const prior=await readCollections(order,reader,key)
  const hold=await readCollections(order,reader,key,prior)
  assert.deepEqual(hold.review.holds,['unverified'])
  const good=exerciseRecords(order,buyer,'settled',openedMs,42)
  for(const response of [{...good,revision:1},{...good,revision:2},{...good,requests:[],revision:3}]){
    reader.read=async()=>response
    await assert.rejects(readCollections(order,reader,key,hold),/履歴|同じ版/)
  }
  reader.read=async()=>({...good,revision:3})
  const pending=readCollections(order,reader,key,hold)
  reader.access=()=>({actor,assignment:{...assignment,revision:2}})
  await assert.rejects(pending,/権限/)
  assert.equal(hold.review.funded,false)
})

test('複合保留の銀行差額だけ解消しても異議・返金・過入金を残し、理由の消えた回答でも解除しない',async()=>{
  const reader=settlementReader('multiple'),key=assigned(reader)
  const firstRead=await readCollections(order,reader,key)
  assert.deepEqual(firstRead.review.holds,['dispute','reversed','overpaid','payout'])
  const next=await readCollections(order,reader,key,firstRead)
  assert.deepEqual(next.review.holds,['dispute','reversed','overpaid'])
  assert.deepEqual([next.review.funded,next.review.manufacture,next.review.ship],[false,false,false])
  const bank=next.requests[0]
  reader.read=async()=>({revision:3,requests:[bank],sources:mockSources([],[],[confirmed(paidAttempt(bank,{version:3}))])})
  await assert.rejects(readCollections(order,reader,key,next),/異議・返金・過入金/)
})

test('別担当や再初期化後に新しい正常額だけで未解消を消さず、旧担当の明細を返さない',async()=>{
  const source=settlementReader('multiple')
  const key=assigned(source)
  const earlier=await readCollections(order,source,key)
  const next=await readCollections(order,source,key,earlier)
  assert.deepEqual(next.review.adjustments,[{expectedJpy:1394,paidJpy:1500,refundJpy:400,disputedJpy:200}])
  assert.equal(next.review.collectedJpy,900)
  const {actor,assignment}=source.access()
  assert.ok(actor && assignment)
  const fresh:CollectionReader={
    ...source,
    access:()=>({actor:{...actor,actorId:'second'},assignment:{...assignment,actorId:'second',revision:2}}),
  }
  await assert.rejects(readCollections(order,fresh,key),/権限/)
  // An apparently healthy replacement reply arrives before the original
  // includes revision 3. The two prior records still apply.
  const bank=next.requests[0]
  const replacement={...fresh,read:async()=>({
    revision:3,requests:[bank],sources:mockSources([],[],[confirmed(paidAttempt(bank,{version:3}))]),
  })}
  for(const reader of [replacement,fresh,{...fresh},source]){
    await assert.rejects(readCollections(order,reader,assigned(reader)),error=>{
      assert.ok(error instanceof UnresolvedCollection)
      assert.deepEqual(error.holds,['dispute','reversed','overpaid'])
      assert.doesNotMatch(JSON.stringify(error),/900|1500|DEMO|exercise-reviewer/)
      return true
    })
  }
  const latest=source.history()[2]
  assert.equal(reconcileCollections(order,latest.requests,latest.sources).funded,true)
})

test('担当の画面に前回の状態がなくても、履歴欠落・差替え・別注文・担当解除で確認済みにしない',async()=>{
  const source=settlementReader('normal')
  await source.read()
  await source.read()
  await source.read()
  const [a,b,c]=source.history()
  const changed={...a.requests[0],order:{...order,dealId:'other'}}
  const dropped={...a,requests:[{...a.requests[0],requestId:'different'}]}
  for(const history of [[],[b,c],[a,a,c],[a,b,{...a,revision:3}],[{...a,requests:[changed]},b,c],[dropped,b,c]]){
    const reader={...source,history:()=>history}
    await assert.rejects(readCollections(order,reader,assigned(reader)))
  }
  const fresh=await readCollections(order,{...source},assigned(source))
  assert.ok(fresh.review.funded)
  const reader={...source,history:()=>{
    reader.access=()=>({actor:null,assignment:null})
    return source.history()
  }}
  await assert.rejects(readCollections(order,reader,assigned(reader)),/権限/)
})

const bankOrder=prepareCollection(buyer,order,order,[],mockSources(),{...input,method:'bank'})
function bankRevision(revision:number,change:Partial<Payment>|null={}):CollectionRevision{
  const bank=change===null?[]:[confirmed(paidAttempt(bankOrder,{version:revision,...change}))]
  return {revision,requests:[bankOrder],sources:mockSources([],[],bank)}
}

test('旧版の原本欠落・別注文・決済先の差替え・同版の訂正・入金版の逆行は後の正常額でも通さない',async()=>{
  for(const change of [null,{clientId:'foreign'},{dealId:'foreign'},{agreementId:'foreign'},
    {seq:2},{requestId:'other'},{providerId:'different'},{version:4},{version:2,bankNetJpy:1393},
    {capturedMs:openedMs+11}]){
    const rows=[bankRevision(1,change),bankRevision(2),bankRevision(3)]
    const reader={...settlementReader('normal'),read:async()=>rows[2],history:()=>rows}
    await assert.rejects(readCollections(order,reader,assigned(reader)),/原本|履歴|同じ版/,JSON.stringify(change))
  }
  // Identical sums do not prove that a different provider is the same receipt.
  const current=bankRevision(1)
  const reader={...settlementReader('normal'),read:async()=>current,
    history:()=>[bankRevision(1,{providerId:'swapped'})]}
  await assert.rejects(readCollections(order,reader,assigned(reader)),/同じ版/)
})

test('決済の旧版は検証済み通知と再取得の両方が必要。取得元ごとに各版を一度だけ読む',async()=>{
  const source=settlementReader('normal')
  await source.read()
  await source.read()
  const head=await source.read()
  const [a,b]=source.history()
  const payment=a.sources.checkout.lookup(a.requests[0])!
  for(const sources of [mockSources([reported(payment)]),mockSources([],[payment]),
    mockSources([reported({...payment,dealId:'other'})],[payment]),mockSources([reported(payment)],[{...payment,agreementId:'other'}]),
    mockSources([reported(payment)],[payment],[confirmed({...payment,dealId:'other',bankNetJpy:1352})])]){
    const reader={...settlementReader('normal'),read:async()=>head,history:()=>[{...a,sources},b,head]}
    await assert.rejects(readCollections(order,reader,assigned(reader)),/原本/)
  }
  const counts=[0,0,0]
  const rows=source.history().map(row=>({...row,sources:{
    bank:{match:(r:typeof first)=>{counts[0]++;return row.sources.bank.match(r)}},
    checkout:{
      lookup:(r:typeof first)=>{counts[1]++;return row.sources.checkout.lookup(r)},
      notifications:(r:typeof first)=>{counts[2]++;return row.sources.checkout.notifications(r)},
    },
  }}))
  const reader={...source,read:async()=>({...rows[2]}),history:()=>rows}
  const result=await readCollections(order,reader,assigned(reader))
  assert.equal(result.review.funded,true)
  assert.deepEqual(counts,[3,3,3])
  assert.deepEqual([a.sources.checkout.lookup(a.requests[0])!.version,
    b.sources.checkout.notifications(b.requests[0])[0].fact.version,b.sources.checkout.lookup(b.requests[0])!.version,
    head.sources.checkout.lookup(head.requests[0])!.version],[1,2,3,4])
})

test('履歴が届く前の返金を忘れず、担当が替わった後の逆行、同版のすり替え、翌版の無根拠な解消を拒否',async()=>{
  const source=settlementReader('normal')
  const {actor,assignment}=source.access()
  assert.ok(actor && assignment)
  const a=bankRevision(1),b=bankRevision(2),refund=bankRevision(3,{refundJpy:200,bankNetJpy:1194})
  const read=(head:CollectionRevision,rows:CollectionRevision[],newActor=false)=>{
    const reader={...source,read:async()=>head,history:()=>rows,
      access:newActor?()=>({actor:{...actor,actorId:'other'},assignment:{...assignment,actorId:'other',revision:2}}):source.access}
    return readCollections(order,reader,assigned(reader))
  }
  assert.ok((await read(a,[a])).review.funded)
  await assert.rejects(read(refund,[a,b]),/履歴/)
  await assert.rejects(read(b,[a,b],true),/履歴/)
  const replacement=bankRevision(3)
  await assert.rejects(read(replacement,[a,b,replacement],true),/同じ版/)
  const held=await read(refund,[a,b,refund],true)
  assert.deepEqual(held.review.holds,['reversed'])
  assert.equal(held.review.funded,false)
  const d=bankRevision(4)
  await assert.rejects(read(d,[a,b,refund,d],true),/異議・返金・過入金/)
})

test('履歴のほうが新しい場合も、返金を観測した後の古い正常額に戻せない',async()=>{
  const source=settlementReader('normal')
  const a=bankRevision(1),b=bankRevision(2),c=bankRevision(3,{refundJpy:200,bankNetJpy:1194})
  const reader={...source,read:async()=>b,history:()=>[a,b,c]}
  await assert.rejects(readCollections(order,reader,assigned(reader)),/履歴/)
  const rewind={...reader,history:()=>[a,b]}
  await assert.rejects(readCollections(order,rewind,assigned(rewind)),/履歴/)
  const changed={...reader,read:async()=>bankRevision(3)}
  await assert.rejects(readCollections(order,changed,assigned(changed)),/同じ版/)
})

for(const [caseName,missing] of [['第2版なし',[]],['第2版の明細なし',[bankRevision(2,null)]]] as const){
  test(`途中の履歴欠落（${caseName}）後も、担当交替で返金の新版を巻き戻せない`,async()=>{
    const source=settlementReader('normal')
    const {actor,assignment}=source.access()
    assert.ok(actor && assignment)
    const a=bankRevision(1),b=bankRevision(2),refund=bankRevision(3,{refundJpy:200,bankNetJpy:1194})
    const read=(head:CollectionRevision,rows:CollectionRevision[],other=true)=>{
      const reader={...source,read:async()=>head,history:()=>rows,
        access:other?()=>({actor:{...actor,actorId:'second'},assignment:{...assignment,actorId:'second',revision:2}}):source.access}
      return readCollections(order,reader,assigned(reader))
    }
    await assert.rejects(read(b,[a,...missing,refund],false),/履歴|原本/)
    await assert.rejects(read(b,[a,b]),/履歴/)
    const replacement=bankRevision(3)
    await assert.rejects(read(replacement,[a,b,replacement]),/同じ版/)
    const held=await read(refund,[a,b,refund])
    assert.equal(held.review.funded,false)
    assert.deepEqual(held.review.holds,['reversed'])
    const next=bankRevision(4)
    await assert.rejects(read(next,[a,b,refund,next]),/異議・返金・過入金/)
  })
}

for(const missingFirst of [true,false]){
  test(`不足分の明細が${missingFirst?'先頭':'末尾'}で欠けても、元の入金の返金と入金版を守る`,async()=>{
    const source=settlementReader('normal')
    const {actor,assignment}=source.access()
    assert.ok(actor && assignment)
    const initial=paidAttempt(bankOrder,{paidJpy:900,bankNetJpy:900})
    const a=bankRevision(1,initial)
    const remainder=prepareCollection(buyer,order,order,[bankOrder],a.sources,second)
    assert.equal(remainder.expectedJpy,494)
    const refund={...initial,version:2,refundJpy:200,bankNetJpy:700}
    const requests=missingFirst?[remainder,bankOrder]:[bankOrder,remainder]
    const b=(prior:Payment,complete=true,revision=2)=>({revision,requests,
      sources:mockSources([],[],[confirmed(prior),...(complete?[confirmed(paidAttempt(remainder))]:[])])})
    const read=(head:CollectionRevision,rows:CollectionRevision[],other=true)=>{
      const reader={...source,read:async()=>head,history:()=>rows,
        access:other?()=>({actor:{...actor,actorId:'second'},assignment:{...assignment,actorId:'second',revision:2}}):source.access}
      return readCollections(order,reader,assigned(reader))
    }
    const partial=b(refund,false)
    await assert.rejects(read(partial,[a,partial],false),/原本/)
    const replaced=b({...initial,version:2})
    await assert.rejects(read(replaced,[a,replaced]),/同じ版/)
    const restored=b(refund)
    const result=await read(restored,[a,restored])
    assert.equal(result.review.funded,false)
    assert.equal(result.review.creditedJpy,1194)
    assert.deepEqual(result.review.holds,['reversed'])
    const c=b({...initial,version:3},true,3)
    await assert.rejects(read(c,[a,restored,c]),/異議・返金・過入金/)
  })
}

test('一部の通知・銀行記録が届かなくても同じ入金版の返金は保持する',async()=>{
  const refunded={...charge,refundJpy:200,bankNetJpy:1152}
  for(const part of [mockSources([],[refunded]),mockSources([reported(refunded)]),mockSources([],[],[confirmed(refunded)])]){
    const reader=settlementReader('normal')
    const read=async(sources:typeof part)=>{
      const row={revision:1,requests:[first],sources}
      return readCollections(order,{...reader,read:async()=>row,history:()=>[row]},assigned(reader))
    }
    await assert.rejects(read(part),/原本/)
    await assert.rejects(read(certified(charge)),/同じ版/)
    assert.deepEqual((await read(certified(refunded))).review.holds,['reversed'])
  }
})

test('銀行明細だけにある過入金を、後の正常額で解消しない',async()=>{
  const excess=paidAttempt(first,{paidJpy:1500,merchantFeeJpy:42,bankNetJpy:1458})
  const paid=paidAttempt(first,{version:2,merchantFeeJpy:42,bankNetJpy:1352})
  const prior={revision:1,requests:[first],sources:mockSources([reported(paid)],[paid],[confirmed(excess)])}
  const corrected={...prior,revision:2,sources:certified(paid)}
  const reader={...settlementReader('normal'),read:async()=>corrected,history:()=>[prior,corrected]}
  await assert.rejects(readCollections(order,reader,assigned(reader)),error=>{
    assert.ok(error instanceof UnresolvedCollection)
    assert.deepEqual(error.holds,['overpaid'])
    return true
  })
})

test('同じ決済の以前の検証済み通知にある異議も、解消根拠なしでは消せない',async()=>{
  const disputed=paidAttempt(first,{disputedJpy:200,bankNetJpy:1194})
  const latest=paidAttempt(first,{version:2})
  const sources=mockSources([reported(disputed),reported(latest)],[latest],[confirmed(latest)])
  const row={revision:1,requests:[first],sources}
  const reader={...settlementReader('normal'),read:async()=>row,history:()=>[row]}
  await assert.rejects(readCollections(order,reader,assigned(reader)),error=>{
    assert.ok(error instanceof UnresolvedCollection)
    assert.deepEqual(error.holds,['dispute'])
    return true
  })
})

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
