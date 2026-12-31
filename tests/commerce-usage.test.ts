import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createUsageExercise, type UsageContext, type UsageExercise } from '../src/lib/commerce/usage'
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
