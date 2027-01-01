// Explicit opt-in only. No URL, real case, public table or checkout service.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { startSandbox, testEnv } from '../scripts/local-supabase-stack.mjs'
import { inspectStack } from '../scripts/run-local-supabase-e2e.mjs'

if (process.argv.length !== 2 || process.env.BAO_TEST_STACK !== 'isolated' ||
    testEnv.DOCKER_CONTEXT !== 'colima-bao-phase1')
  throw Error('Use only the dedicated isolated BAO test VM without project or endpoint arguments')

const require = createRequire(import.meta.url)
const { caseId, caseReceiver, caseTransaction, prepareCase } = require('./fixtures/commerce-db.ts')
const { historyFixture } = require('./fixtures/commerce-history.ts')
const { catalogAt, expiry, proposal, verifyReceiptBoundaries } = require('./fixtures/commerce-receipt.ts')
const { buyer, order100 } = require('./fixtures/standard-cup.ts')
const { requestNumber } = require('../src/lib/commerce/draft.ts')
const { recoverCaseHistory, reviewHistory } = require('../src/lib/commerce/history.ts')
const { bindReorder } = require('../src/lib/commerce/reorder.ts')

// Only UUIDs, digests and a JSONB draft from the exercise can be parameters.
// Untyped UUID literals let PostgreSQL infer the correct type from each column.
function literal(value) {
  if (typeof value === 'string') {
    assert.ok(requestNumber(value) || /^[0-9a-f]{64}$/.test(value))
    return "'" + value + "'"
  }
  assert.equal(value?.state, 'checked')
  const hex = Buffer.from(JSON.stringify(value)).toString('hex')
  return "convert_from(decode('" + hex + "','hex'),'UTF8')::jsonb"
}

function session(project) {
  const child = spawn('docker', ['--context', testEnv.DOCKER_CONTEXT, 'exec', '-i', 'supabase_db_' + project,
    'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate', '-U', 'postgres', '-d', 'postgres'],
  { env: testEnv, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(resolve => {
    child.once('close', resolve)
    child.once('error', () => resolve(-1))
  })
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function sql(input) {
    const timer = setTimeout(() => child.kill(), 20000)
    try {
      child.stdin.write(input + ';\n\\echo END_OF_EXERCISE\n')
      const output = []
      while (true) {
        const { value, done } = await lines.next()
        if (done) throw Error('Isolated PostgreSQL command failed')
        if (value === 'END_OF_EXERCISE') return output.join('\n')
        output.push(value)
      }
    } finally { clearTimeout(timer) }
  }
  const query = async (text, values) => {
    // Keep literal() restricted. Only the fixture's exact paired insert can
    // carry an issue, expanded to the same UUID and digest parameters.
    if (text === 'insert into exercise_review values ($1, $2, $3, $4, $5)') {
      const [requestId, dealId, digest, draft, link] = values
      assert.equal(values.length, 5)
      assert.equal(dealId, caseId)
      assert.equal(requestId, draft.requestId)
      assert.match(link.proof, /^[0-9a-f]{64}$/)
      assert.deepEqual(link, {requestId, dealId, actorId:buyer.actorId, clientId:buyer.clientId,
        sourceId:order100.dealId, status:'accepted', proof:link.proof})
      text = text.replace('$5', `jsonb_build_object('requestId',$1::text,'dealId',$2::text,
        'actorId',$5::text,'clientId',$6::text,'sourceId',$7::text,'status','accepted','proof',$8::text)`)
      values = [requestId, dealId, digest, draft, link.actorId, link.clientId, link.sourceId, link.proof]
    }
    const statement = text.replace(/\$(\d+)/g, (_, index) => literal(values[Number(index) - 1]))
    if (/^insert/i.test(statement)) {
      await sql(statement)
      return { rows: [] }
    }
    assert.match(statement, /^\s*select\b/i)
    const result = await sql("with r as (" + statement + ") select coalesce(jsonb_agg(r),'[]') from r")
    return { rows: JSON.parse(result) }
  }
  return {
    sql, exec: sql, query,
    async transaction(run) {
      await sql('begin')
      try {
        const result = await run({ query })
        await sql('commit')
        return result
      } catch (error) {
        await sql('rollback')
        throw error
      }
    },
    async close() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 5000)
      try { assert.equal(await closed, 0, 'PostgreSQL test connection closed unexpectedly') }
      finally { clearTimeout(timer) }
    },
  }
}

