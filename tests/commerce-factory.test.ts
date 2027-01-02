import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { confirmCheckout, reviewCart, selectLine, type Shop } from '../src/lib/commerce/checkout'
import { checkDraft, reviewFingerprint, type DraftContext } from '../src/lib/commerce/draft'
import { buyer } from './fixtures/standard-cup'
import { sampleChoices, sampleShop } from './fixtures/commerce'
import { caseId, caseReceiver, prepareCase } from './fixtures/commerce-db'

const until = '2027-01-05T15:00:00Z' // Factory expires first, at midnight in Japan.
const expiry = Date.parse(until)
const first = randomUUID()
const other = randomUUID()
function linked(shop:Shop, factoryReviewId = first) {
  const price = shop.offer.price!
  return {...shop,offer:{...shop.offer,price:{...price,tiers:[price.tiers[0]],
    expiresAt:until,minimumUnits:100,factoryReviewId}}}
}
const source = linked(sampleShop)
const factoryVersions = (ids:readonly string[]) => ids.length===1 && ids[0]===first
  ? new Map([[first,'synthetic-supply-1']]) : null
const {price,packing,product} = source.offer
const legacy:Shop = {...source,offer:{...source.offer,price:{...sampleShop.offer.price!,
  tiers:price.tiers,expiresAt:until,minimumUnits:100}}}
const context:DraftContext = {
  scope:buyer,assignment:{actorId:buyer.actorId,clientId:buyer.clientId,dealId:caseId},
  deal:{id:caseId,client_id:buyer.clientId,simple_status:'quoting',archived_at:null},choices:[source],
}
async function proposal(choices:readonly Shop[], selected = choices) {
  const lines = selected.map(s => {
    const line = selectLine(s,100,null)
    assert.equal(line.state,'line')
    return line
  })
  const summary = reviewCart(choices[0],lines,'transfer',choices)
  assert.equal(summary.state,'summary')
  const next = confirmCheckout(choices[0],lines,'transfer',summary.stamp,randomUUID(),choices)
  assert.equal(next.state,'review')
  return [{...next.intent,dealId:caseId},{payment:summary.payment,fingerprint:await reviewFingerprint(summary)}] as const
}

test('linked books require an opaque review ID and minimum, bound to the review but absent from the intent', async () => {
  for (const change of [
    {factoryReviewId:undefined},{factoryReviewId:null},{factoryReviewId:''},{factoryReviewId:'supplier'},
    {minimumUnits:undefined},{minimumUnits:null},{minimumUnits:0},{minimumUnits:101},
  ]) {
    const shop = {...source,offer:{...source.offer,price:{...price,...change}}} as Shop
    assert.equal(selectLine(shop,100,null).state,'quote')
  }
  const [intent,confirmation] = await proposal([source])
  assert.ok(!JSON.stringify(intent).includes(first))
  for (const shop of [legacy,linked(sampleShop,other)]) {
    const [same,changed] = await proposal([shop])
    assert.deepEqual(intent.lines,same.lines)
    assert.notEqual(confirmation.fingerprint,changed.fingerprint)
    assert.equal((await checkDraft({...context,choices:[shop],readFactoryOffer:async()=>shop.offer},
      intent,confirmation)).state,'quote')
  }
  const claimed = {...intent,lines:[{...intent.lines[0],factoryReviewId:first}]}
  let reads = 0
  const ctx = {...context,readFactoryOffer:async()=>{reads++;return source.offer}}
  assert.equal((await checkDraft(ctx,claimed,confirmation)).state,'blocked')
  assert.equal((await checkDraft({...ctx,assignment:{...ctx.assignment,actorId:randomUUID()}},intent,confirmation)).state,'blocked')
  assert.equal(reads,0)
  const assigned = await checkDraft({...context,readFactoryOffer:async(id,binding)=>{
    assert.equal(id,first)
    assert.deepEqual(binding,{scope:buyer,dealId:caseId})
    return source.offer
  }},intent,confirmation)
  assert.equal(assigned.state,'checked')
})

