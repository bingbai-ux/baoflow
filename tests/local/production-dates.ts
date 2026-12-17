import { expect, type Page } from '@playwright/test'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'
import type { SupabaseClient } from '@supabase/supabase-js'

// この通し試験では合意、着金、開始、完工を同じ営業日に記録。DBの合意日時を使いPCとの日付のずれを避ける。
export async function productionDates(admin: SupabaseClient, orderId: string) {
  const { data, error } = await admin.from('factory_terms_agreements').select('approved_at').eq('order_id', orderId).single()
  if (error || !data?.approved_at) throw Error('条件の合意日を確認できません')
  const start = data.approved_at.slice(0, 10)
  const day = Date.parse(start + 'T00:00:00Z')
  const shift = (n: number) => new Date(day + n * 86400000).toISOString().slice(0, 10)
  return { start, previous: shift(-1), due: shift(20) }
}

// The form accepts whole seconds. Wait for a timestamp from this test stack that is
// strictly past the plan's fractional creation time, then enter it in the browser's zone.
export async function shipmentTimestamp(page: Page, createdAt: string) {
  const { url } = checkedTarget(process.env)
  const created = Date.parse(createdAt)
  if (!Number.isFinite(created)) throw Error('発送計画の作成日時を確認できません')
  let now = 0
  await expect.poll(async () => {
    const response = await fetch(url + '/auth/v1/health', {
      headers:{ apikey:process.env.LOCAL_SUPABASE_ANON_KEY! }, redirect:'error',
    })
    await response.body?.cancel()
    now = Date.parse(response.headers.get('date') || '')
    if (!response.ok || !Number.isFinite(now)) throw Error('専用環境の日時を確認できません')
    return now
  }).toBeGreaterThan(created)
  return page.evaluate(ms => {
    const d = new Date(ms)
    const local = new Date(ms - d.getTimezoneOffset()*60000)
    return local.toISOString().slice(0,d.getSeconds() ? 19 : 16)
  }, now)
}
