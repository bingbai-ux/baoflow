import assert from 'node:assert/strict'
import test from 'node:test'
import { reselect, reviewCart, selectLine, selectionKey } from '../src/lib/commerce/checkout'
import { requestNumber, reviewFingerprint, type CheckedDraft } from '../src/lib/commerce/draft'
import { reviewHistory, type HistoryTransact } from '../src/lib/commerce/history'
import { buyer, order100, priceBook } from './fixtures/standard-cup'
import { sampleChoices, sampleShop } from './fixtures/commerce'
import { proposal } from './fixtures/commerce-receipt'
import { caseId } from './fixtures/commerce-db'
import { historyFixture, setDeadline } from './fixtures/commerce-history'

const {clientId,dealId,agreementId,seq,offerId,round}=order100
async function request(design:'D1'|'D2'='D1') {
  const [intent,confirmation]=await proposal(100,crypto.randomUUID(),buyer,design)
  return [{...intent,dealId:null},confirmation] as const
}
const expiredAt=new Date(sampleShop.nowMs).toISOString()

function exercise(rows:CheckedDraft[]=[]){
  const {state:input,counts:reads,sources,sourceId}=historyFixture()
  const state=Object.assign(input,{target:caseId,assignedTo:String(buyer.actorId),loseReply:false,lookupFails:false,afterSave:()=>{}})
  const counts=Object.assign(reads,{staged:0})
  const transact:HistoryTransact=async run=>{
    const pending:CheckedDraft[]=[]
    const result=await run({
      current:async()=>({scope:buyer,choices:structuredClone(state.choices),
        assignment:{actorId:state.assignedTo,clientId,dealId:state.target},
        deal:{client_id:clientId,id:state.target,simple_status:'quoting',archived_at:null}}),
      factoryNow:()=>state.now,
      ...sources,
      byRequest:async id=>{
        if(state.lookupFails)throw Error('一時的な読取失敗')
        return rows.find(row=>row.requestId===id)??null
      },
      bySelection:async(id,key)=>rows.find(row=>row.dealId===id && row.selectionKey===key)??null,
      save:async draft=>{counts.staged++;pending.push(draft);state.afterSave()},
    })
    rows.push(...pending)
    if(pending.length && state.loseReply)throw Error('模擬の受付応答消失')
    return result
  }
  return {state,counts,rows,transact,open:()=>reviewHistory(transact,sourceId)}
}

test('同じ顧客履歴から新しい下書きだけを1件確認。元の合意と明細は不変',async t=>{
  const {open,state,rows,counts}=exercise()
  const before=structuredClone([state.order,state.basis,state.signed])
  const visible=await historyFixture().sources.workspace()
  assert.ok(!('invoice' in visible.deals[0]) && !('rights' in visible.deals[0]))
  const viewed=await open()
  assert.equal(viewed.state,'ready')
  assert.deepEqual(JSON.parse(JSON.stringify(viewed)),{state:'ready',line:state.basis.line,totalJpy:2787})
  assert.deepEqual([viewed.line.quantity,viewed.line.design?.revision,viewed.line.delivery.kind],[100,'D1','bulk'])
  assert.deepEqual(counts,{workspace:1,basis:1,agreement:1,agreedLine:1,supply:1,staged:0})
  const input=await request()
  assert.equal(await viewed.status(input[0].requestId),null)
  assert.equal(rows.length,0)
  const receipt=await viewed.accept(...input)
  assert.equal(receipt.state,'review')
  assert.equal(receipt.requestId,input[0].requestId)
  assert.ok(requestNumber(receipt.requestId))
  assert.ok(![dealId,agreementId,offerId].includes(receipt.requestId))
  assert.equal(receipt.dealId,caseId)
  assert.equal(rows.length,1)
  assert.deepEqual(rows[0],{state:'checked',requestId:receipt.requestId,dealId:caseId,clientId,
    actorId:buyer.actorId,target:null,lines:[state.basis.line],payment:'transfer',
    selectionKey:selectionKey([state.basis.line]),fingerprint:receipt.fingerprint})
  assert.deepEqual(counts,{workspace:5,basis:5,agreement:5,agreedLine:5,supply:5,staged:1})
  t.diagnostic(JSON.stringify({offscreen:counts,committed:rows.length,explicitDraftDecisions:1,
    orderApprovals:0,screenEvents:null,humanSeconds:null,returnRate:null}))
  assert.equal((await viewed.accept(...input)).state,'blocked')
  const repeated=await open()
  assert.equal(repeated.state,'ready')
  assert.equal((await repeated.accept(...await request())).state,'blocked')
  state.now=Date.parse(priceBook.expiresAt)
  assert.deepEqual(await viewed.status(receipt.requestId),receipt)
  assert.equal(rows.length,1)
  assert.deepEqual([state.order,state.basis,state.signed],before)
})

