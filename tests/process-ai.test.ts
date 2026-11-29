import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAiJson } from '../src/lib/ai/ai'
import { tidyCandidates } from '../src/lib/process/catalog-import'

// AIの返答の読み取りと、カタログ取込の候補の整理（登録済みを外す・形の崩れに耐える）。

test('AIの返答から JSON を取り出す。前後に説明や ``` が付いていても読み、読めなければ例外', () => {
  assert.deepEqual(parseAiJson('以下です。\n```json\n{"a":[1,2]}\n```\n以上'), { a: [1, 2] })
  assert.throws(() => parseAiJson('候補はありません'), /読み取れませんでした/)
  assert.throws(() => parseAiJson('{"a": [1,}'), /読み取れませんでした/)
})

test('カタログの候補: 登録済み・重複・空を外し、形が崩れた返答でも落ちない', () => {
  const existing = { catalog: [{ id: 'b', level: 1, parent_id: null, name: '袋' }, { id: 's', level: 2, parent_id: 'b', name: 'スタンド袋' }, { id: 'z', level: 3, parent_id: 's', name: 'ジップ付きスタンド' }],
    options: [{ kind: 'material', name: 'クラフト紙' }, { kind: 'print_colors', name: '1色' }, { kind: 'accessory', name: 'バルブ' }] }
  const r = tidyCandidates({ categories: [{ l1: '袋', l2: 'スタンド袋', l3: 'ジップ付きスタンド' }, { l1: '袋', l2: 'スタンド袋', l3: null }, { l1: '袋', l2: 'ガゼット袋' }, { l1: '袋', l2: 'ガゼット袋', l3: null },
    { l1: ' カップ ', l2: null, l3: '二重断熱' }, { l1: '', l2: '迷子' }, 'ごみ', null], materials: ['クラフト紙', 'ｸﾗﾌﾄ紙', 'アルミ蒸着', 'アルミ蒸着', 5, ''], print_colors: '1色', accessories: ['バルブ', '窓'] }, existing)
  assert.deepEqual(r.categories, [{ l1: '袋', l2: 'ガゼット袋', l3: null }, { l1: 'カップ', l2: null, l3: null }], '登録済みの階層は外す。形状が無いディテールは捨てる')
  assert.deepEqual([r.materials, r.print_colors, r.accessories], [['アルミ蒸着'], [], ['窓']], '全角半角の違いだけの同じ名前も登録済みとして外す')
  assert.deepEqual(tidyCandidates(null, existing), { categories: [], materials: [], print_colors: [], accessories: [] })
})

test('AIの呼び出し: OpenAI の形で送り（保存させない）、返事の文字だけ取り出す。残高切れ・鍵なしは理由の分かる例外', async () => {
  const { askAi } = await import('../src/lib/ai/ai')
  const http = await import('node:http')
  const seen: Array<Record<string, unknown>> = []
  let mode: 'ok' | 'empty' | 'cut' | 'credit' = 'ok'
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer)
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) }); res.setHeader('content-type', 'application/json')
    if (mode === 'credit') { res.statusCode = 429; return res.end(JSON.stringify({ error: { code: 'credit_balance_exhausted' } })) }
    res.end(JSON.stringify({ status: mode === 'cut' ? 'incomplete' : 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: mode === 'empty' ? [] : [{ type: 'output_text', text: ' こんにちは ' }] }] }))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  try {
    delete process.env.OPENAI_API_KEY
    await assert.rejects(askAi({ system: 's', content: 'x', maxTokens: 10, model: 'gpt-6.2-sol' }), /OPENAI_API_KEY/)
    Object.assign(process.env, { OPENAI_API_KEY: 'local-test-placeholder', OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/` })
    assert.equal(await askAi({ system: '係です', content: [{ type: 'pdf', data: 'QUJD', filename: 'a.pdf' }, { type: 'image', mediaType: 'image/jpeg', data: 'QUJD' }, { type: 'text', text: '読んで' }], maxTokens: 50, model: 'gpt-6.2-astra' }), 'こんにちは')
    const sent = seen.at(-1)!, body = sent.body as { model: string; instructions: string; store: boolean; max_output_tokens: number; input: Array<{ role: string; content: Array<Record<string, string>> }> }
    assert.deepEqual([sent.path, sent.auth, body.model, body.instructions, body.store, body.max_output_tokens], ['/v1/responses', 'Bearer local-test-placeholder', 'gpt-6.2-astra', '係です', false, 50])
    assert.deepEqual(body.input[0].content, [{ type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,QUJD' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,QUJD', detail: 'high' }, { type: 'input_text', text: '読んで' }])
    mode = 'empty'; await assert.rejects(askAi({ system: 's', content: 'x', maxTokens: 10, model: 'm' }), /内容が返りませんでした/)
    mode = 'cut'; await assert.rejects(askAi({ system: 's', content: 'x', maxTokens: 10, model: 'm' }), /途中で切れました/)
    mode = 'credit'; await assert.rejects(askAi({ system: 's', content: 'x', maxTokens: 10, model: 'm' }), /利用枠（クレジット）がなくなりました/)
  } finally { server.close() }
})
