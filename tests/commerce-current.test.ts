import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { confirmCheckout, reviewCart, selectLine, type Payment, type Shop } from '../src/lib/commerce/checkout'
import { draftReceiver, reviewFingerprint, type CheckedDraft } from '../src/lib/commerce/draft'
import { sampleChoices, sampleShop } from './fixtures/commerce'
import { caseId } from './fixtures/commerce-db'
import { expiry, proposal } from './fixtures/commerce-receipt'

function exercise(choices:readonly Shop[] = [sampleShop], factory?:Shop['offer']) {
  const rows:CheckedDraft[] = []
  const {scope} = choices[0]
  const reviewId=factory?.price?.factoryReviewId
  const state = {
    choices:[...choices], nowMs:expiry-1, staged:0, active:true, missingClock:false,
    beforeCheck:() => {}, afterSave:() => {}, sourceReads:0,
  }
  // Each lookup gets a new value. The pending write can only become visible
  // after the recipient has validated the whole selection a second time.
  const receiver = draftReceiver(async operation => {
    const pending:CheckedDraft[] = []
    const result = await operation({
      current:async () => ({
        scope,assignment:{actorId:scope.actorId,clientId:scope.clientId,dealId:caseId},
        deal:{id:caseId,client_id:scope.clientId,simple_status:'quoting',archived_at:state.active ? null : '2027-01-05'},
        choices:structuredClone(state.choices),
        readFactoryOffer:async id => {
          state.sourceReads++
          return factory && id===reviewId ? structuredClone(factory) : null
        },
      }),
      factoryVersions:ids => ids.length===1 && ids[0]===reviewId ? new Map([[reviewId,'original']]) : null,
      factoryNow:state.missingClock ? undefined : () => state.nowMs,
      byRequest:async id => {
        state.beforeCheck()
        return rows.find(r=>r.requestId===id)??null
      },
      bySelection:async (id,key) => rows.find(r=>r.dealId===id && r.selectionKey===key)??null,
      save:async draft => {
        pending.push(draft)
        state.staged++
        state.afterSave()
      },
    })
    rows.push(...pending)
    return result
  })
  return {receiver,rows,state}
}

test('単独価格の直送で仮保存中に見積期限に達したら控えを作らない', async () => {
  const {state,receiver,rows} = exercise()
  const args = await proposal(100,randomUUID())
  state.afterSave = () => {state.nowMs = expiry}
  const result = await receiver.accept(...args)
  assert.deepEqual([result.state,state.staged,rows.length],['quote',1,0])
  assert.equal(await receiver.status(args[0].requestId),null)
})

async function prepare(choices:readonly Shop[], payment:Payment='transfer', plan:string|null=null) {
  const lines = choices.map(shop => {
    const line = selectLine(shop,plan ? 5000 : 100,plan)
    assert.equal(line.state,'line')
    return line
  })
  const summary = reviewCart(choices[0],lines,payment,choices)
  assert.equal(summary.state,'summary')
  const next = confirmCheckout(choices[0],lines,payment,summary.stamp,randomUUID(),choices)
  assert.equal(next.state,'review')
  return [{...next.intent,dealId:caseId},{payment,fingerprint:await reviewFingerprint(summary)}] as const
}

test('単独の直送で時計が欠ける、逆行する、または既に期限に達していれば仮保存しない',async () => {
  const args = await proposal(100,randomUUID())
  for (const ms of [null,NaN,sampleShop.nowMs-1,expiry,expiry+1]) {
    const {receiver,state,rows}=exercise()
    if (ms === null) state.missingClock=true
    else state.nowMs=ms
    const result=await receiver.accept(...args)
    assert.deepEqual([result.state,state.staged,rows.length],['quote',0,0])
  }
  const {receiver,state,rows}=exercise()
  state.afterSave = () => {state.nowMs--}
  assert.equal((await receiver.accept(...args)).state,'quote')
  assert.deepEqual([state.staged,rows.length],[1,0])
})

test('審査済みの同一規格を別デザインで重ねた原本が食い違えば、未選択側の変更でも確定しない',async()=>{
  const args = await prepare([sampleShop])
  const other = sampleChoices[1]
  const {product} = other.offer
  const specification = {...product.specification,fields:{...product.specification.fields,capacity:240}}
  for (const phase of ['beforeCheck','afterSave'] as const) {
    const {receiver,state,rows} = exercise([sampleShop,other])
    state[phase] = () => {
      state.choices[1] = {...other,offer:{...other.offer,product:{...product,specification}}}
    }
    const reply = await receiver.accept(...args)
    assert.deepEqual([reply.state,state.staged,rows.length],['quote',Number(phase==='afterSave'),0])
  }
})

