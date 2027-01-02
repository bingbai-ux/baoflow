import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { changeUsageDeclaration, createUsageExercise, readUsageStatement, type UsageContext, type UsageExercise, type UsageOriginals } from '../src/lib/commerce/usage'
import { sampleUsageContext, sampleUsageDirectory } from './fixtures/commerce-usage'
import { sampleShop, sampleChoices } from './fixtures/commerce'

const context = sampleUsageContext()
const { permission } = context
const share = { kind:'share', agreed:true, usage:{text:'100.01',period:'day'} } as const
const withdraw = { kind:'withdraw' } as const

test('share one exact all-site estimate, independent of displayed rate, and erase the amount on withdrawal', () => {
  const book = createUsageExercise(() => context)
  const initial = book.read()
  assert.equal(initial.current,null)
  assert.deepEqual(initial.history,[])
  const first = book.change(initial.expected,share)
  const { clientId, sku, specRevision, packingRevision, unit, consentId, consentRevision, evidenceId } = permission
  assert.deepEqual(first.current,{ clientId,sku,specRevision,packingRevision,unit,consentId,consentRevision,evidenceId,
    revision:1, source:'declared-estimate', scope:'all-sites', recordedAt:'2027-01-05T00:00:00.000Z',
    period:'day', quantity:10001, scale:100 })
  assert.throws(() => book.change(initial.expected,share))
  assert.throws(() => book.change(initial.expected,withdraw))
  for (const patch of [{consentId:randomUUID()},{evidenceId:randomUUID()},{consentRevision:2},{extra:1}])
    assert.throws(() => book.change({...first.expected,...patch},withdraw))
  Object.assign(first.current!,{quantity:42})
  Object.assign(first.history[0],{kind:'withdraw'})
  assert.equal(book.read().current?.quantity,10001)
  const updated = book.change(first.expected,{...share,usage:{text:'0.000001',period:'month'}})
  assert.equal(updated.current?.quantity,1)
  assert.equal(updated.current?.scale,1000000)
  assert.equal(updated.current?.period,'month')
  assert.equal(updated.current?.revision,2)
  assert.throws(() => book.change(first.expected,withdraw))
  const revoked = book.change(updated.expected,withdraw)
  assert.equal(revoked.current,null)
  assert.deepEqual(revoked.history.map(h => [h.kind,h.revision]),[['share',1],['share',2],['withdraw',3]])
  assert.doesNotMatch(JSON.stringify(book.read()),/quantity|scale|10001|period|actorId/)
  assert.throws(() => book.change(revoked.expected,withdraw))
  assert.throws(() => book.change(updated.expected,share))
})

test('blank, unknown, malformed, nonconsensual and caller-supplied identity or authority produce no estimate', () => {
  const book = createUsageExercise(() => context)
  const initial = book.read()
  const invalid = ['', '0', '0.0', '  ', '-1', '1e2', '0.0000001', '9999999999.111111', 'Infinity', 42, null, undefined]
  for (const command of [
    ...invalid.map(text => ({...share,usage:{text,period:'day'}})), null, undefined,
    {...share,agreed:false}, {...share,agreed:'true'}, {...share,approved:true},
    {...share,actorId:permission.actorId}, {...share,revision:1}, {...share,usage:null},
    {...share,usage:{...share.usage,period:'week'}}, {...share,usage:{...share.usage,siteId:randomUUID()}},
  ]) assert.throws(() => book.change(initial.expected,command as Parameters<UsageExercise['change']>[1]))
  assert.deepEqual(book.read(),initial)
})