// The first receiver has run its normal logic but has not committed. The
// second must block on that connection, not merely run a moment later.
async function race(first, second, otherPid, original, competing, {dropReply = false, catalog, afterWait} = {}) {
  const lost = Error('Synthetic reply lost after commit')
  let contender
  const receiver = caseReceiver({
    transaction: async run => {
      const result = await first.transaction(async tx => {
        const accepted = await run(tx)
        assert.equal(accepted.state, 'review')
        const attempt = typeof competing === 'function' ? competing() : caseReceiver(second,{catalog}).accept(...competing)
        contender = attempt.then(value => ({ value }), () => ({ failed: true }))
        await first.sql(`do $lock$
          begin
            for i in 1..500 loop
              if pg_backend_pid()=any(pg_blocking_pids(${otherPid})) then return; end if;
              perform pg_sleep(0.01);
            end loop;
            raise exception 'did not observe a competing transaction';
          end $lock$`)
        afterWait?.()
        return accepted
      })
      if (dropReply) throw lost
      return result
    },
  })
  let winner, other
  try {
    const response = receiver.accept(...original)
    if (dropReply) await assert.rejects(response, error => error === lost)
    else winner = await response
  } finally { other = await contender }
  assert.ok(other && !other.failed)
  return [winner, other.value]
}

// Open the history before the race. The second backend must wait during the
// explicit submission, then find the original draft by selection, not by ID.
async function competeFromHistory(first, second, otherPid, original, expected) {
  const read = async db => (await db.query('select draft from exercise_review', [])).rows
  const before = await read(second)
  assert.equal(before.length, 1)
  assert.equal(before[0].draft.requestId, expected.requestId)
  const { sourceId, sources, counts } = historyFixture()
  const transact = caseTransaction(second)
  const requests = [], matches = []
  const view = await reviewHistory(run => transact(tx => run({
    ...tx, ...sources,
    byRequest(id) { requests.push(id); return tx.byRequest(id) },
    async bySelection(deal, key) {
      const prior = await tx.bySelection(deal, key)
      matches.push(prior?.requestId)
      return prior
    },
  })), sourceId)
  assert.equal(view.state, 'ready')
  assert.deepEqual([view.line.quantity, view.line.design.revision, view.totalJpy], [100, 'D1', 2787])
  assert.deepEqual(before[0].draft.lines, [view.line])
  assert.deepEqual(counts, {workspace:1,basis:1,agreement:1,agreedLine:1,supply:1})
  assert.deepEqual([requests, matches], [[], []])
  const [intent, confirmation] = await proposal(100, randomUUID())
  const [prior, repeated] = await race(first, second, otherPid, original, () =>
    view.accept({...intent,dealId:null},confirmation))
  assert.deepEqual(prior, expected)
  assert.equal(repeated.state, 'blocked')
  assert.deepEqual(counts, {workspace:2,basis:2,agreement:2,agreedLine:2,supply:2})
  assert.equal(requests.length, 1)
  assert.ok(requestNumber(requests[0]) && requests[0] !== expected.requestId)
  assert.deepEqual(matches, [expected.requestId])
  assert.deepEqual(requests, [intent.requestId])
  assert.equal(await view.status(intent.requestId), null)
  for (const db of [first, second]) assert.deepEqual(await read(db), before)
}

// D1 is already committed. D2 is a different selection for the same 100 cups,
// so this must reach the insert rather than the duplicate-selection guard.
async function expireAfterInsert(first, second, prior) {
  const id = randomUUID()
  const args = await proposal(100, id, undefined, 'D2')
  const [line] = args[0].lines
  assert.deepEqual([line.quantity, line.delivery.kind, line.design.revision], [100, 'bulk', 'D2'])
  const read = async (db, request) =>
    (await db.query('select draft from exercise_review where request_id=$1', [request])).rows
  const original = await read(second, prior.requestId)
  assert.equal(original.length, 1)
  assert.equal(original[0].draft.lines[0].design.revision, 'D1')
  const times = []
  let inserted = 0, clock = expiry - 1
  const receiver = caseReceiver({
    transaction: run => first.transaction(tx => run({
      async query(statement, values) {
        const result = await tx.query(statement, values)
        if (/^insert into exercise_review\b/i.test(statement)) {
          clock = expiry
          inserted++
          const own = await read(tx, id)
          assert.equal(own.length, 1)
          assert.deepEqual(own[0].draft.lines, [line])
          // Plain reads only. status() would wait for the still-open case lock.
          assert.deepEqual(await read(second, id), [])
          assert.deepEqual(await read(second, prior.requestId), original)
        }
        return result
      },
    })),
  }, {
    // Keep the catalog fixed so only a fresh recipient clock can detect expiry.
    catalog: () => catalogAt(expiry - 1),
    factoryNow: () => { times.push(clock); return clock },
  })
  const result = await receiver.accept(...args)
  assert.equal(inserted, 1)
  assert.equal(times[0], expiry - 1)
  assert.equal(times.at(-1), expiry)
  assert.equal(result.state, 'quote')
  for (const db of [first, second]) {
    assert.deepEqual(await read(db, id), [])
    assert.equal(await caseReceiver(db).status(id), null)
    assert.deepEqual(await read(db, prior.requestId), original)
    assert.deepEqual(await caseReceiver(db).status(prior.requestId), prior)
  }
}