type State=ReturnType<typeof exercise>['state']

test('合意・仕様・供給・権利・納品は共通。価格期限だけを判定時刻にすると見積だけ',async t=>{
  const {state,counts,open,rows}=exercise()
  const original=structuredClone([state.order,state.basis,state.signed])
  setDeadline(state,expiredAt)
  const held=await open()
  assert.equal(held.state,'quote')
  assert.match(held.reason,/有効な価格/)
  assert.deepEqual(held,{state:'quote',reason:'有効な価格を再確認してください',
    reference:{designRevision:'D1',quantity:100}})
  assert.deepEqual(counts,{workspace:1,basis:1,agreement:1,agreedLine:1,supply:1,staged:0})
  assert.deepEqual([state.order,state.basis,state.signed],original)
  assert.equal(rows.length,0)
  t.diagnostic(JSON.stringify({offscreen:counts,committed:0,explicitDraftDecisions:0,
    orderApprovals:0,screenEvents:null,humanSeconds:null,returnRate:null}))
})

test('履歴外・別法人・別担当・元案件への上書き・合意版違いは受付しない',async()=>{
  for(const patch of [{visible:false},{companyId:caseId},{actorId:caseId},{target:dealId},
    {order:{...order100,seq:seq+1}},{order:{...order100,round:round+1}}]){
    const {state,open,counts,rows}=exercise()
    Object.assign(state,patch)
    assert.equal((await open()).state,'blocked')
    if(!('order' in patch)) assert.equal(counts.basis,0)
    assert.equal(rows.length,0)
  }
})

test('同一価格のD2・数量変更・確定明細欠落・別の提示版を初回照合で拒否',async()=>{
  const d2=selectLine(sampleChoices[1],100,null)
  assert.equal(d2.state,'line')
  assert.equal(d2.grossJpy,order100.invoice.total_jpy)
  assert.equal(d2.selection.design?.revision,'D2')
  const changes:((s:State)=>void)[]=[
    s=>{s.basis={...s.basis,line:{...s.basis.line,design:d2.selection.design}}},
    s=>{s.basis={...s.basis,line:{...s.basis.line,quantity:5000}}},
    s=>{s.signed=null},
    s=>{s.signed={...s.signed!,ref:{...s.signed!.ref,round:round+1}}},
    s=>{s.signed={...s.signed!,ref:{...s.signed!.ref,agreementId:'other'}}},
  ]
  for(const change of changes)for(const expired of [false,true]){
    const {state,open,counts}=exercise()
    if(expired)setDeadline(state,expiredAt)
    change(state)
    const result=await open()
    assert.equal(result.state,'blocked')
    assert.deepEqual(Object.keys(result).sort(),['reason','state'])
    assert.deepEqual([counts.agreedLine,counts.supply,counts.staged],[1,0,0])
  }
})

test('価格表と供給側の期限が同じでも暦・時刻・時差が不正なら明細を返さない',async()=>{
  for(const date of ['2027-02-30T00:00:00Z','2027-01-06T24:00:00Z',
    '2027-02-01T00:00:00+23:59','2027-01-04T24:00:00Z']){
    const {state,open,counts}=exercise()
    setDeadline(state,date)
    const result=await open()
    assert.equal(result.state,'quote')
    assert.deepEqual(Object.keys(result).sort(),['reason','state'])
    assert.equal(counts.staged,0)
  }
})