test('older and separate exercise prices do not inherit a factory lookup from an unselected line', async () => {
  const unused = linked(sampleChoices[1])
  for (const plain of [legacy,sampleShop]) {
    const choices = [unused,plain]
    const args = await proposal(choices,[plain])
    assert.equal((await checkDraft({...context,choices},...args)).state,'checked')
    let reads = 0
    const checked = await checkDraft({...context,choices,readFactoryOffer:async()=>{reads++;return null}},...args)
    assert.equal(checked.state,'checked')
    assert.equal(reads,0)
  }
})

test('read each selected review once and hold the entire cart on disagreement, including reused IDs', async () => {
  const paired = linked(sampleChoices[1])
  const second = linked(sampleChoices[3],other)
  const choices = [source,paired,second,sampleChoices[2]]
  const args = await proposal(choices)
  const seen:string[] = []
  const checked = await checkDraft({...context,choices,readFactoryOffer:async id=>{
    seen.push(id)
    if (id === other) return structuredClone(second.offer)
    return {price,packing,product}
  }},...args)
  assert.deepEqual(seen,[first,other])
  assert.equal(checked.state,'checked')
  assert.equal(checked.lines.length,4)
  assert.ok(!JSON.stringify(checked).includes(first))
  const partial = await checkDraft({...context,choices,readFactoryOffer:async id=>id===first ? source.offer : null},...args)
  assert.equal(partial.state,'quote')
  const conflict = [source,linked(sampleChoices[3])]
  const conflicting = await checkDraft({...context,choices:conflict,readFactoryOffer:async()=>source.offer},
    ...await proposal(conflict))
  assert.equal(conflicting.state,'quote')
})

test('a missing, failed or different factory source cannot save, even under the same revision and gross total', async () => {
  const db = new PGlite()
  try {
    await prepareCase(db)
    const args = await proposal([source])
    const catalog = () => [source]
    const receiver = (readFactoryOffer?: DraftContext['readFactoryOffer']) =>
      caseReceiver(db,{catalog,readFactoryOffer,factoryNow:()=>source.nowMs,factoryVersions})
    assert.equal((await receiver().accept(...args)).state,'quote')
    const failed = await receiver(async()=>{throw Error('private reference')}).accept(...args)
    assert.equal(failed.state,'quote')
    assert.doesNotMatch(JSON.stringify(failed),/private reference/)
    const variants:(Shop['offer'] | null)[] = [
      null, legacy.offer, {...source.offer,price:null}, {...source.offer,packing:null},
      {...source.offer,product:{...product,basis:{...product.basis,reference:'different'}}},
      {...source.offer,product:{...product,specification:{...product.specification,
        fields:{...product.specification.fields,rim:92}}}},
      {...source.offer,packing:{...packing!,grossGrams:1400}},
      ...[{factoryReviewId:other},{priceRevision:randomUUID()},{clientId:randomUUID()},
        {expiresAt:'2027-01-05T15:00:01Z'},{minimumUnits:99},
        {tiers:[{...price.tiers[0],quoteId:randomUUID()}]},{tiers:[{...price.tiers[0],unitJpy:25.3}]}]
        .map(change=>({...source.offer,price:{...price,...change}})),
    ]
    for (const changed of variants) {
      const value = await receiver(async()=>changed).accept(...args)
      assert.equal(value.state,'quote')
    }
    assert.equal(await receiver().status(args[0].requestId),null)
    assert.deepEqual((await db.query('select request_id from exercise_review')).rows,[])
  } finally { await db.close() }
})

