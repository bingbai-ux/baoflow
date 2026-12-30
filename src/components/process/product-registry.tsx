'use client'

// 再設計 工程2: 案件の商品一覧（1商品=1カード）。追加・編集・コピー・並べ替え（つかんで動かす / 上下ボタン）・削除。

import { useEffect, useLayoutEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Copy, GripVertical, Pencil, Trash2 } from 'lucide-react'
import type { CatalogNode } from '@/lib/actions/catalog'
import type { OptionItem } from '@/lib/actions/product-master'
import type { DealProduct, DealProductVariant } from '@/lib/types'
import { deleteProjectProduct, reorderProjectProducts } from '@/lib/actions/project-products'
import { ProductForm, EMPTY_PRODUCT, type ProductFormValue, type ProductSource } from '@/components/process/product-form'
import { useUi } from '@/components/ui/ui-store'
import { quantityUnit, quantityText, quoteCandidates, specDetails, specIssues } from '@/lib/process/package-spec'
import type { ConfirmationItem } from '@/lib/pdf/customer-confirmation'
import { DocumentUpload, ReadOriginal } from './artwork-panel'
import { WorkDialog } from '@/components/ui/work-dialog'

// 工程2で足した列（src/lib/types.ts の型は従来のまま残し、ここで足して読む）
type Product = DealProduct & { sort_order?: number | null; shipping_mode?: 'sea' | 'air' | null; shipping_arranger?: 'factory' | 'partner' | null; sample_required?: boolean | null; food_inspection_required?: boolean | null; category_note?: string | null }
type Variant = DealProductVariant & { size_mode?: ProductFormValue['sizeMode'] | null; diameter_mm?: number | null; capacity_text?: string | null; size_note?: string | null; material_note?: string | null; print_note?: string | null; accessories?: string[] | null; accessories_note?: string | null }
interface QuoteLite { variant_id?: string | null; quantity?: number | null }

const fmt = (n: number) => n.toLocaleString('ja-JP')
const str = (v: number | string | null | undefined) => v == null ? '' : String(Number(v))
const ghost = 'min-h-[44px] inline-flex items-center justify-center gap-1 rounded-full border border-[#E2E1DA] bg-white px-3 text-[12px] font-bold text-[#351E28] hover:bg-[#FBFAF6] disabled:opacity-40'
const pill = 'rounded-full px-2 py-[3px] text-[11px] font-bold whitespace-nowrap'

function variantSummary(v: Variant) {
  const size = [
    v.diameter_mm != null && `直径${v.diameter_mm}`, v.width_mm != null && `幅${v.width_mm}`,
    v.height_mm != null && `高さ${v.height_mm}`, v.depth_mm != null && `マチ${v.depth_mm}`,
  ].filter(Boolean).join(' × ')
  return [v.capacity_text, size && size + ' mm', v.material, v.material_note, v.print_color_count,
    v.color_description, v.pantone_colors, v.print_method, v.print_note, v.processing, ...(v.accessories ?? []),
    v.accessories_note, v.size_note, v.other_notes].filter(Boolean).join(' ／ ')
}

function toForm(p: Product, v: Variant | undefined, quantities: number[]): ProductFormValue {
  const mode = v?.size_mode || (v?.width_mm != null || v?.height_mm != null || v?.depth_mm != null ? 'box' : 'undecided') // 以前の画面で登録した商品は、寸法があれば「縦×横×奥行」として開く
  return {
    unit:quantityUnit(v?.quantity_unit),specification:v?.specification??null,variantLabel:v?.variant_label??'',
    l1: p.category_l1, l2: p.category_l2, l3: p.category_l3, categoryNote: p.category_note || '',
    material: v?.material || null, materialNote: v?.material_note || '', print: v?.print_color_count || null, printNote: v?.print_note || '',
    accessories: v?.accessories || [], accessoriesNote: v?.accessories_note || '',
    sizeMode: mode, w: str(v?.width_mm), h: str(v?.height_mm), d: str(v?.depth_mm), dia: str(v?.diameter_mm), capacity: v?.capacity_text || '', sizeNote: v?.size_note || '',
    quantities, shippingMode: p.shipping_mode || null, arranger: p.shipping_arranger || null, sample: !!p.sample_required, food: !!p.food_inspection_required, memo: p.product_memo || '',
  }
}