test('期限切れに別の不一致が重なると見積用のデザイン版・数量も返さない',async()=>{
  const changes:((s:State)=>void)[]=[
    s=>{s.visible=false},s=>{s.actorId=caseId},s=>{s.order={...s.order,seq:2}},
    s=>{s.choices=s.choices.map(c=>({...c,design:c.design&&{...c.design,rights:'pending' as const}}))},
    s=>{s.choices=s.choices.map(c=>({...c,addressId:'other'}))},
    s=>{s.choices=s.choices.map(c=>({...c,rates:{...c.rates,direct:100}}))},
    s=>{s.basis={...s.basis,currentFactoryId:'other'}},s=>{s.supply=null},
    s=>{s.supply=sampleShop.offer},
    s=>{
      const tiers=priceBook.tiers.map(t=>t.quantity===100?{...t,quoteId:'another'}:t)
      const offer={...sampleShop.offer,price:{...priceBook,tiers,expiresAt:expiredAt}}
      s.choices=[{...sampleShop,offer}]
      s.supply=offer
    },
  ]
  const invalid=exercise()
  setDeadline(invalid.state,expiredAt)
  invalid.state.actorId='other'
  await assert.rejects(invalid.open(),/会社と入出庫の記録/)
  assert.deepEqual([invalid.counts.agreedLine,invalid.counts.staged],[0,0])
  for(const change of changes){
    const {state,open,counts}=exercise()
    setDeadline(state,expiredAt)
    change(state)
    const result=await open()
    assert.ok(result.state==='blocked'||result.state==='quote')
    assert.deepEqual(Object.keys(result).sort(),['reason','state'])
    assert.equal(counts.staged,0)
  }
})

test('閲覧後と仮保存中にアクセス、合意、供給、権利、納品先、価格期限が変われば確定しない',async()=>{
  const changes:((state:State)=>void)[]=[
    s=>{s.actorId=caseId},s=>{s.order={...s.order,seq:2}},
    s=>{s.basis={...s.basis,line:{...s.basis.line,design:sampleChoices[1].design}}},
    s=>{s.signed=null},
    s=>{s.basis={...s.basis,currentFactoryId:'another'}},s=>{s.supply=null},
    s=>{s.choices=s.choices.map(c=>({...c,design:c.design&&{...c.design,rights:'pending' as const}}))},
    s=>{s.choices=s.choices.map(c=>({...c,addressId:'other'}))},
    s=>{
      const priceRevision='same-total-new-version'
      const price={...priceBook,priceRevision,tiers:priceBook.tiers.map(t=>({...t,priceRevision}))}
      s.supply={...sampleShop.offer,price}
      s.choices=s.choices.map(c=>c.offer.price?.priceRevision===priceBook.priceRevision
        ? {...c,offer:{...c.offer,price},deliveryPriceRevision:price.priceRevision}:c)
    },
    s=>{s.now=Date.parse(priceBook.expiresAt)},
  ]
  for(const change of changes)for(const staged of [false,true]){
    const {state,rows,counts,open}=exercise()
    const viewed=await open()
    assert.equal(viewed.state,'ready')
    if(staged)state.afterSave=()=>change(state)
    else change(state)
    const result=await viewed.accept(...await request())
    assert.ok(result.state==='quote'||result.state==='blocked')
    assert.deepEqual(Object.keys(result).sort(),['reason','state'])
    assert.equal(counts.staged,staged?1:0)
    assert.equal(rows.length,0)
  }
})

test('保存応答が失われても再送せず、担当者だけが期限後に同じ控えを読める',async()=>{
  const {state,rows,counts,open}=exercise()
  const viewed=await open()
  assert.equal(viewed.state,'ready')
  const [intent,confirmation]=await request()
  assert.equal((await viewed.accept({...intent,approval:true} as typeof intent,confirmation)).state,'blocked')
  assert.equal(rows.length,0)
  state.loseReply=true
  await assert.rejects(viewed.accept(intent,confirmation),/受付応答消失/)
  assert.equal((await viewed.accept(intent,confirmation)).state,'blocked')
  state.now=Date.parse(priceBook.expiresAt)
  state.assignedTo='other'
  assert.equal(await viewed.status(intent.requestId),null)
  state.assignedTo=buyer.actorId
  const {requestId,fingerprint}=rows[0]
  assert.equal(await viewed.status(crypto.randomUUID()),null)
  assert.deepEqual(await viewed.status(intent.requestId),{state:'review',dealId:caseId,requestId,fingerprint})
  assert.deepEqual([counts.staged,rows.length],[1,1])
})

