'use server'

import { createClient } from '@/lib/supabase/server'
import { getQcAssetUrl } from '@/lib/actions/factory-qc'
import type { Queue, ShipmentCommand } from '@/lib/fulfillment/model'
import { lookupStaffReceipt, savedResponse } from '@/lib/fulfillment/receipt'

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const blocked = '対象の便または権限を確認できません。'
const unavailable = '便の記録を取得できません。時間をおいて再読込してください。'
const unknown = '保存結果が不明です。再送せず、対象の発注と便の記録を確認してください。'

export async function readFulfillment(scope: { dealId?: string; orderId?: string; cursor?: string }):
Promise<{ data: Queue; error?: never } | { error: string; data?: never }> {
  if (!scope || [scope.dealId, scope.orderId, scope.cursor].some(id => id !== undefined && !uuid.test(id))) {
    return { error: blocked }
  }
  try {
    const db = await createClient()
    const { data, error } = await db.rpc('fulfillment_context_v1', {
      p_deal_id: scope.dealId ?? null, p_order_id: scope.orderId ?? null, p_cursor: scope.cursor ?? null,
    })
    if (error?.code === 'PGRST202' || error?.code === '42883') return { error: 'この環境では便ごとの記録がまだ有効になっていません。' }
    if (error?.code === '42501' || error?.code === 'P0001') return { error: blocked }
    if (error || !data || !Array.isArray(data.orders) || !['factory','client','logistics','staff'].includes(data.actor)) {
      return { error: unavailable }
    }
    if (data.order && (!['個','巻','m','kg'].includes(data.order.unit) || !Array.isArray(data.order.plans))) {
      return { error: '発注単位と便の記録を確認できません。BAOにお問い合わせください。' }
    }
    return { data }
  } catch {
    return { error: unavailable }
  }
}

export async function readFulfillmentReceipt(command: ShipmentCommand):
Promise<{ outcome: 'saved'; planId?: string } | { outcome: 'held' }> {
  try {
    return await lookupStaffReceipt(await createClient(), command)
  } catch {
    return { outcome: 'held' }
  }
}

type Result = { outcome: 'saved'; planId?: string } | { outcome: 'rejected' | 'unknown'; message: string }
export async function saveFulfillment(command: ShipmentCommand): Promise<Result> {
  if (!command || !uuid.test(command.id) || !uuid.test(command.orderId) || !command.input || command.input.confirmed !== true) {
    return { outcome: 'rejected', message: '内容を確認してから記録してください。' }
  }
  try {
    if (command.op === 'release' || command.op === 'reconfirm') {
      // The SQL also checks order, file metadata and current approved QC.
      // Reuse the authenticated hash verification, never return a signed URL here.
      const label = command.input.label_id
      if (typeof label !== 'string' || !uuid.test(label) || !await getQcAssetUrl(label)) {
        return { outcome: 'rejected', message: 'ラベル貼付写真を照合できません。発注と証跡を確認してください。' }
      }
    }
    const db = await createClient()
    const { data, error } = await db.rpc('fulfillment_command_v1', {
      p_request_id: command.id, p_order_id: command.orderId, p_operation: command.op, p_input: command.input,
    })
    if (error) {
      // Only show controlled business messages. Never forward SQL internals or form data.
      if (error.code === 'P0001') {
        const message = /^[ぁ-んァ-ヶ一-龠]/.test(error.message)
          ? error.message
          : error.message.includes('shipment balance') ? '出荷前の顧客入金条件を確認してください。'
            : error.message.includes('Registered issuer') ? '納品書の発行元を登録してください。'
              : error.message.includes('All order') ? '全発注の出荷数を確認してください。'
                : error.message.includes('mail acceptance') ? '全便の検収、納品書と送付受付を確認してください。'
                  : '最新の検品・入金条件と便の実績を再確認してください。'
        return { outcome: 'rejected', message }
      }
      if (error.code === '23505') return { outcome: 'rejected', message: '同じ番号または実績が登録済みです。最新の記録を確認してください。' }
      if (error.code === '42501') return { outcome: 'rejected', message: blocked }
      if (/^(22|23)/.test(error.code)) return { outcome: 'rejected', message: '数量・日付と担当者の指定を確認してください。' }
      return { outcome: 'unknown', message: unknown }
    }
    return savedResponse(command, data) ?? { outcome: 'unknown', message: unknown }
  } catch {
    return { outcome: 'unknown', message: unknown }
  }
}