test('buyer, actor, SKU, specification, unit, packing and scope are looked up afresh on read and write', () => {
  let current: UsageContext | null = context
  const book = createUsageExercise(() => current)
  const first = book.change(book.read().expected,share)
  const foreign = randomUUID()
  const invalid = [
    {actorId:foreign}, {clientId:foreign}, {scope:'one-site'}, {purpose:'marketing'}, {sku:'another'},
    {unit:'枚'}, {specRevision:'stale'}, {packingRevision:'stale'}, {consentId:foreign}, {evidenceId:foreign},
    {untilMs:permission.untilMs+1}, {fromMs:permission.untilMs}, {consentRevision:0}, {consentRevision:1.5},
  ]
  for (const bad of [
    null, {...context,scope:{...context.scope,role:'sales'}}, {...context,offer:sampleChoices[2].offer},
    {...context,offer:{...context.offer,packing:null}}, {...context,nowMs:context.nowMs-1},
    ...invalid.map(change => ({...context,permission:{...permission,...change}})),
    {...context,scope:{...context.scope,actorId:foreign},permission:{...permission,actorId:foreign}},
    {...context,scope:{...context.scope,clientId:foreign},permission:{...permission,clientId:foreign}},
  ]) {
    current = bad as UsageContext | null
    assert.throws(() => book.read())
    assert.throws(() => book.change(first.expected,withdraw))
  }
  current = context
  assert.deepEqual(book.read(),first)
})

test('expiry, revocation and changed consent version invalidate once and never revive an old estimate', () => {
  for (const reason of ['expiry','revocation','revision'] as const) {
    let current = {...context,nowMs:permission.fromMs-1}
    const book = createUsageExercise(() => current)
    const early = book.read()
    assert.equal(early.available,false)
    assert.throws(() => book.change(early.expected,share))
    current = {...current,nowMs:permission.fromMs}
    const first = book.change(book.read().expected,share)
    current = {...current,nowMs:permission.untilMs-1}
    assert.deepEqual(book.read().current,first.current)
    current = reason === 'expiry' ? {...current,nowMs:permission.untilMs} :
      {...current,permission:{...permission,...(reason === 'revocation' ? {active:false} : {consentRevision:2})}}
    assert.throws(() => book.change(first.expected,share))
    const invalid = book.read()
    assert.equal(invalid.current,null)
    assert.equal(invalid.available,reason === 'revision')
    assert.deepEqual(invalid.history.map(h => h.kind),['share','invalidated'])
    if (reason === 'revocation') {
      current = {...current,permission}
      assert.equal(book.read().available,false)
      assert.throws(() => book.change(invalid.expected,share))
    }
    current = {...current,permission:{...permission,consentId:randomUUID(),consentRevision:3,untilMs:permission.untilMs+1}}
    const renewed = book.read()
    assert.equal(renewed.current,null)
    assert.throws(() => book.change(invalid.expected,share))
    assert.equal(book.change(renewed.expected,share).current?.consentRevision,3)
    current = {...current,permission}
    assert.throws(() => book.read())
  }
})

test('designs can share a declared rate only for the same buyer, product, specification and packing', () => {
  const lookup = sampleUsageDirectory()
  const first = lookup(sampleShop)!
  assert.equal(lookup(sampleChoices[1]),first)
  first.change(first.read().expected,share)
  assert.equal(lookup(sampleChoices[1])?.read().current?.quantity,10001)
  for (const other of sampleChoices.slice(2)) assert.equal(lookup(other)?.read().current,null)
  const foreign = {...sampleShop,scope:{...sampleShop.scope,actorId:randomUUID()}}
  assert.equal(lookup(foreign),undefined)
  assert.throws(() => sampleUsageContext(foreign))
  assert.equal(lookup({...sampleShop,offer:{...sampleShop.offer}}),undefined)
  assert.throws(() => sampleUsageContext({...sampleShop,offer:{...sampleShop.offer}}))
})

test('known revocation and expiry survive simultaneous catalog failure or inconsistent timestamps', () => {
  const broken = { ...context.offer,packing:null }
  for (const invalid of [
    {...context,permission:{...permission,active:false},offer:broken},
    {...context,permission:{...permission,untilMs:context.nowMs}},
    {...context,permission:{...permission,active:false,untilMs:context.nowMs}},
    {...context,nowMs:permission.untilMs,offer:broken},
    {...context,nowMs:NaN,permission:{...permission,active:false}},
  ]) {
    let current: UsageContext = context
    const book = createUsageExercise(() => current)
    const first = book.change(book.read().expected,share)
    current = invalid
    assert.throws(() => book.read())
    current = context
    const restored = book.read()
    assert.equal(restored.available,false)
    assert.equal(restored.current,null)
    assert.deepEqual(restored.history.map(h => h.kind),['share','invalidated'])
    assert.equal(restored.history[1].recordedAt,Number.isNaN(invalid.nowMs) ? null : new Date(invalid.nowMs).toISOString())
    assert.throws(() => book.change(first.expected,share))
    assert.throws(() => book.change(restored.expected,share))
    current = {...context,permission:{...permission,consentRevision:2}}
    assert.equal(book.read().current,null)
    assert.equal(book.change(book.read().expected,share).current?.consentRevision,2)
  }
})

