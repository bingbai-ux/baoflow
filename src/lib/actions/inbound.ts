'use server'

// Sprint 12: 入庫予定 (輸送追跡 → 着荷検収 → 入庫)。
// スタッフとロジ会社の両方が操作できる (RLS: staff_full_access / logistics_access)。
// 検収確定で inventory_items(無ければ新規) + inventory_transactions(inbound) を作る。

import { readPages } from '@/lib/supabase/read-pages'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { inventoryRpcError, isInventoryInteger } from '@/lib/utils/inventory-validation'
import { isQuantityUnit } from '@/lib/process/package-spec'

export interface InboundLine {
  id: string
  shipment_id: string
  item_id: string | null
  item_name: string
  quantity_unit?: string | null
  expected_quantity: number
  expected_cartons: number | null
  received_quantity: number | null
  received_cartons?: number | null
  note: string | null
}

export interface InboundShipmentRow {
  id: string
  shipment_no: string
  client_id: string | null
  deal_id: string | null
  carrier_name: string | null
  tracking_number: string | null
  status: 'in_transit' | 'received' | 'cancelled'
  eta_date: string | null
  shipped_on: string | null
  received_at: string | null
  note: string | null
  created_at: string
  client?: { company_name: string; short_name: string | null } | null
  deal?: { deal_code: string } | null
  lines: InboundLine[]
}

function genShipmentNo(): string {
  const d = new Date()
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `IB-${ymd}-${rand}`
}

// 044 ignores unknown JSON fields. During staged rollout, never let an older
// function silently drop the submitted unit or turn planned boxes into actuals.
async function verifyInboundSchema(db: Awaited<ReturnType<typeof createClient>>) {
  const {error} = await db.from('inbound_shipment_items').select('quantity_unit,received_cartons').limit(0)
  return error ? '単位・実箱数の保存先を確認できません。更新状況を管理者に確認してください。' : null
}

export async function listInboundShipments(dealId?: string): Promise<{
  shipments: InboundShipmentRow[]
  error: string | null
}> {
  const supabase = await createClient()
  const { rows, error } = await readPages<InboundShipmentRow>((from,to) => {
    let query = supabase.from('inbound_shipments').select(
      `*, client:clients(company_name, short_name), deal:deals(deal_code), lines:inbound_shipment_items(*)`,
      { count:'exact' }
    )
    if (dealId) query = query.eq('deal_id', dealId)
    return query.order('created_at', { ascending:false }).order('id')
      .range(from,to).returns<InboundShipmentRow[]>()
  })
  return { shipments:rows, error }
}

export interface CreateInboundInput {
  request_key?: string | null
  purchase_order_id?: string | null
  client_id?: string | null
  deal_id?: string | null
  carrier_name?: string | null
  tracking_number?: string | null
  eta_date?: string | null
  shipped_on?: string | null
  note?: string | null
  lines: Array<{
    item_id?: string | null
    item_name: string
    quantity_unit?: string | null
    expected_quantity: number
    expected_cartons?: number | null
  }>
}

export async function createInboundShipment(
  input: CreateInboundInput
): Promise<{ success: boolean; error?: string; shipmentId?: string }> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { success: false, error: 'ログインしてください' }

  if (!input.lines?.length || input.lines.some((l) => !l.item_name?.trim() || !isInventoryInteger(l.expected_quantity, 1) || (l.expected_cartons != null && !isInventoryInteger(l.expected_cartons, 0)))) {
    return { success: false, error: '商品名と1以上の整数数量を入力してください。カートン数は0以上の整数です' }
  }
  if (input.lines.some(l => !l.item_id && l.quantity_unit != null && !isQuantityUnit(l.quantity_unit))) {
    return { success:false, error:'商品の数量単位を確認してください。' }
  }
  if (input.lines.some(l => l.quantity_unit != null) || (input.request_key && !input.purchase_order_id)) {
    const error = await verifyInboundSchema(supabase)
    if (error) return { success:false, error }
  }
  if (input.deal_id && !input.purchase_order_id) {
    const orders = await supabase.from('factory_purchase_orders').select('id').eq('deal_id',input.deal_id).eq('status','ordered').limit(1)
    if (orders.error || orders.data?.length) {
      return { success:false, error:'工場発注と数量の照合が必要です。案件の発送画面で発注ごとに入庫予定を作成してください。' }
    }
    const { data: deal, error } = await supabase.from('deals').select('client_id,archived_at').eq('id', input.deal_id).maybeSingle()
    if (error || !deal || deal.archived_at || !deal.client_id || deal.client_id !== input.client_id) {
      return { success: false, error: '案件と入庫先の取引先を確認できません。案件の取引先を確認してください。' }
    }
  }
  const { data, error } = await supabase.rpc('create_inbound_shipment_atomic', {
    p_input: input, p_shipment_no: genShipmentNo(),
  })
  if (error) return { success: false, error: inventoryRpcError(error) }

  if (!data?.success || !data?.shipmentId) return {success:false, error:'入庫予定を登録できたか確認できません。再読込して記録を確認してください。'}

  revalidatePath('/deals')
  revalidatePath('/')
  revalidatePath('/inventory')
  revalidatePath('/logistics')
  revalidatePath('/portal')
  return { success: true, shipmentId: data?.shipmentId }
}

