'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from './deal-access'
import type { ReviewHistory, ReviewDraft } from '@/lib/process/factory-review'

const readProblem = '工場評価を取得できませんでした。期間と閲覧権限を確認して再試行してください。'
const writeProblem = '工場評価の保存結果を確認できません。履歴を確認し、同じ内容で再試行してください。'

export async function factoryHistory(factory: string, from: string, through: string, before: number | null = null)
  : Promise<{ entries: ReviewHistory; error?: never } | { error: string; entries?: never }> {
  const db = await createClient()
  const denied = await requireSalesAccess(db)
  if (denied) return { error: denied }
  const { data, error } = await db.rpc('phase1_factory_review_history', {
    p_factory: factory, p_before: before, p_from: from, p_through: through,
  })
  if (error || !data || !Number.isInteger(data.revision) || !Array.isArray(data.history) ||
      !data.qc || !Array.isArray(data.units) || !data.current) return { error: readProblem }
  return { entries: data }
}

export async function recordFactoryReview(factory: string, revision: number, id: string, review: ReviewDraft) {
  const db = await createClient()
  const denied = await requireSalesAccess(db)
  if (denied) return { error: denied }
  const { data, error } = await db.rpc('phase1_record_factory_review', {
    p_factory: factory, p_revision: revision, p_id: id, p_review: review,
  })
  if (error || data !== revision + 1) {
    const reason = error?.code === 'P0001' && error.message.length <= 120 ? error.message : writeProblem
    return { error: reason }
  }
  revalidatePath('/master')
  revalidatePath('/deals/[id]', 'page')
  return { saved: data as number }
}