test('same revision cannot silently change product or packing, other readers cannot cancel the original grant', () => {
  let current = context
  const book = createUsageExercise(() => current)
  const first = book.change(book.read().expected,share)
  const { product, packing } = context.offer
  const spec = product.specification
  assert.ok(packing)
  for (const change of [
    {product:{...product,specification:{...spec,drawing:null}}},
    {product:{...product,specification:{...spec,fields:{...spec.fields,capacity:240}}}},
    {product:{...product,basis:{...product.basis,reference:'revoked'}}},
    {packing:{...packing,unitsPerCarton:200}},
    {packing:{...packing,grossGrams:100}},
    {packing:{...packing,outerMm:{...packing.outerMm,length:250}}},
    {packing:{...packing,basis:{...packing.basis,reference:'another'}}},
  ]) {
    current = {...context,offer:{...context.offer,...change}}
    assert.throws(() => book.read())
    assert.throws(() => book.change(first.expected,share))
  }
  for (const change of [{actorId:randomUUID()},{clientId:randomUUID()},{consentId:randomUUID()},{consentRevision:0}]) {
    current = {...context,scope:{...context.scope,...change},permission:{...permission,...change,active:false}}
    assert.throws(() => book.read())
  }
  current = context
  assert.deepEqual(book.read(),first)
  const altered = {...sampleShop,nowMs:Date.parse('2027-03-01')}
  assert.equal(sampleUsageDirectory()(altered),undefined)
  assert.throws(() => sampleUsageContext(altered))
})

test('価格のない承認済商品でも本人が全拠点の申告を改版・撤回。古い版や別の本人では更新しない',async()=>{
  // In-memory projections of the two issuers only. No real approval or stock.
  const {scope,nowMs}=context
  const {product,packing}=context.offer
  assert.ok(packing)
  const offer={
    product:{...product,basis:{kind:'approved' as const,reference:'test-product'}},
    packing:{...packing,basis:{kind:'approved' as const,reference:'test-packing'}},
  }
  const ctx={scope,permission,offer,nowMs}
  const {evidenceId,consentId,consentRevision}=permission
  const initial={evidenceId,consentId,consentRevision,revision:0}
  let row:Parameters<typeof changeUsageDeclaration>[1]={
    scope:structuredClone(scope),master:structuredClone(offer),expected:initial,available:true,current:null,
  }
  const consent=new AbortController()
  let edition=new AbortController()
  const read=()=>readUsageStatement(scope,offer,{
    nowMs:()=>nowMs,permission:async()=>({record:permission,invalidated:consent.signal}),
    declaration:async()=>({record:row,invalidated:edition.signal}),
  })
  // The issuer applies each transition to its current row, never a caller's copy.
  function change(expected:typeof initial,command:Parameters<typeof changeUsageDeclaration>[3]){
    const next=changeUsageDeclaration(ctx,row,expected,command)
    edition.abort()
    edition=new AbortController()
    row={...row,...next}
    return next
  }
  const first=change(initial,share)
  assert.equal(initial.revision,0)
  const seen=await read()
  assert.ok(seen)
  assert.deepEqual(seen.statement,first.current)
  assert.deepEqual([seen.statement.quantity,seen.statement.scale,seen.statement.revision],[10001,100,1])
  const stale=first.expected
  const second=change(stale,{...share,usage:{period:'month',text:'3000.30'}})
  assert.ok(seen.invalidated.aborted)
  assert.deepEqual([second.current?.period,second.current?.quantity,second.expected.revision],['month',300030,2])
  assert.throws(()=>change(stale,withdraw))
  for(const identity of [{actorId:randomUUID()},{clientId:randomUUID()}])
    assert.throws(()=>changeUsageDeclaration({...ctx,scope:{...scope,...identity},
      permission:{...permission,...identity}},row,second.expected,withdraw))
  const other={...offer,packing:{...offer.packing,unitsPerCarton:packing.unitsPerCarton+1}}
  for(const invalid of [context,{...ctx,offer:other},{...ctx,permission:{...permission,consentRevision:2}},
    {...ctx,nowMs:permission.untilMs},{...ctx,permission:{...permission,active:false}}])
    assert.throws(()=>changeUsageDeclaration(invalid,row,second.expected,share))
  assert.deepEqual((await read())?.statement,second.current)
  const last=change(second.expected,withdraw)
  assert.deepEqual(last,{available:true,current:null,expected:{...initial,revision:3}})
  assert.equal(await read(),null)
  assert.throws(()=>change(second.expected,share))
})

