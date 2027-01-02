import test from 'node:test'
import assert from 'node:assert/strict'
import { checkedTarget, localTarget, testEngine } from '../scripts/local-supabase-target.cjs'
import { sourceMigrations } from '../scripts/local-supabase-stack.mjs'

const synthetic = {
  BAO_TEST_PROJECT: 'bao-check-1234abcd',
  LOCAL_SUPABASE_URL: 'http://127.0.0.1:56081',
  NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:56081',
  RESEND_API_KEY: 'local-capture-only-no-provider-key',
}

test('専用DBと従来の検証DBを混在させず、認識できない宛先では止める', () => {
  const target = checkedTarget(synthetic)
  assert.equal(target.mailpit, 'http://127.0.0.1:56084')
  const legacy = localTarget('baoflow-codex-20260930')
  assert.equal(legacy.url, 'http://127.0.0.1:55321')
  assert.equal(legacy.mailpit, 'http://127.0.0.1:55324')
  for (const change of [
    { BAO_TEST_PROJECT: undefined }, { BAO_TEST_PROJECT: 'baoflow' },
    { BAO_TEST_PROJECT: 'bao-check-1234abcd/../other' },
    { NEXT_PUBLIC_SUPABASE_URL: 'https://unexpected.example.test' },
    { LOCAL_SUPABASE_URL: legacy.url }, { RESEND_API_KEY: 'unexpected-value' },
    { BAO_TEST_PROJECT: 'baoflow-codex-20260930' },
  ]) assert.throws(() => checkedTarget({ ...synthetic, ...change }))
})

test('空の専用DBに取引先と物流の初期データを入れない', () => {
  const files = sourceMigrations()
  assert.ok(files.some(f => f.endsWith('_factory_production_v1.sql')))
  assert.equal(files.some(f => /seed/i.test(f)), false)
})

test('外部宛・同報・別の接続先を拒否し、テスト用メールのみ手元で捕捉する', async () => {
  const before = process.env
  const original = globalThis.fetch
  const requests = []
  try {
    // No sockets, including localhost. Observe calls before they could leave the process.
    process.env = { ...synthetic }
    globalThis.fetch = async (url, options) => {
      requests.push({ url, options })
      return Response.json({ ID: 'synthetic-message' })
    }
    await import('../scripts/local-mailpit-fetch.cjs')
    const mail = body => fetch('https://api.resend.com/emails', { method: 'POST', body: JSON.stringify(body) })
    const to = ['customer@example.test']
    for (const body of [
      { to: [] }, { to: ['a@unexpected.test'] }, { to: ['a@unexpected.test,b@example.test'] },
      { to, cc: ['other@unexpected.test'] }, { to, bcc: ['other@unexpected.test'] },
    ]) await assert.rejects(mail(body), /Synthetic recipients only/)
    await assert.rejects(fetch('https://unexpected.example.test'), /refuses remote/)
    await assert.rejects(fetch('http://127.0.0.1:55321'), /refuses remote/)
    assert.equal(requests.length, 0)
    assert.deepEqual(await (await mail({ to, subject: 'test' })).json(), { id: 'synthetic-message' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'http://127.0.0.1:56084/api/v1/send')
    assert.deepEqual(JSON.parse(requests[0].options.body).To, [{ Email: to[0] }])
  } finally {
    globalThis.fetch = original
    process.env = before
  }
})

test('負荷試験は指定のローカル環境だけで行い、外部接続や意図しない環境への切替を拒む', () => {
  const env = { HOME:'/Users/test', DOCKER_HOST:'tcp://remote.invalid', DOCKER_CONTEXT:'remote' }
  assert.deepEqual(testEngine(env),{context:'colima', socket:'unix:///Users/test/.colima/default/docker.sock'})
  assert.deepEqual(testEngine({...env,BAO_TEST_STACK:'isolated'}),{
    context:'colima-bao-phase1', socket:'unix:///Users/test/.colima/bao-phase1/docker.sock',
  })
  for (const val of ['','production','other','tcp://example.test']) {
    assert.throws(()=>testEngine({...env,BAO_TEST_STACK:val}), /Unknown synthetic/)
  }
  assert.throws(()=>testEngine({}), /home directory/)
})