test('recheck the catalog after a delayed factory read, including exact expiry and a stripped link, before saving once', async () => {
  const db = new PGlite()
  try {
    await prepareCase(db)
    const args = await proposal([source])
    const early = {...source,nowMs:expiry-1}
    let current:Shop = early
    let resume:Shop = early
    let reads = 0
    const receiver = caseReceiver(db,{catalog:()=>[current],factoryNow:()=>current.nowMs,factoryVersions,readFactoryOffer:async id=>{
      reads++
      await Promise.resolve()
      current = resume
      return id === first ? structuredClone(source.offer) : null
    }})
    for (const after of [
      {...early,nowMs:expiry}, {...early,nowMs:expiry+1}, {...legacy,nowMs:expiry-1}, {...early,design:null},
    ]) {
      current = early
      resume = after
      assert.equal((await receiver.accept(...args)).state,'quote')
      assert.equal(await receiver.status(args[0].requestId),null)
    }
    assert.equal(reads,4)
    current = resume = early
    const saved = await receiver.accept(...args)
    assert.equal(saved.state,'review')
    assert.deepEqual(await receiver.accept(...args),saved)
    assert.equal(reads,8)
    current = {...early,nowMs:expiry}
    assert.equal((await receiver.accept(...args)).state,'quote')
    assert.deepEqual(await receiver.status(args[0].requestId),saved)
    assert.equal(reads,8)
    const drafts = (await db.query('select draft from exercise_review')).rows
    assert.equal(drafts.length,1)
    assert.ok(!JSON.stringify(drafts).includes(first))
  } finally { await db.close() }
})

test('a stale catalog cannot save a changed original or cross the factory deadline during a write', async () => {
  const db = new PGlite()
  try {
    await prepareCase(db)
    const early = {...source,nowMs:expiry-10}
    const args = await proposal([early])
    const catalog = () => [early]
    const count = async () => (await db.query<{n:number}>('select count(*)::int as n from exercise_review')).rows[0].n
    const unchanged = async () => source.offer
    for (const clock of [undefined,()=>NaN,()=>{throw Error('unavailable')},()=>expiry,()=>expiry+1]) {
      const receiver = caseReceiver(db,{catalog,readFactoryOffer:unchanged,factoryNow:clock,factoryVersions})
      assert.equal((await receiver.accept(...args)).state,'quote')
      assert.equal(await count(),0)
    }
    for (const change of ['withdraw','carton','expired','backwards','read failed','clock failed']) {
      let reads = 0
      const factoryNow = () => {
        if (reads < 2) return expiry-1
        if (change === 'clock failed') throw Error('unavailable')
        return change === 'expired' ? expiry : change === 'backwards' ? expiry-2 : expiry-1
      }
      const receiver = caseReceiver(db,{catalog,factoryNow,factoryVersions,readFactoryOffer:async () => {
        if (++reads === 1) return structuredClone(source.offer)
        if (change === 'read failed') throw Error('private original')
        if (change === 'withdraw') return null
        if (change === 'carton') return {...source.offer,packing:{...packing!,grossGrams:1600}}
        return source.offer
      }})
      assert.equal((await receiver.accept(...args)).state,'quote',change)
      assert.equal(reads,2,change)
      assert.equal(await receiver.status(args[0].requestId),null,change)
      assert.equal(await count(),0,change)
    }
    const valid = caseReceiver(db,{catalog,readFactoryOffer:unchanged,factoryNow:()=>expiry-1,factoryVersions})
    const saved = await valid.accept(...args)
    assert.equal(saved.state,'review')
    let reads = 0
    const retry = caseReceiver(db,{catalog,factoryNow:()=>expiry-1,factoryVersions,
      readFactoryOffer:async()=>++reads === 1 ? source.offer : null})
    assert.equal((await retry.accept(...args)).state,'quote')
    assert.equal(reads,2)
    assert.deepEqual(await retry.status(args[0].requestId),saved)
    assert.equal(await count(),1)
  } finally { await db.close() }
})

