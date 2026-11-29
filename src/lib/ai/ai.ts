import type { SupabaseClient } from '@supabase/supabase-js'
import { AI_MODEL_CHOICES, type AiModels } from './models'

// AI（OpenAI の API）の呼び出しを1か所にまとめる。鍵が無いときは理由の分かる例外を投げる（黙って別の動きをしない）。
// 用途でAIを使い分ける。どれを使うかは 設定 > AIの使い分け（ai_settings）で決める:
// - 返信の下書き: 既定は速さと正確さの中間のAI
// - カタログの読み取り: 既定は正確さ優先の最上位のAI

/** 設定画面で選んだAIを読む。読めない・選べない種類が入っているときは例外（黙って別のAIを使わない）。 */
export async function loadAiModels(supabase: SupabaseClient): Promise<AiModels> {
  const { data, error } = await supabase.from('ai_settings').select('draft_model, catalog_model').limit(1)
  if (error || !data?.[0]) throw new Error('AIの設定を読み込めませんでした。設定 > AIの使い分け を確認してください。')
  const ids: string[] = AI_MODEL_CHOICES.map(c => c.id)
  if (!ids.includes(data[0].draft_model) || !ids.includes(data[0].catalog_model)) throw new Error('AIの種類が古い設定のままです。設定 > AIの使い分け で選び直して保存してください。')
  return { draft: data[0].draft_model, catalog: data[0].catalog_model }
}
export const AI_NOT_CONFIGURED = 'AIの設定（OPENAI_API_KEY）がありません。管理者に連絡してください。'
export const aiReady = () => !!process.env.OPENAI_API_KEY

/** AIに渡す中身。画像と PDF は base64（data: の前置きなし）で渡す。 */
export type AiPart = { type: 'text'; text: string } | { type: 'image'; mediaType: 'image/jpeg' | 'image/png'; data: string } | { type: 'pdf'; data: string; filename?: string }

interface ResponsesBody { status?: string; incomplete_details?: { reason?: string } | null; error?: { code?: string; message?: string } | null; output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> }

export async function askAi(input: { system: string; content: string | AiPart[]; maxTokens: number; model: string; timeoutMs?: number }): Promise<string> {
  if (!aiReady()) throw new Error(AI_NOT_CONFIGURED)
  const parts: AiPart[] = typeof input.content === 'string' ? [{ type: 'text', text: input.content }] : input.content
  const content = parts.map(p => p.type === 'text' ? { type: 'input_text', text: p.text }
    : p.type === 'image' ? { type: 'input_image', image_url: `data:${p.mediaType};base64,${p.data}`, detail: 'high' }
    : { type: 'input_file', filename: p.filename || 'document.pdf', file_data: `data:application/pdf;base64,${p.data}` })
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')
  let res: Response
  try {
    res = await fetch(`${base}/responses`, {
      method: 'POST', signal: AbortSignal.timeout(input.timeoutMs ?? 60000),
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      // store: false … 送った内容を OpenAI 側に保存させない
      body: JSON.stringify({ model: input.model, instructions: input.system, input: [{ role: 'user', content }], max_output_tokens: input.maxTokens, store: false }),
    })
  } catch (e) {
    throw new Error(e instanceof Error && e.name === 'TimeoutError' ? 'AIの返事が時間内に届きませんでした。もう一度お試しください。' : 'AIにつながりませんでした。時間をおいてもう一度お試しください。')
  }
  const body = await res.json().catch(() => null) as ResponsesBody | null
  if (!res.ok) {
    const code = body?.error?.code || ''
    console.error('[ai] AIの呼び出しに失敗', res.status, code)
    if (code === 'credit_balance_exhausted' || code === 'insufficient_quota') throw new Error('AIの利用枠（クレジット）がなくなりました。OpenAI の管理画面で残高を確認してください。')
    if (res.status === 401) throw new Error('AIの鍵（OPENAI_API_KEY）が正しくありません。管理者に連絡してください。')
    if (res.status === 429) throw new Error('AIが混み合っています。少し待ってからもう一度お試しください。')
    if (res.status === 404 || code === 'model_not_found') throw new Error('選んだAIの種類が使えません。設定 > AIの使い分け で別の種類を選んでください。')
    throw new Error('AIで処理できませんでした。時間をおいてもう一度お試しください。')
  }
  const text = (body?.output || []).filter(o => o.type === 'message').flatMap(o => o.content || []).map(c => c.type === 'output_text' ? c.text || '' : '').join('').trim()
  if (body?.status === 'incomplete') throw new Error('AIの出力が途中で切れました。対象を減らしてもう一度お試しください。')
  if (!text) throw new Error('AIから内容が返りませんでした。もう一度お試しください。')
  return text
}

/** AIの返答から JSON を取り出す（前後に説明文や ``` が付いていても読む）。読めなければ例外。 */
export function parseAiJson<T>(text: string): T {
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('AIの返答を読み取れませんでした。もう一度お試しください。')
  try { return JSON.parse(text.slice(start, end + 1)) as T } catch { throw new Error('AIの返答を読み取れませんでした。もう一度お試しください。') }
}