// A fresh synthetic assignment leaves the ordinary D1 draft untouched. Only
// plain reads on the observer while the writer holds the case and access rows.
async function pairedReceipt(first, second) {
  await first.sql('create schema commerce_issuance')
  for (const db of [first, second])
    assert.equal(await db.sql('set search_path=commerce_issuance,pg_catalog;select current_schema()'), 'commerce_issuance')
  await prepareCase(first)
  const { sourceId, sources, state } = historyFixture()
  const original = structuredClone(state.order)
  const read = async db => (await db.query('select draft,issued from exercise_review', [])).rows
  // A fixed one-shipment inspection projection. This checks the server's
  // history and receipt path, not login or the customer document reader.
  const workspace = async () => {
    const visible = await sources.workspace()
    const day = {actualOn:'2027-01-05',proposedOn:null,risk:false,partial:false,
      receivedCount:1,planCount:1,openCount:0,next:null}
    return {...visible,dates:{rows:{[sourceId]:day},error:null},
      deals:visible.deals.map(d => ({...d,simple_status:'delivered',jobs:[{stage:9,priority:'information'}]}))}
  }
  const assigned = (db, beforeCommit) => run => caseTransaction(db,{issueWithDraft:true})(async tx => {
    let inserted = false
    const result = await run({...tx,...sources,workspace,isolatedDraftRecovery:undefined,
      deliveryEdition:'synthetic-edition',async save(draft, link) {
        await tx.save(draft, link)
        inserted = true
      }})
    if (inserted) {
      assert.equal(result.state, 'review')
      await beforeCommit()
    }
    return result
  })
  const lookup = () => recoverCaseHistory(assigned(second), buyer, sourceId)
  const failure = Error('Synthetic failure before paired commit')
  for (const rollback of [true, false]) {
    const requestId = randomUUID()
    const [intent, confirmation] = await proposal(100, requestId)
    let staged
    const port = bindReorder(assigned(first, async () => {
      staged = await read(first)
      assert.equal(staged.length, 1)
      assert.equal(staged[0].draft.requestId, requestId)
      assert.equal(staged[0].issued.requestId, requestId)
      assert.deepEqual(await read(second), [])
      if (rollback) throw failure
    }), buyer, sourceId)
    assert.equal((await port.inspect()).state, 'ready')
    assert.equal((await port.verify(100)).state, 'ready')
    const proof = await port.prepareRecovery(requestId, confirmation.fingerprint)
    assert.ok(proof)
    const response = port.accept({...intent,dealId:null}, confirmation)
    if (rollback) {
      await assert.rejects(response, error => error === failure)
      assert.equal(staged[0].issued.proof, proof)
      assert.deepEqual(await read(second), [])
      assert.equal(await lookup(), null)
      continue
    }
    const receipt = {state:'review',requestId,dealId:caseId,fingerprint:confirmation.fingerprint}
    assert.deepEqual(await response, receipt)
    assert.equal(staged[0].issued.proof, proof)
    assert.deepEqual(await read(second), staged)
    assert.deepEqual(await lookup(), receipt)
    await first.sql(`update exercise_review set issued=jsonb_set(issued,'{status}','"cancelled"')
      where request_id=${literal(requestId)}`)
    assert.equal(await lookup(), null)
    assert.equal(await port.status(requestId), null)
    const [{ draft, issued }] = staged
    assert.deepEqual(await read(second), [{draft,issued:{...issued,status:'cancelled'}}])
  }
  assert.deepEqual(state.order, original)
}