export function ProductRegistry({ dealId, products: rows, variants, quotes, catalog, options, readOnly, onEditorChange, onContinue, confirmedItems }: {
  confirmedItems: ConfirmationItem[]
  dealId: string; products: DealProduct[]; variants: DealProductVariant[]; quotes: QuoteLite[]; catalog: CatalogNode[]; options: OptionItem[]
  onContinue?: () => void; readOnly?: boolean; onEditorChange?: (editing: boolean) => void
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [order, setOrder] = useState<string[]>(rows.map(p => p.id))
  useEffect(() => { setOrder(rows.map(p => p.id)) }, [rows])
  const opener = useRef<HTMLElement | null>(null)
  const [editor, setEditor] = useState<{ source: ProductSource; mode: 'new' | 'edit' | 'copy'; productId: string | null; initial: ProductFormValue; key: number } | null>(null)
  useEffect(() => { onEditorChange?.(editor !== null); return () => onEditorChange?.(false) }, [editor, onEditorChange])
  const [confirm, setConfirm] = useState<Product | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const products = order.map(id => rows.find(p => p.id === id)).filter((p): p is Product => !!p)
  const variantsOf = (id: string) => (variants as Variant[]).filter(v => v.product_id === id).sort((a, b) => a.variant_order - b.variant_order)
  const quantitiesOf = (v?: Variant) => v ? quoteCandidates(v.requested_quantities,quotes.filter(q=>q.variant_id===v.id).map(q=>q.quantity)) : []

  const needsQuantity = products.filter(p => !variantsOf(p.id).length || variantsOf(p.id).some(v=> !quantitiesOf(v).length))
  // 開閉後の最初の描画までに移動を済ませ、利用者が続けて選んだ入力欄からフォーカスを奪わない。
  useLayoutEffect(() => {
    if (editor) {
      const form = document.getElementById('product-editor')
      form?.focus({ preventScroll: true })
      form?.scrollIntoView({ block:'start' })
    } else {
      opener.current?.focus()
      opener.current = null
    }
  }, [editor])
  const closeEditor = () => setEditor(null)
  const open = (mode: 'new' | 'edit' | 'copy', p?: Product, selection?: Variant, alternative=false) => {
    if (editor && !window.confirm('入力中の内容を捨てて、別の入力を始めますか？')) return
    setError(null)
    opener.current = document.activeElement as HTMLElement | null
    const variant = selection ?? (p && variantsOf(p.id)[0])
    const editing=mode==='edit'
    const initial=p?toForm(p,variant,quantitiesOf(variant)):EMPTY_PRODUCT
    setEditor({mode,source:{mode,sample:p?.sample_required,food:p?.food_inspection_required,alternative,
      variantId:editing?variant?.id:undefined,revision:editing?variant?.spec_revision:null,
      templateLocked:editing&&!!variant?.specification,unitLocked:editing&&!!variant},
      productId:p&&(editing||alternative)?p.id:null,initial:!editing&&alternative?{...initial,variantLabel:''}:initial,key:Date.now()})
  }
  const saveOrder = (next: string[]) => {
    const before = order
    setOrder(next); setError(null)
    startTransition(async () => {
      const res = await reorderProjectProducts(dealId, next)
      if (res.error) { setOrder(before); setError(`並べ替えを保存できませんでした（${res.error}）。元の順番に戻しました。`); return }
      router.refresh()
    })
  }
  const move = (id: string, to: number) => {
    const from = order.indexOf(id)
    if (from < 0 || to < 0 || to >= order.length || from === to) return
    const next = [...order]; next.splice(from, 1); next.splice(to, 0, id)
    saveOrder(next)
  }
  const remove = (p: Product) => {
    setConfirm(null); setError(null)
    startTransition(async () => {
      const res = await deleteProjectProduct(p.id, dealId)
      if (res.error) { setError(res.error); return }
      toast('商品を削除しました'); router.refresh()
    })
  }

  return (
    <div className="space-y-3">
      {!editor && !readOnly && !!products.length && (!!needsQuantity.length || onContinue) && <div className="ux-callout">
        {needsQuantity.length ? <>
          <p>見積数量がない仕様を含む商品が {needsQuantity.length} 件あります。</p>
          <button type="button" className="ux-text-action" onClick={() => {
            const first=needsQuantity[0],target=variantsOf(first.id).find(v=>!quantitiesOf(v).length)
            open('edit',first,target,!!target&&target.id!==variantsOf(first.id)[0]?.id)
          }}>数量を入力する</button>
        </> : <>
          <p>見積数量を登録済みです。</p>
          <button type="button" className="ux-text-action" onClick={onContinue}>顧客確認・工場見積を開く</button>
        </>}
      </div>}
      <div hidden={!!editor} className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[12.5px] text-[#84787D] tabular-nums">{products.length}商品</p>
        {!readOnly && <button type="button" onClick={() => open('new')} className={ghost + ' !bg-[#351E28] !text-[#C9A2B8] !border-[#351E28]'}>＋ 商品を追加</button>}
      </div>
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616]">{error}</p>}

      <ol aria-label="登録した商品" className="space-y-2">
        {products.map((p, i) => {
          const vs = variantsOf(p.id), v = vs[0], qs = quantitiesOf(v)
          const path = [p.category_l1, p.category_l2, p.category_l3].filter(Boolean).join(' › ')
          const notes = [p.category_note, v?.material_note, v?.print_note, v?.accessories_note, v?.size_note].filter(Boolean).join(' / ')
          const isEditing = editor?.mode === 'edit' && editor.productId === p.id
          return (
            <li key={p.id} hidden={!!editor && !isEditing} data-product-id={p.id} draggable={!readOnly && !editor && products.length > 1}
              onDragStart={e => { setDragging(p.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', p.id) }}
              onDragOver={e => { if (dragging && dragging !== p.id) { e.preventDefault(); e.dataTransfer.dropEffect = 'move' } }}
              onDrop={e => { e.preventDefault(); if (dragging) move(dragging, i); setDragging(null) }}
              onDragEnd={() => setDragging(null)}
              className={(isEditing ? '' : 'rounded-[16px] border bg-white border-[#E2E1DA]') + (dragging === p.id ? ' opacity-50' : '')}>
              <div hidden={isEditing} className="flex gap-2 p-3 sm:gap-3 sm:p-4">
                {!readOnly && products.length > 1 && <span aria-hidden="true" title="つかんで並べ替え" className="hidden cursor-grab select-none self-start pt-1 text-[#84787D] sm:block"><GripVertical className="h-4 w-4" /></span>}
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-bold text-[#351E28] break-words"><span className="mr-2 tabular-nums text-[#84787D]">{i + 1}</span>{p.description}</p>
                  <p className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-[#84787D]">
                    {path && <span>{path}</span>}
                    <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>{p.shipping_mode === 'sea' ? '船便' : p.shipping_mode === 'air' ? 'エアー' : '配送方法 未定'}{p.shipping_arranger === 'factory' ? '・工場手配' : p.shipping_arranger === 'partner' ? '・提携業者' : ''}</span>
                    <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>{p.sample_required == null ? 'サンプル 未記録' : p.sample_required ? 'サンプルあり' : 'サンプルなし'}</span>
                    <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>{p.food_inspection_required == null ? '食品検査 未記録' : p.food_inspection_required ? '食品検査あり' : '食品検査なし'}</span>
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1">
                    <span className="mr-1 text-[11px] text-[#84787D]">{vs.length > 1 && `${v.variant_label}の`}見積数量（{quantityUnit(v?.quantity_unit)}）</span>
                    {qs.map(q => <span key={q} className={pill + ' !text-[12.5px] bg-[#EFEFEA] border border-[#E2E1DA] text-[#351E28] tabular-nums'}>{fmt(q)}</span>)}
                    {!qs.length && <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>数量が未登録です</span>}
                  </div>
                  {v?.specification&&<details className="mt-2 text-[12px] break-words">
                    <summary className="min-h-11 cursor-pointer py-3 font-bold">製造仕様を確認{specIssues(v.specification).length>0?'・未確認 '+specIssues(v.specification).length+'件':''}</summary>
                    <p>{specDetails(v.specification).join(' ／ ')}</p>
                    {specIssues(v.specification).length>0&&<p>製造までに確認　{specIssues(v.specification).join('・')}</p>}
                  </details>}
                  {vs.map(variant=>{
                    const ref=variant.specification?.drawing
                    if(!ref||!variant.spec_revision)return null
                    const file=confirmedItems.find(i=>i.variant_id===variant.id&&i.spec_revision===variant.spec_revision)?.diagram
                    return <div key={variant.id+variant.spec_revision} className="my-2 border-t border-[#E2E1DA] pt-2 text-sm">
                      <p>{variant.variant_label} · 図面 {ref.number} · {ref.position}</p>
                      {file?<ReadOriginal drawing={file}/>:readOnly?<p>原本未確認</p>:
                        <DocumentUpload scope={{dealId,variantId:variant.id,revision:variant.spec_revision,orderId:null}} version={ref.version}/>}
                    </div>
                  })}
                  {!readOnly&&v&&<button type="button" className="ux-text-action" onClick={()=>open('copy',p,v,true)}>＋ 仕様案を追加</button>}
                  {vs.length > 1 && <details className="mt-2 text-[12px] break-words">
                    <summary className="min-h-11 cursor-pointer py-3 font-bold">仕様案 {vs.length}件を比較</summary>
                    <p>すべての仕様が顧客の確認対象です。工場には必要な案だけを選んで依頼できます。</p>
                    {vs.map((variant, index) => <div key={variant.id} className="mt-2 border-t pt-2">
                      <b>{variant.variant_label || `仕様 ${index + 1}`}（顧客確認の対象）</b>
                      <p>{variantSummary(variant)}</p>
                      {variant.specification&&<p>{specDetails(variant.specification).join(' ／ ')}</p>}
                      {!readOnly&&<div className="flex flex-wrap gap-2">
                        {index>0&&<button type="button" className="ux-text-action" onClick={()=>open('edit',p,variant,true)}>この案を編集</button>}
                        <button type="button" className="ux-text-action" onClick={()=>open('copy',p,variant,true)}>この仕様を複製</button>
                      </div>}
                      <p className="tabular-nums">数量　{quantitiesOf(variant).map(q => quantityText(q,variant.quantity_unit)).join(' ／ ') || '未登録'}</p>
                    </div>)}
                  </details>}
                  {(notes || p.product_memo) && <p className="mt-2 text-[12px] text-[#351E28] break-words">{notes && <span className="block"><span className="text-[#84787D]">自由記入: </span>{notes}</span>}{p.product_memo && <span className="block"><span className="text-[#84787D]">備考: </span>{p.product_memo}</span>}</p>}
                </div>
                {!readOnly && <div className="flex flex-shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-start">
                  {products.length > 1 && <span className="flex gap-1">
                    <button type="button" aria-label={`${i + 1}番目の商品を上へ`} disabled={pending || i === 0 || !!editor} onClick={() => move(p.id, i - 1)} className={ghost + ' !px-0 w-[44px]'}>↑</button>
                    <button type="button" aria-label={`${i + 1}番目の商品を下へ`} disabled={pending || i === products.length - 1 || !!editor} onClick={() => move(p.id, i + 1)} className={ghost + ' !px-0 w-[44px]'}>↓</button>
                  </span>}
                  <button type="button" onClick={() => open('edit', p)} className={ghost} aria-label={`${i + 1}番目の商品を編集`}><Pencil className="h-3.5 w-3.5" aria-hidden="true" />編集</button>
                  <button type="button" onClick={() => open('copy', p)} className={ghost} aria-label={`${i + 1}番目の商品をコピー`}><Copy className="h-3.5 w-3.5" aria-hidden="true" />コピー</button>
                  <button type="button" onClick={() => setConfirm(p)} disabled={pending || !!editor} aria-label={`${i + 1}番目の商品を削除`} className={ghost + ' !border-[#FF5C34] !text-[#B03616] !px-0 w-[44px]'}><Trash2 className="h-4 w-4" aria-hidden="true" /></button>
                </div>}
              </div>
              {isEditing && editor && <div>
                <ProductForm key={editor.key} source={editor.source} dealId={dealId} productId={p.id} initial={editor.initial} catalog={catalog} options={options} title={`${i + 1}番目の商品を編集`}
                  onCancel={closeEditor} onSaved={() => { closeEditor(); toast('商品を保存しました'); router.refresh() }} />
              </div>}
            </li>
          )
        })}
      </ol>
      {!products.length && !editor && <div className="rounded-[16px] border border-dashed border-[#E2E1DA] p-6 text-center text-[13px]">商品はまだありません{!readOnly && '。「＋ 商品を追加」で仕様と見積数量を登録してください。'}</div>}

      {editor && editor.mode !== 'edit' && (
        <ProductForm key={editor.key} source={editor.source} dealId={dealId} productId={editor.productId} initial={editor.initial} catalog={catalog} options={options}
          title={editor.source.alternative?'仕様案を追加':editor.mode === 'copy' ? 'コピーして追加' : '商品を追加'}
          onCancel={closeEditor} onSaved={name => { closeEditor(); toast(`「${name}」を登録しました`); router.refresh() }} />
      )}
      {!readOnly && !editor && products.length >= 4 && <button type="button" onClick={() => open('new')} className={ghost + ' w-full !rounded-[16px] border-dashed'}>＋ 商品を追加</button>}

      {confirm && (
        <WorkDialog title="削除の確認" close={() => setConfirm(null)}>
          <div className="p-4">
            <p className="text-[15px] font-bold">この商品を削除しますか？</p>
            <p className="mt-2 text-[13px] break-words">{confirm.description}</p>
            <p className="mt-1 text-[12.5px] text-[#84787D]">{variantsOf(confirm.id).length > 1 && `仕様案 ${variantsOf(confirm.id).length}件がすべて削除されます。`}元に戻せません。</p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className={ghost} onClick={() => setConfirm(null)}>やめる</button>
              <button type="button" className={ghost + ' !border-[#FF5C34] !text-[#B03616]'} onClick={() => remove(confirm)}>削除する</button>
            </div>
          </div>
        </WorkDialog>
      )}
    </div>
  )
}