test('補充照会は独立した同意と申告の最新版を保持し、同じ使用ペースの書き直しも区別する',async()=>{
  const {scope,offer,nowMs}=context
  const book=createUsageExercise(()=>context)
  const master=structuredClone({product:offer.product,packing:offer.packing})
  let grant=structuredClone(permission),consent=new AbortController(),notice=new AbortController()
  const originals:UsageOriginals={
    nowMs:()=>nowMs,
    permission:async()=>({record:grant,invalidated:consent.signal}),
    declaration:async()=>{
      const {available,current,expected}=book.read()
      return {record:{scope,master,available,current,expected},invalidated:notice.signal}
    },
  }
  const read=()=>readUsageStatement(scope,offer,originals)
  assert.equal(await read(),null)
  const day=book.change(book.read().expected,{...share,usage:{period:'day',text:'10'}})
  const first=await read()
  assert.ok(first)
  assert.deepEqual(first.statement,day.current)
  assert.doesNotMatch(JSON.stringify(first.statement),/actorId|master|price|history|text|locationId/)
  const month=book.change(day.expected,{...share,usage:{period:'month',text:'300'}})
  notice.abort()
  assert.ok(first.invalidated.aborted)
  notice=new AbortController()
  const next=await read()
  assert.ok(next)
  assert.deepEqual(next.statement,month.current)
  assert.deepEqual([next.statement.period,next.statement.quantity,next.statement.revision],['month',300,2])
  consent.abort()
  assert.ok(next.invalidated.aborted)
  consent=new AbortController()
  grant={...grant,active:false}
  assert.equal(await read(),null)
  grant={...grant,active:true,consentRevision:2}
  assert.equal(await read(),null)
})

test('別人・別会社・梱包変更・出庫の混入・照会中の差し替えでは全拠点の申告を渡さない',async()=>{
  const {scope,offer,nowMs}=context
  const book=createUsageExercise(()=>context)
  const {current,expected,available}=book.change(book.read().expected,share)
  assert.ok(current&&offer.packing)
  const master=structuredClone({product:offer.product,packing:offer.packing})
  const record={scope,master,current,expected,available}
  const consent=new AbortController(),notice=new AbortController()
  let reads=0
  const source:UsageOriginals={
    nowMs:()=>nowMs,
    permission:async()=>({record:permission,invalidated:consent.signal}),
    declaration:async()=>{reads++;return {record,invalidated:notice.signal}},
  }
  for(const owner of [{...scope,clientId:randomUUID()},{...scope,actorId:randomUUID()}])
    assert.equal(await readUsageStatement(owner,offer,source),null)
  assert.equal(await readUsageStatement(scope,sampleChoices[2].offer,source),null)
  assert.equal(await readUsageStatement(scope,offer,{...source,nowMs:()=>permission.untilMs}),null)
  assert.equal(reads,0)
  const read=(declaration:UsageOriginals['declaration'])=>readUsageStatement(scope,offer,{...source,declaration})
  const changed={...master,packing:{...master.packing,unitsPerCarton:200}}
  for(const patch of [{master:changed},{scope:{...scope,actorId:randomUUID()}},
    {current:{...current,source:'dispatch-estimate'}},{current:{...current,scope:'stock-item'}},
    {expected:{...expected,revision:2}}]){
    assert.equal(await read(async()=>({record:{...record,...patch} as typeof record,invalidated:notice.signal})),null)
  }
  assert.equal(await read(async()=>{
    const revision=++reads
    return {record:{...record,current:{...current,revision},expected:{...expected,revision}},invalidated:notice.signal}
  }),null)
  assert.equal(reads,2)
  assert.equal(await read(async key=>{consent.abort();return source.declaration(key)}),null)
})