test('元の確認を失った後、合意版だけが変わり受付番号・明細・確認額が一致しても控えを復元しない',async()=>{
  const {state,open,counts,rows}=exercise()
  const original=structuredClone([state.order,state.basis,state.signed])
  const [intent,confirmation]=await request()
  {
    const first=await open()
    assert.equal(first.state,'ready')
    assert.deepEqual([first.line.design?.revision,first.line.quantity,first.totalJpy],['D1',100,2787])
    state.loseReply=true
    await assert.rejects(first.accept(intent,confirmation),/受付応答消失/)
  }
  assert.equal(rows.length,1)
  const saved=structuredClone(rows)
  assert.deepEqual([saved[0].requestId,saved[0].fingerprint],[intent.requestId,confirmation.fingerprint])

  // Only committed rows survive. The regular fixture pins its two independent
  // readers to seq 1, so supply both readers explicitly for the next version.
  const fresh=exercise(rows)
  const next=seq+1
  const ref={clientId,dealId,agreementId,seq:next}
  const current=fresh.state
  assert.ok(current.signed)
  current.order={...current.order,seq:next}
  current.basis={...current.basis,ref:{...current.basis.ref,seq:next}}
  current.signed={...current.signed,ref:{...current.signed.ref,seq:next}}
  const revised=structuredClone([current.order,current.basis,current.signed])
  const reads:number[]=[]
  let lookups=0
  const reopened=await reviewHistory(run=>fresh.transact(tx=>run({...tx,
    agreement:async(scope,key)=>{
      assert.deepEqual([scope,key],[buyer,ref])
      reads.push(key.seq)
      return structuredClone(current.order)
    },
    agreedLine:async(scope,key)=>{
      assert.deepEqual([scope,key],[buyer,{...ref,offerId,round}])
      reads.push(key.seq)
      return structuredClone(current.signed)
    },
    byRequest:async id=>{lookups++;return tx.byRequest(id)},
  })),dealId)
  assert.equal(reopened.state,'ready')
  assert.deepEqual([state.order.seq,...reads],[1,2,2])
  assert.deepEqual([[reopened.line],reopened.totalJpy],[saved[0].lines,2787])
  const {choices}=current
  const entry=reselect(choices[0],reopened.line,choices)
  assert.equal(entry.state,'line')
  const summary=reviewCart(choices[0],[entry],saved[0].payment,choices)
  assert.equal(summary.state,'summary')
  assert.equal(await reviewFingerprint(summary),saved[0].fingerprint)
  assert.equal(await reopened.status(intent.requestId),null)
  assert.deepEqual([counts.staged,fresh.counts.staged,lookups],[1,0,0])
  assert.deepEqual(rows,saved)
  assert.deepEqual([state.order,state.basis,state.signed],original)
  assert.deepEqual([current.order,current.basis,current.signed],revised)
})

test('確認画面の受付番号・合意明細・金額の照合が全て同じときだけ新しい確認を受け付ける',async()=>{
  const {open,rows,counts}=exercise()
  const view=await open()
  assert.equal(view.state,'ready')
  const [intent,terms]=await request()
  const [other,otherTerms]=await request('D2')
  assert.equal((await view.accept(other,otherTerms)).state,'blocked')
  assert.equal((await view.accept(intent,otherTerms)).state,'blocked')
  assert.equal((await view.accept({...intent,dealId},terms)).state,'blocked')
  assert.equal((await view.accept(intent,{...terms,payment:'card'})).state,'blocked')
  for(const requestId of [clientId,dealId,offerId,agreementId,caseId,'']){
    assert.equal((await view.accept({...intent,requestId},terms)).state,'blocked')
  }
  assert.deepEqual([rows.length,counts.staged,counts.agreement],[0,0,1])
  const result=await view.accept(intent,terms)
  assert.deepEqual(result,{state:'review',requestId:intent.requestId,dealId:caseId,fingerprint:terms.fingerprint})
  assert.deepEqual([rows.length,counts.staged],[1,1])
})

test('別案件の申請が拒否・応答不明になっても、担当先を戻して元案件の控えを流用しない',async()=>{
  const {state,open,rows}=exercise()
  const first=await open()
  assert.equal(first.state,'ready')
  const [intent,terms]=await request()
  const receipt=await first.accept(intent,terms)
  assert.equal(receipt.state,'review')
  const denied=await open()
  assert.equal(denied.state,'ready')
  const original=state.signed
  state.signed=null
  assert.equal((await denied.accept(intent,terms)).state,'blocked')
  state.signed=original
  assert.equal(await denied.status(intent.requestId),null)
  const other=crypto.randomUUID()
  for(const failed of [false,true]){
    state.target=other
    const next=await open()
    assert.equal(next.state,'ready')
    assert.equal(await first.status(intent.requestId),null)
    if(failed){
      state.lookupFails=true
      await assert.rejects(next.accept(intent,terms),/一時的な読取失敗/)
      state.lookupFails=false
    }else assert.equal((await next.accept(intent,terms)).state,'blocked')
    state.target=caseId
    assert.equal(await next.status(intent.requestId),null)
    assert.deepEqual(await first.status(intent.requestId),receipt)
    assert.equal(rows.length,1)
  }
})
