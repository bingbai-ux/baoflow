import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { PGlite } from '@electric-sql/pglite'
import { confirmCheckout, reviewCart, selectLine } from '../../src/lib/commerce/checkout'
import { reviewFingerprint, type DraftReceipt } from '../../src/lib/commerce/draft'
import type { ClientScope } from '../../src/lib/contracts/work'
import { buyer, priceBook } from './standard-cup'
import { sampleChoices } from './commerce'
import { caseId, caseReceiver } from './commerce-db'

// Reuse exactly the same selections, fingerprints and access checks across the
// single-connection rehearsal and the separately guarded PostgreSQL run.
export async function proposal(quantity: number, requestId: string, scope: ClientScope = buyer, design:'D1'|'D2'='D1') {
  const choices = sampleChoices.map(shop => ({...shop,scope}))
  const root = choices[0]
  const selected = choices.filter(shop => shop.offer===root.offer && shop.design?.revision===design)
  assert.equal(selected.length,1)
  const line = selectLine(selected[0], quantity, null)
  assert.equal(line.state, 'line')
  const cart = [line]
  const summary = reviewCart(root, cart, 'transfer', choices)
  assert.equal(summary.state, 'summary')
  const next = confirmCheckout(root, cart, 'transfer', summary.stamp, requestId, choices)
  assert.equal(next.state, 'review')
  return [{...next.intent, dealId:caseId}, {payment:summary.payment, fingerprint:await reviewFingerprint(summary)}] as const
}

export const expiry = Date.parse(priceBook.expiresAt)
export const catalogAt = (nowMs: number) => sampleChoices.map(shop => ({...shop,nowMs}))

export async function verifyReceiptBoundaries(db: PGlite, expected: DraftReceipt) {
  const { requestId } = expected
  const original = await proposal(100, requestId)
  const next = await proposal(5000, randomUUID())
  const valid = caseReceiver(db,{catalog:() => catalogAt(expiry - 1)})
  assert.deepEqual(await valid.accept(...original),expected)
  for (const ms of [expiry,expiry + 1]) {
    const expired = caseReceiver(db,{catalog:() => catalogAt(ms)})
    assert.equal((await expired.accept(...original)).state,'quote')
    assert.equal((await expired.accept(...next)).state,'quote')
    assert.equal(await expired.status(next[0].requestId),null)
    assert.deepEqual(await expired.status(requestId),expected)
  }

  for (const scope of [{...buyer,actorId:randomUUID()},{...buyer,clientId:randomUUID()}]) {
    const foreign = caseReceiver(db,{scope})
    assert.equal(await foreign.status(requestId),null)
    assert.equal((await foreign.accept(...original)).state,'blocked')
  }
  // A second, actually assigned member can review their own terms. They must
  // never recover a colleague's receipt, including with a fresh fingerprint.
  const scope = {...buyer,actorId:randomUUID()}
  await db.query('insert into exercise_access values ($1,$2,$3)', [scope.actorId,scope.clientId,caseId])
  const colleague = caseReceiver(db,{scope,catalog:() => sampleChoices.map(shop => ({...shop,scope}))})
  const collision = await proposal(100,requestId,scope)
  const duplicate = await proposal(100,randomUUID(),scope)
  assert.notEqual(collision[1].fingerprint,expected.fingerprint)
  assert.equal(await colleague.status(requestId),null)
  assert.equal((await colleague.accept(...collision)).state,'blocked')
  assert.equal((await colleague.accept(...duplicate)).state,'blocked')
  assert.equal(await colleague.status(duplicate[0].requestId),null)
  assert.deepEqual(await caseReceiver(db).status(requestId),expected)
}