const sandbox = startSandbox()
let step = 'verify isolated project'
try {
  assert.equal(dirname(realpathSync(sandbox.workdir)), realpathSync(tmpdir()))
  const { project } = inspectStack(sandbox.workdir)
  assert.match(project, /^bao-check-[a-f0-9]{12}$/)
  const first = session(project), second = session(project)
  try {
    step = 'create the test schema and two independent sessions'
    const setup = "set statement_timeout='10s'; set idle_in_transaction_session_timeout='30s'; select pg_backend_pid()"
    const a = Number(await first.sql(setup)), b = Number(await second.sql(setup))
    assert.ok(Number.isSafeInteger(a) && a > 0 && Number.isSafeInteger(b) && b > 0 && a !== b)
    await first.sql('create schema commerce_exercise')
    for (const db of [first, second]) {
      assert.equal(await db.sql('set search_path=commerce_exercise,pg_catalog;select current_schema()'), 'commerce_exercise')
    }
    await prepareCase(first)
    const requestId = randomUUID()
    const original = await proposal(100, requestId)
    const expected = { state: 'review', requestId, dealId: caseId, fingerprint: original[1].fingerprint }
    const count = () => second.sql('select count(*) from exercise_review')
    step = 'rollback before commit'
    await assert.rejects(caseReceiver(first, { failBeforeCommit: true }).accept(...original), /synthetic interruption/)
    assert.equal(await count(), '0')
    step = 'simultaneous identical requests with a lost first response'
    const [, duplicate] = await race(first, second, b, original, original, {dropReply:true})
    assert.deepEqual(duplicate, expected)
    assert.equal(await count(), '1')
    step = 'recover by the same request and retry'
    const restored = caseReceiver(second)
    assert.deepEqual(await restored.status(requestId), expected)
    assert.deepEqual(await restored.accept(...original), expected)
    step = 'same request with different valid terms'
    const [current, collision] = await race(first, second, b, original, await proposal(5000, requestId))
    assert.deepEqual(current, expected)
    assert.equal(collision.state, 'blocked')
    step = 'same selection under a new number'
    const replacement = randomUUID()
    const [prior, repeated] = await race(first, second, b, original, await proposal(100, replacement))
    assert.deepEqual(prior, expected)
    assert.equal(repeated.state, 'blocked')
    assert.equal(await restored.status(replacement), null)
    step = 'same committed D1 selection under a new number from synthetic order history'
    await competeFromHistory(first, second, b, original, expected)
    step = 'expiry while waiting for the case lock'
    let clock = expiry - 1
    const fresh = await proposal(5000, randomUUID())
    const [held, expired] = await race(first, second, b, original, fresh, {
      catalog: () => catalogAt(clock),
      afterWait: () => { clock = expiry + 1 },
    })
    assert.deepEqual(held, expected)
    assert.equal(expired.state, 'quote')
    assert.equal(await restored.status(fresh[0].requestId), null)
    step = 'expiry after direct shipment insert, observer visibility and rollback'
    await expireAfterInsert(first, second, expected)
    assert.equal(await count(), '1')
    step = 'receipt recovery across expiry and changes to the requesting actor or company'
    await verifyReceiptBoundaries(second, expected)
    assert.deepEqual(await restored.status(requestId), expected)
    assert.equal(await count(), '1')
    assert.equal(await first.sql("select draft#>>'{lines,0,quantity}' from exercise_review"), '100')
    assert.equal(await first.sql("select count(*) from deals where simple_status='quoting'"), '1')
    step = 'paired history draft and issuer visibility, rollback and cancellation'
    await pairedReceipt(first, second)
    step = 'close sessions'
  } finally { await Promise.all([first.close(), second.close()]) }
} catch {
  throw Error('Commerce PostgreSQL check stopped at ' + step + '. Raw database output withheld.')
} finally {
  sandbox.close()
}
console.log('PASS isolated PostgreSQL: 2 backends, 5 verified lock waits including a duplicate from synthetic history, 2 ordinary rollbacks, 1 recovered receipt, conflicts and unauthorized access blocked, expiry rechecked after insert, 1 unchanged ordinary draft. Separate history assignment: 0 pairs visible before commit or after rollback, 1 committed pair, cancellation held. Sandbox removed.')
