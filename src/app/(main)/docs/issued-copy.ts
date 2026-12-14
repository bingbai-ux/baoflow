'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from '@/lib/actions/deal-access'
import { optionLine, offerNumber, yen, type OfferSnapshot } from '@/lib/process/offer-format'
import { jpDate, type InvoiceSnapshot } from '@/lib/process/invoice-format'

export type IssuedType = 'quotation' | 'invoice'
type Copy = {
  name:string; client:string|null; deal:string|null; status:string
  lines:{name:string; values:string[]}[]; note:string|null
}
const valid = (value:unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0

// 選んだ版をそのまま表示。現時点の見積で再計算せず、口座・宛先メール・共有用トークンも送らない。
export async function readIssuedCopy(kind:IssuedType, id:string, deal:string):Promise<Copy> {
  const db = await createClient()
  const denied = await requireSalesAccess(db)
  if (denied) throw new Error(denied)
  if (kind==='quotation') {
    const {data,error} = await db.from('price_offers').select('snapshot,status,choices,return_comment')
      .eq('id',id).eq('deal_id',deal).single()
    const original:OfferSnapshot = data?.snapshot
    if (error || !original?.items?.length || !original.round) throw new Error('見積内容を確認できませんでした')
    return {
      name:offerNumber(original), client:original.client_name, deal:original.deal_name, status:data.status,
      lines:original.items.map(item=>({name:item.name, values:item.options.map(o=>{
        if (!valid(o.quantity) || !valid(o.unit_jpy) || !valid(o.net_jpy) || !valid(o.tax_jpy)) throw new Error('金額を確認できませんでした')
        return optionLine(o) + (data.choices?.includes(o.quote_id) ? '　承認' : '')
      })})),
      note:data.return_comment || null,
    }
  }
  if (kind!=='invoice') throw new Error('この帳票には対応していません')
  const {data,error} = await db.from('order_agreements').select('status,snapshot')
    .eq('id',id).eq('deal_id',deal).single()
  const original:InvoiceSnapshot = data?.snapshot
  if (error || !original?.lines?.length || !valid(original.total_jpy)) throw new Error('請求内容を確認できませんでした')
  return {
    name:original.invoice_number, client:original.client_name, deal:original.deal_name, status:data.status,
    lines:original.lines.map(line=>{
      if (!valid(line.quantity) || !valid(line.unit_jpy) || !valid(line.net_jpy)) throw new Error('明細を確認できませんでした')
      return {name:line.name,values:[`${line.quantity.toLocaleString('ja-JP')}個　単価 ${yen(line.unit_jpy)}　小計 ${yen(line.net_jpy)}`]}
    }),
    note:`合計（税込） ${yen(original.total_jpy)}\n発行日 ${jpDate(original.issue_date)}　振込期限 ${jpDate(original.due_date)}`,
  }
}