test('同じSKUの別仕様を含む2明細で、受付前・仮保存後に片方だけ変わっても全件を保留',async () => {
  const other=sampleChoices[2]
  assert.equal(other.offer.product.sku,sampleShop.offer.product.sku)
  assert.notEqual(other.offer.product.specRevision,sampleShop.offer.product.specRevision)
  const pair = [sampleShop,other]
  const args = await prepare(pair)
  const changes:Shop[] = [
    {...other,design:null},
    {...other,offer:{...other.offer,packing:{...other.offer.packing!,unitsPerCarton:20}}},
    {...other,offer:{...other.offer,price:{...other.offer.price!,priceRevision:randomUUID()}}},
    {...other,offer:{...other.offer,product:{...other.offer.product,material:'別の素材'}}},
    {...other,addressId:randomUUID()},sampleShop,
  ]
  for (const phase of ['beforeCheck','afterSave'] as const) {
    for (const changed of changes) {
      const {receiver,state,rows} = exercise(pair)
      state[phase] = () => {state.choices[1]=changed}
      const reply=await receiver.accept(...args)
      assert.deepEqual([reply.state,state.staged,rows.length],['quote',Number(phase==='afterSave'),0])
    }
    const {receiver,state,rows}=exercise(pair)
    state[phase] = () => {state.active=false}
    assert.equal((await receiver.accept(...args)).state,'blocked')
    assert.deepEqual([state.staged,rows.length],[Number(phase==='afterSave'),0])
  }
  const {receiver,rows}=exercise(pair)
  assert.equal((await receiver.accept(...args)).state,'review')
  assert.equal(rows[0].lines.length,2)
})

test('箱単価の保管と分割の期限も仮保存後に確認する',async () => {
  const {state,receiver,rows}=exercise()
  const stored=await prepare([sampleShop],'card','DEMO-3-monthly')
  state.afterSave = () => {state.choices=[{...sampleShop,rates:{...sampleShop.rates,cartonMonth:61}}]}
  assert.equal((await receiver.accept(...stored)).state,'quote')
  assert.deepEqual([state.staged,rows.length],[1,0])
  const split=await prepare([sampleShop],'split')
  const deadline=Date.parse(sampleShop.financing!.expiresAt)
  state.nowMs=deadline-1
  state.choices=[sampleShop]
  state.afterSave=()=>{state.nowMs=deadline}
  assert.equal((await receiver.accept(...split)).state,'quote')
  assert.deepEqual([state.staged,rows.length],[2,0])
})

test('工場連動と単独価格が混在しても一方の差替えで全体を取り消す',async () => {
  const price=sampleShop.offer.price!
  const linked = {...sampleShop,offer:{...sampleShop.offer,price:{...price,minimumUnits:100,
    factoryReviewId:randomUUID(),tiers:[price.tiers[0]]}}}
  const pair=[linked,sampleChoices[2]]
  const args=await prepare(pair)
  for (const position of [0,1,null]) {
    const {receiver,state,rows}=exercise(pair,structuredClone(linked.offer))
    if (position!==null) state.afterSave=()=>{state.choices[position]={...pair[position],design:null}}
    const reply=await receiver.accept(...args)
    assert.deepEqual([reply.state,state.staged,rows.length,state.sourceReads],
      [position===null?'review':'quote',1,Number(position===null),2])
  }
})

test('受付の再送は最新条件を再確認し、保存済みの控えは期限後も照会だけ可能', async () => {
  const {receiver,state,rows}=exercise()
  const args=await proposal(100,randomUUID())
  const accepted=await receiver.accept(...args)
  assert.equal(accepted.state,'review')
  assert.deepEqual(await receiver.accept(...args),accepted)
  state.nowMs=expiry
  assert.equal((await receiver.accept(...args)).state,'quote')
  state.missingClock=true
  assert.deepEqual(await receiver.status(args[0].requestId),accepted)
  assert.deepEqual([state.staged,rows.length],[1,1])
  state.active=false
  assert.equal(await receiver.status(args[0].requestId),null)
})
