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
const { caseId, caseReceiver, prepareCase } = require('./fixtures/commerce-db.ts')
const { catalogAt, expiry, proposal, verifyReceiptBoundaries } = require('./fixtures/commerce-receipt.ts')
const { requestNumber } = require('../src/lib/commerce/draft.ts')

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
        contender = caseReceiver(second,{catalog}).accept(...competing).then(value => ({ value }), () => ({ failed: true }))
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
    step = 'receipt recovery across expiry and changes to the requesting actor or company'
    await verifyReceiptBoundaries(second, expected)
    assert.deepEqual(await restored.status(requestId), expected)
    assert.equal(await count(), '1')
    assert.equal(await first.sql("select draft#>>'{lines,0,quantity}' from exercise_review"), '100')
    assert.equal(await first.sql("select count(*) from deals where simple_status='quoting'"), '1')
    step = 'close sessions'
  } finally { await Promise.all([first.close(), second.close()]) }
} catch {
  throw Error('Commerce PostgreSQL check stopped at ' + step + '. Raw database output withheld.')
} finally {
  sandbox.close()
}
console.log('PASS isolated PostgreSQL: 2 backends, 4 verified lock waits, 1 rollback, 1 recovered receipt, conflicts and unauthorized access blocked, expiry rechecked, 1 unchanged draft. Sandbox removed.')