/**
 * 着荷検収: 各行の実受入数を確定し、在庫アイテム(無ければ新規)+入庫仕訳を作成。
 * expected と同数なら「OK」、違えば修正した数で確定する。
 */
export async function receiveInboundShipment(
  shipmentId: string,
  received: Array<{ line_id: string; received_quantity: number; received_cartons?: number | null; quantity_unit?: string | null }>
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { success: false, error: 'ログインしてください' }

  if (!received.length || received.some((r) => !r.line_id || !isInventoryInteger(r.received_quantity, 0)) || new Set(received.map((r) => r.line_id.toLowerCase())).size !== received.length) {
    return { success: false, error: '各明細を一度ずつ選び、受入数を0以上の整数で入力してください' }
  }
  if (received.some(r => r.received_cartons != null && (!isInventoryInteger(r.received_cartons, 0) || (!r.received_quantity && r.received_cartons > 0)))) {
    return { success: false, error: '実際の箱数は0以上の整数で入力してください。未着分の箱数は0か空欄です。' }
  }
  if (received.some(r => 'received_cartons' in r || 'quantity_unit' in r)) {
    const error = await verifyInboundSchema(supabase)
    if (error) return { success:false, error }
  }
  const { data, error } = await supabase.rpc('receive_inbound_shipment_atomic', {
    p_shipment_id: shipmentId, p_received: received,
  })
  if (error) return { success: false, error: inventoryRpcError(error) }

  if (!data?.success) return {success:false, error:'入庫を確認できません。再読込して在庫をご確認ください。'}
  revalidatePath('/deals')
  revalidatePath('/')
  revalidatePath('/inventory')
  revalidatePath('/logistics')
  revalidatePath('/portal')
  return { success: true }
}

export async function cancelInboundShipment(
  shipmentId: string
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient()
  const { error } = await supabase
    .from('inbound_shipments')
    .update({ status: 'cancelled' })
    .eq('id', shipmentId)
    .eq('status', 'in_transit')
    .select('id')
    .single()
  if (error) return { success: false, error: error.message }
  revalidatePath('/deals')
  revalidatePath('/')
  revalidatePath('/inventory')
  revalidatePath('/logistics')
  revalidatePath('/portal')
  return { success: true }
}

/** 追跡番号だけあとから入れる/直す (輸送会社から連絡が来たとき) */
export async function updateInboundField(
  shipmentId: string,
  field: 'tracking_number' | 'carrier_name' | 'eta_date' | 'note',
  value: string | null
): Promise<{ success: boolean; error?: string }> {
  const allowed = new Set(['tracking_number', 'carrier_name', 'eta_date', 'note'])
  if (!allowed.has(field)) return { success: false, error: 'forbidden field' }
  const supabase = await createClient()
  const { error } = await supabase
    .from('inbound_shipments')
    .update({ [field]: value || null })
    .eq('id', shipmentId)
    .select('id')
    .single()
  if (error) return { success: false, error: error.message }
  revalidatePath('/deals')
  revalidatePath('/')
  revalidatePath('/inventory')
  revalidatePath('/logistics')
  revalidatePath('/portal')
  return { success: true }
}