test('保存直前に2行目・時計・担当の照合中に原本が変われば全件取消し、正常な再送は1件だけ',async()=>{
  const second=linked(sampleChoices[3],other)
  const choices=[source,second]
  const args=await proposal(choices)
  const results=[]
  for(const change of ['second','clock','actor','unchanged']){
    const db=new PGlite()
    try{
      await prepareCase(db)
      const scope={...buyer,actorId:String(buyer.actorId)}
      const originals=new Map([[first,'original A'],[other,'original B']])
      let reads=0,clocks=0,hit=false
      const receiver=caseReceiver(db,{
        scope,catalog:()=>choices,
        readFactoryOffer:async id=>{
          reads++
          return id===first ? source.offer : second.offer
        },
        factoryVersions:(ids,assigned)=>{
          if(ids.length!==2 || !ids.includes(first) || !ids.includes(other) ||
              assigned.scope.actorId!==buyer.actorId || assigned.scope.clientId!==buyer.clientId ||
              assigned.dealId!==caseId)return null
          // A change while authorizing the second ID must be visible in the
          // snapshot of the whole selection. Never cache the first ID early.
          if(reads===4 && ids[1]===other && change==='second'){
            hit=true
            originals.set(first,'replaced A')
          }
          return new Map(originals)
        },
        factoryNow:()=>{
          if(reads===4 && ++clocks===2){
            if(change==='clock'){hit=true;originals.set(first,'replaced A')}
            if(change==='actor'){hit=true;scope.actorId=randomUUID()}
          }
          return source.nowMs
        },
      })
      const saved=await receiver.accept(...args)
      if(change==='unchanged')assert.deepEqual(await receiver.accept(...args),saved)
      else assert.ok(hit,change)
      results.push([change,saved.state,(await db.query('select 1 from exercise_review')).rows.length])
    }finally{await db.close()}
  }
  assert.deepEqual(results,[['second','quote',0],['clock','quote',0],['actor','blocked',0],['unchanged','review',1]])
})

test('a change during the last asynchronous read invalidates every linked line in the staged draft', async () => {
  const db = new PGlite()
  try {
    await prepareCase(db)
    const second = linked(sampleChoices[3],other)
    const choices = [source,second]
    const args = await proposal(choices)
    const factory = async (id:string) => id === first ? source.offer : second.offer
    const options = {catalog:()=>choices,readFactoryOffer:factory,factoryNow:()=>source.nowMs}
    for (const factoryVersions of [
      undefined,()=>null,()=>{throw Error('private version')},
      ()=>new Map([[first,'A']]),()=>new Map([[first,'A'],[other,'  ']]),
      ()=>new Map([[first,'A'],[randomUUID(),'B']]),()=>new Map([[first,'A'],[other,'B'],[randomUUID(),'C']]),
    ]) {
      const receiver = caseReceiver(db,{...options,factoryVersions})
      assert.equal((await receiver.accept(...args)).state,'quote')
    }
    for (const phase of ['last read','catalog','resolve','expired on resolve','missing','failed']) {
      let original = 'first private generation'
      let reads = 0
      let now = source.nowMs
      const versions:string[][] = []
      const receiver = caseReceiver(db,{
        factoryVersions:(ids,assigned)=>{
          versions.push([...ids])
          if (assigned.scope.actorId !== buyer.actorId || assigned.scope.clientId !== buyer.clientId ||
            assigned.dealId !== caseId) return null
          if (reads === 4 && phase === 'missing') return null
          if (reads === 4 && phase === 'failed') throw Error('private version')
          return new Map([[first,original],[other,'second private generation']])
        },
        readFactoryOffer:async id=>{
          const copy = structuredClone(await factory(id))
          if (++reads === 4 && phase === 'last read') original = 'replaced'
          return copy
        },
        catalog:()=>{
          if (reads === 4 && phase === 'catalog') original = 'replaced'
          return choices
        },
        factoryNow:()=>{
          if (reads === 4 && phase === 'resolve') queueMicrotask(()=>{ original = 'replaced' })
          if (reads === 4 && phase === 'expired on resolve') queueMicrotask(()=>{ now = expiry })
          return now
        },
      })
      const result = await receiver.accept(...args)
      assert.equal(result.state,'quote',phase)
      assert.equal(reads,4,phase)
      assert.deepEqual(versions,[[first,other],[first,other]])
      assert.doesNotMatch(JSON.stringify(result),/private|replaced/)
      assert.equal(await receiver.status(args[0].requestId),null)
      assert.equal((await db.query('select 1 from exercise_review')).rows.length,0)
    }
    let reversed=false
    const valid = caseReceiver(db,{...options,factoryVersions:()=>{
      reversed=!reversed
      const rows:[string,string][]=[[first,'private A'],[other,'private B']]
      return new Map(reversed?rows.reverse():rows)
    }})
    const receipt = await valid.accept(...args)
    assert.equal(receipt.state,'review')
    const rows = (await db.query('select draft from exercise_review')).rows
    assert.equal(rows.length,1)
    assert.doesNotMatch(JSON.stringify([rows,receipt]),/private/)
  } finally { await db.close() }
})
