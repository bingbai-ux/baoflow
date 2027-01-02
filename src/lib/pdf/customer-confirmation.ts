import { PDFDocument, rgb } from 'pdf-lib'
import { specDetails, quantityText, type PackageSpec, type QuantityUnit } from '@/lib/process/package-spec'
import fontkit from '@pdf-lib/fontkit'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

// 再設計 工程3: 顧客へ送る「商品内容の確認」の明細PDF。

export interface ConfirmationItem {
  variant_id?:string|null;spec_revision?:string|null
  quantity_unit?:QuantityUnit|null; variant_label?:string; specification?:PackageSpec|null; diagram?:{id:string;version:string;sha256:string}|null
  width_mm?:number|null; height_mm?:number|null; depth_mm?:number|null; diameter_mm?:number|null; capacity_text?:string|null
  material?:string|null; print_color_count?:string|null; print_method?:string|null; processing?:string|null; accessories?:string[]|null
  color_description?:string|null; pantone_colors?:string|null
  name: string; quantities: number[]; shipping_mode?: string | null; sample_required?: boolean; food_inspection_required?: boolean; notes?: string | null; memo?: string | null }
export interface ConfirmationSnapshot { revision?: string; deal_name: string | null; deal_code: string | null; client_name: string | null; brand: string | null; desired_delivery_date: string | null; items: ConfirmationItem[] }

let fontBytes: Promise<Uint8Array> | undefined
const INK = rgb(0.208, 0.118, 0.157), SOFT = rgb(0.518, 0.471, 0.49)

export function itemLines(item: ConfirmationItem): string[] {
  const extras = [item.shipping_mode === 'sea' ? '船便' : item.shipping_mode === 'air' ? '航空便' : null, item.sample_required ? 'サンプルあり' : null, item.food_inspection_required ? '食品検査あり' : null].filter(Boolean).join(' ・ ')
  const params=[item.width_mm&&'幅 '+item.width_mm+'mm',item.height_mm&&'高さ '+item.height_mm+'mm',item.depth_mm&&'奥行 '+item.depth_mm+'mm',item.diameter_mm&&'直径 '+item.diameter_mm+'mm',item.capacity_text,
    item.material,item.print_color_count,item.print_method,item.color_description,item.pantone_colors,item.processing,...(item.accessories??[])].filter(Boolean)
  return [item.variant_label?'仕様　'+item.variant_label:'',params.join(' ／ '),
    `数量: ${item.quantities.map(q => item.quantity_unit?quantityText(q,item.quantity_unit):q.toLocaleString('ja-JP')).join(' / ')}`,
    ...specDetails(item.specification),extras, item.notes ? `補足: ${item.notes}` : '', item.memo ? `備考: ${item.memo}` : ''].filter(Boolean)
}

export async function customerConfirmationPDF(s: ConfirmationSnapshot, issuedOn: string, issuerName: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  fontBytes ??= readFile(join(process.cwd(), 'public/fonts/NotoSansJP-Regular.ttf'))
  const font = await pdf.embedFont(await fontBytes, { subset: false, features: { locl: false, liga: false, clig: false, calt: false, kern: false, frac: false, numr: false, dnom: false } })
  pdf.setTitle(`商品内容のご確認 ${s.deal_code || ''}`)
  const W = 595.28, H = 841.89, LEFT = 48, MAX = W - LEFT * 2
  let page = pdf.addPage([W, H]), y = H - 56
  const write = (raw: string, size = 11, color = INK, indent = 0) => {
    let part = ''
    const flush = () => {
      if (y - size < 56) { page = pdf.addPage([W, H]); y = H - 56 }
      page.drawText(part, { x: LEFT + indent, y, size, font, color }); y -= size + 7; part = ''
    }
    // 制御文字を除き、幅に収まるところで折り返す
    for (const ch of raw.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, ' ')) {
      if (font.widthOfTextAtSize(part + ch, size) > MAX - indent) flush()
      part += ch
    }
    if (part) flush()
  }
  write('商品内容のご確認', 20)
  if(s.revision) write('確認版　'+s.revision.slice(0,8)+'　数量は比較候補です。発注は確定しません。',10,SOFT)
  y -= 6
  write(`${s.client_name || ''} 御中`, 14)
  write(`件名: ${s.deal_name || ''}${s.brand ? `（${s.brand}）` : ''}　　番号: ${s.deal_code || ''}`, 10, SOFT)
  write(`作成日: ${issuedOn}${s.desired_delivery_date ? `　　ご希望納期: ${s.desired_delivery_date}` : ''}`, 10, SOFT); y -= 10
  s.items.forEach((item, i) => {
    write(`${i + 1}. ${item.name}`, 12)
    for (const line of itemLines(item)) write(line, 10, SOFT, 14)
    y -= 8
  })
  y -= 6
  write('内容に問題がなければ、メールのリンクから「この内容で進める」を押してください。', 10)
  write(`${issuerName} (bao)`, 10, SOFT)
  pdf.getPages().forEach((p, i) => p.drawText(`${i + 1} / ${pdf.getPageCount()}`, { x: W - 80, y: 30, size: 9, font, color: SOFT }))
  return pdf.save()
}
