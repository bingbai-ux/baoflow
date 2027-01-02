'use client'

// 再設計 工程2: 商品の登録フォーム。
// 基本はすべて「押して選ぶ」。選択肢にないときだけ各項目の自由記入欄を使う。
// 順番: ①種類・形状・ディテール → ②素材・印刷・付属品 → ③大きさ → ④数量 → ⑤配送 → ⑥サンプル・食品検査 → ⑦備考

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import type { CatalogNode } from '@/lib/actions/catalog'
import type { OptionItem } from '@/lib/actions/product-master'
import { saveProjectProduct, type ProjectProductInput } from '@/lib/actions/project-products'
import { focusTask } from './task-checklist'
import { productName } from '@/lib/process/product-name'
import { ROLL_FIELDS, hasRollNotes, readRollField, freeSizeNote, replaceFreeSizeNote, updateRollField, validRollValue, invalidRollField } from '@/lib/process/roll-spec-notes'

import { SpecFields } from './spec-fields'
import { QUANTITY_UNITS, emptySpec, cleanSpec, filmFromInputs, specDetails, type PackageSpec, type QuantityUnit } from '@/lib/process/package-spec'

export interface ProductFormValue {
  unit: QuantityUnit | null
  specification: PackageSpec | null
  variantLabel: string
  l1: string | null; l2: string | null; l3: string | null; categoryNote: string
  material: string | null; materialNote: string
  print: string | null; printNote: string
  accessories: string[]; accessoriesNote: string
  sizeMode: 'box' | 'round' | 'capacity' | 'undecided'
  w: string; h: string; d: string; dia: string; capacity: string; sizeNote: string
  quantities: number[]
  shippingMode: 'sea' | 'air' | null; arranger: 'factory' | 'partner' | null
  sample: boolean; food: boolean
  memo: string
}

export const EMPTY_PRODUCT: ProductFormValue = {
  unit:'個',specification:null,variantLabel:'',
  l1: null, l2: null, l3: null, categoryNote: '', material: null, materialNote: '', print: null, printNote: '', accessories: [], accessoriesNote: '',
  sizeMode: 'undecided', w: '', h: '', d: '', dia: '', capacity: '', sizeNote: '', quantities: [], shippingMode: null, arranger: null, sample: false, food: false, memo: '',
}

const PARTS = ['商品仕様', '数量・配送', '検査・備考', '入力確認'] as const
const GUIDE = [
  '包装の種類・素材・大きさを選びます。未定の項目は空欄で進めます。',
  '比較したい見積数量を1つ以上選び、配送方法を指定します。',
  'サンプルと食品検査の要否を確認し、伝えたいことがあれば備考に記入します。',
  '保存する内容を確認します。直したい項目は「修正」から戻れます。',
]
export type ProductSource = { alternative?: boolean; variantId?: string; revision?:string|null; unitLocked?:boolean; templateLocked?:boolean; mode: 'new' | 'copy' | 'edit'; sample?: boolean | null; food?: boolean | null }

const QUICK_QUANTITIES = [500, 1000, 3000, 5000, 10000, 30000]
const QUANTITY_PRESETS = [
  { label: '小ロット比較', values: [500, 1000, 3000] },
  { label: '標準比較', values: [5000, 10000, 20000] },
  { label: '量産比較', values: [10000, 30000, 50000] },
] as const
const WHEEL_QUANTITIES = [100, 200, 300, 500, 800, 1000, 1500, 2000, 3000, 5000, 8000, 10000, 15000, 20000, 30000, 50000, 80000, 100000, 200000, 300000, 500000, 1000000]
const CAPACITIES = ['100g', '200g', '250g', '500g', '1kg', '2kg', '5kg']
const fmt = (n: number) => n.toLocaleString('ja-JP')

const chip = 'min-h-[44px] inline-flex items-center justify-center rounded-full border px-4 text-[12.5px] font-bold transition-colors duration-150 disabled:opacity-50'
const chipOff = chip + ' border-[#E2E1DA] bg-white text-[#351E28] hover:bg-[#FBFAF6]'
const chipOn = chip + ' border-[#351E28] bg-[#351E28] text-[#C9A2B8]'
const input = 'w-full min-h-[44px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-3.5 text-[14px] text-[#351E28] outline-none focus:border-[#351E28]'
const freeInput = input + ' mt-2 !min-h-[40px] !text-[12.5px]'
const groupTitle = 'text-[12.5px] font-bold text-[#351E28] mb-1.5'

function Chips({ label, options, value, onChange, empty }: { label: string; options: string[]; value: string | null; onChange: (v: string | null) => void; empty?: string }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map(o => <button key={o} type="button" aria-pressed={value === o} onClick={() => onChange(value === o ? null : o)} className={value === o ? chipOn : chipOff}>{o}</button>)}
      {!options.length && <span className="self-center text-[12.5px] text-[#84787D]">{empty || '選択肢なし'}</span>}
    </div>
  )
}

function Section({ n, title, children, hint }: { n: number; title: string; children: React.ReactNode; hint?: string }) {
  return (
    <section id={'part-' + n} aria-label={title} className="border-t border-[#E2E1DA] pt-4 first:border-0 first:pt-0">
      <h4 className="mb-3 text-[15px] font-bold text-[#351E28]"><span className="mr-2 tabular-nums text-[#84787D]">{n}</span>{title}{hint && <span className="ml-2 text-[11px] font-normal text-[#84787D]">{hint}</span>}</h4>
      <div className="space-y-4">{children}</div>
    </section>
  )
}

/** 数量のスロット（上下に回して中央の数量を選ぶ）。 */
function QuantityWheel({ onPick, taken }: { onPick: (n: number) => void; taken: number[] }) {
  const ROW = 44
  const box = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(5)
  useEffect(() => { if (box.current) box.current.scrollTop = 5 * ROW }, [])
  const value = WHEEL_QUANTITIES[index]
  return (
    <div className="flex items-center gap-3">
      <div className="relative w-[140px]">
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-[44px] h-[44px] rounded-[12px] border border-[#351E28]" />
        <div ref={box} role="listbox" aria-label="数量のスロット" aria-activedescendant={`slot-${value}`} tabIndex={0}
          onScroll={e => setIndex(Math.max(0, Math.min(WHEEL_QUANTITIES.length - 1, Math.round(e.currentTarget.scrollTop / ROW))))}
          onKeyDown={e => {
            const next = e.key === 'ArrowDown' ? index + 1 : e.key === 'ArrowUp' ? index - 1
              : e.key === 'Home' ? 0 : e.key === 'End' ? WHEEL_QUANTITIES.length - 1 : null
            if (next != null) {
              e.preventDefault()
              const at = Math.max(0, Math.min(WHEEL_QUANTITIES.length - 1, next))
              setIndex(at)
              box.current?.scrollTo({ top: at * ROW })
            } else if (e.key === 'Enter' && !taken.includes(value)) { e.preventDefault(); onPick(value) }
          }}
          className="h-[132px] snap-y snap-mandatory overflow-y-auto rounded-[12px] bg-[#EFEFEA] py-[44px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#351E28]" style={{ scrollbarWidth: 'none' }}>
          {WHEEL_QUANTITIES.map((q, i) => (
            <button key={q} type="button" role="option" id={`slot-${q}`} aria-selected={i === index} tabIndex={-1} onClick={() => { setIndex(i); box.current?.scrollTo({ top: i * ROW }) }}
              className={'block h-[44px] w-full snap-center text-center text-[14px] tabular-nums ' + (i === index ? 'font-extrabold text-[#351E28]' : 'text-[#84787D]')}>{fmt(q)}</button>
          ))}
        </div>
      </div>
      <button type="button" disabled={taken.includes(value)} onClick={() => onPick(value)} className={chipOff}>{taken.includes(value) ? `${fmt(value)} は追加済み` : `${fmt(value)} を追加`}</button>
    </div>
  )
}

export function ProductForm({ dealId, productId, initial, source, catalog, options, title, onSaved, onCancel }: {
  dealId: string; productId: string | null; initial: ProductFormValue; catalog: CatalogNode[]; options: OptionItem[]
  source: ProductSource; title: string; onSaved: (name: string) => void; onCancel: () => void
}) {
  const [part, setPart] = useState(0)
  const [rollOpen, setRollOpen] = useState(false)
  const [all, setAll] = useState(false)
  const [touched, setTouched] = useState({ sample: false, food: false })
  const [f, setF] = useState<ProductFormValue>(initial)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [wheel, setWheel] = useState(false)
  const [manual, setManual] = useState('')
  const [quantityError,setQuantityError] = useState<string|null>(null)
  const request = useRef<{ key: string; id: string } | null>(null)
  const set = <K extends keyof ProductFormValue>(k: K, v: ProductFormValue[K]) => {
    if (k === 'sample' || k === 'food') setTouched(s => ({ ...s, [k]: true }))
    setError(null)
    if (k === 'quantities' && !manual.trim()) setQuantityError(null)
    setF(s => ({ ...s, [k]: v }))
  }
  const dirty = !!manual.trim() || JSON.stringify(f) !== JSON.stringify(initial)
  const rollSelected = hasRollNotes(f.sizeNote) || /フィルム|ロール|film|roll/i.test([f.l1, f.l2, f.l3, f.categoryNote].filter(Boolean).join(' '))
  const showRoll = f.specification?.template==='film' || (f.specification===null && (rollOpen || rollSelected))
  const unit = f.unit || '単位未選択'
  const currentSpec = () => {
    if(showRoll) return cleanSpec(filmFromInputs(f.specification??emptySpec('film'),f.sizeNote))
    return f.specification ? cleanSpec(f.specification) : null
  }
  const chooseSpec = (spec:PackageSpec|null)=>{
    setError(null)
    setF(old=>({...old,specification:spec,unit:!source.unitLocked && spec?.template==='film'&&old.specification?.template!=='film'?null:old.unit}))
  }

  const l1s = useMemo(() => catalog.filter(c => c.level === 1), [catalog])
  const l1 = l1s.find(c => c.name === f.l1)
  const l2s = useMemo(() => l1 ? catalog.filter(c => c.level === 2 && c.parent_id === l1.id) : [], [catalog, l1])
  const l2 = l2s.find(c => c.name === f.l2)
  const l3s = useMemo(() => l2 ? catalog.filter(c => c.level === 3 && c.parent_id === l2.id) : [], [catalog, l2])
  const opt = (kind: OptionItem['kind'], current: string[]) => {
    const names = options.filter(o => o.kind === kind).map(o => o.name)
    return [...names, ...current.filter(c => c && !names.includes(c))] // マスターから消えた値も、この商品に入っている間は出す
  }

  const payload = (): Omit<ProjectProductInput, 'request_id'> => ({
    deal_id: dealId, product_id: productId,
    variant_id:source.variantId || null, spec_revision:source.revision || null, quantity_unit:f.unit,
    alternative:!!source.alternative, variant_label:f.variantLabel.trim(), specification:f.specification,
    category_l1: f.l1, category_l2: f.l2, category_l3: f.l3, category_note: f.categoryNote.trim() || null,
    size_mode: f.sizeMode, width_mm: f.w.trim() || null, height_mm: f.h.trim() || null, depth_mm: f.d.trim() || null, diameter_mm: f.dia.trim() || null,
    capacity_text: f.capacity.trim() || null, size_note: f.sizeNote.trim() || null,
    material: f.material, material_note: f.materialNote.trim() || null, print_color_count: f.print, print_note: f.printNote.trim() || null,
    accessories: f.accessories, accessories_note: f.accessoriesNote.trim() || null,
    quantities: [...f.quantities].sort((a, b) => a - b),
    shipping_mode: f.shippingMode, shipping_arranger: f.arranger, sample_required: f.sample, food_inspection_required: f.food, memo: f.memo.trim() || null,
  })
  const preview = productName(payload())

  const addQuantity = (n: number) => { if (Number.isInteger(n) && n >= 1 && n <= 100000000 && !f.quantities.includes(n)) set('quantities', [...f.quantities, n].sort((a, b) => a - b)) }
  const addManual = () => {
    const text=manual.normalize('NFKC').trim()
    const n=Number(text.replaceAll(',',''))
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text) || n<1 || n>100000000) {
      setQuantityError('数量は1〜100,000,000の整数で入力してください。')
      return
    }
    if (f.quantities.includes(n)) {
      setQuantityError(fmt(n)+'はすでに選んでいます。別の数量を入れるか、入力欄を空にしてください。')
      return
    }
    setQuantityError(null); setError(null); addQuantity(n); setManual('')
  }
  const numeric = (v: string) => v === '' || (/^[0-9]+(\.[0-9]+)?$/.test(v) && Number(v) > 0)
  const sizeFields: Array<[keyof ProductFormValue & ('w' | 'h' | 'd' | 'dia'), string]> = f.sizeMode === 'box' ? [['w', '横（幅）'], ['h', '縦（高さ）'], ['d', '奥行（マチ・深さ）']] : f.sizeMode === 'round' ? [['dia', '直径'], ['h', '高さ']] : []

  const stateOf = (field: 'sample' | 'food') => {
    if (source.mode === 'edit' && source[field] === f[field]) return '保存済み'
    if (touched[field]) return '選択済み・保存前'
    if (source.mode === 'copy' && typeof source[field] === 'boolean') return 'コピー元の値・保存前'
    return source.mode === 'new' ? '未確認・初期値' : '記録なし・初期値'
  }
  const choice = (field: 'sample' | 'food') => field === 'food' ? (f.food ? '必要' : '必要ない') : (f.sample ? '頼む' : '頼まない')
  const review = [
    [
      ...(source.alternative ? [['仕様名',f.variantLabel]]:[]),
      ...(f.specification ? [['仕様の詳細',specDetails(f.specification).join(' ／ ')]]:[]),
      ['種類・形状', [f.l1, f.l2, f.l3, f.categoryNote].filter(Boolean).join(' ／ ')],
      ['素材・印刷', [f.material, f.materialNote, f.print, f.printNote].filter(Boolean).join(' ／ ')],
      ['付属品', [...f.accessories, f.accessoriesNote].filter(Boolean).join(' ／ ')],
      ['大きさ', [f.sizeMode === 'undecided' ? '未定' : f.sizeMode === 'capacity' ? f.capacity
        : sizeFields.filter(([k]) => f[k]).map(([k, t]) => `${t} ${f[k]}mm`).join(' × '), f.sizeNote].filter(Boolean).join(' ／ ')],
    ],
    [
      ['見積数量', f.quantities.map(n => fmt(n) + unit).join(' ／ ') || '未選択・1つ以上必要です'],
      ['配送方法', f.shippingMode === 'air' ? '航空便' : f.shippingMode === 'sea' ? '船便' : '未定'],
      ['配送の手配', f.arranger === 'factory' ? '工場' : f.arranger === 'partner' ? '提携の配送業者' : '未定'],
    ],
    [
      ['サンプル', `${choice('sample')}（${stateOf('sample')}）`],
      ['食品検査', `${choice('food')}（${stateOf('food')}）`],
      ['備考', f.memo],
    ],
  ]
  const [focusRequest, setFocusRequest] = useState<{ id:string } | null>(null)
  useLayoutEffect(() => {
    if (focusRequest) focusTask(focusRequest.id)
  }, [focusRequest])
  const go = (n: number, focus = 'part-guide') => {
    setAll(false)
    setPart(n)
    setFocusRequest({ id:focus })
  }
  const correct = (n: number, id: string) => {
    if (all) setFocusRequest({ id })
    else go(n, id)
    return false
  }
  const valid = (n: number) => {
    setError(null)
    if (n===0 && source.alternative && !f.variantLabel.trim()){
      setError('仕様を見分ける名前を入力してください。')
      return correct(0,'variant-label')
    }
    if (n===1 && !f.unit) {
      setQuantityError('見積数量の単位を選んでください。')
      return correct(1,'quantity-unit')
    }
    if (n === 1 && manual.trim()) {
      setQuantityError(current => current || '手入力した数量が未追加です。「この数量を追加」を押すか、入力欄を空にしてください。')
      return correct(1, 'manual-quantity')
    }
    if (n === 1 && !f.quantities.length) {
      setQuantityError('見積を取りたい数量を1つ以上選んでください')
      return correct(1, 'manual-quantity')
    }
    const rollInvalid = invalidRollField(f.sizeNote)
    if (n === 0 && rollInvalid) {
      setError(rollInvalid.label + ' の入力を確認してください。未定なら空欄にできます。')
      return correct(0, 'roll-field-' + rollInvalid.key)
    }
    if(n===0) {
      try {currentSpec()} catch (e) {
        setError(e instanceof Error ? e.message:'仕様を確認してください。')
        return correct(0,'spec-sheet')
      }
    }
    const invalid = sizeFields.find(([k]) => !numeric(f[k].trim()))
    if (n === 0 && invalid) {
      setError('大きさは 0 より大きい数字（mm）で入力してください。決まっていなければ空欄のままで登録できます')
      return correct(0, 'size-' + invalid[0])
    }
    return true
  }
  const submit = () => {
    if (!valid(0) || !valid(1)) return
    const body = {...payload(),specification:currentSpec()}, key = JSON.stringify(body)
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() } // 同じ内容の押し直しは同じ要求IDで送る（二重登録を防ぐ）
    startTransition(async () => {
      const res = await saveProjectProduct({ request_id: request.current!.id, ...body })
      if (res.error || !res.productId) { setError(res.error || '登録できませんでした'); return }
      onSaved(res.name || preview)
    })
  }

  return (
    <div id="product-editor" tabIndex={-1} data-case-unsaved={dirty ? 'true' : undefined} className="rounded-[16px] border border-[#351E28] bg-white p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0"><h3 className="text-[15px] font-bold text-[#351E28]">{title}<small className="prod-status">{dirty ? '未保存の変更' : source.mode === 'edit' ? '保存済みの内容' : '保存前'}</small></h3>
          <p className="mt-1 text-[12.5px] text-[#351E28]"><span className="text-[#84787D]">商品名（自動）　</span><span data-testid="product-name-preview">{preview}</span></p></div>
        <Link href="/settings/product-master" target="_blank" className="min-h-[44px] inline-flex items-center text-[11px] text-[#84787D] underline">選択肢を編集</Link>
      </div>

      <nav className="prod-steps" aria-label="商品入力の手順">
        {PARTS.map((text, i) => <button type="button" key={text} aria-current={!all && part === i ? 'step' : undefined}
          onClick={() => go(i)}><span>{i + 1}</span>{text}</button>)}
      </nav>
      <div className="prod-guide">
        <p id="part-guide" tabIndex={-1}>{all ? '必須項目は見積数量です。その他は未定でも保存できます。' : GUIDE[part]}</p>
        <button type="button" className="ux-text-action" aria-pressed={all} onClick={() => all ? go(part === 3 ? 0 : part) : setAll(true)}>
          {all ? '手順に戻る' : '全項目を開く'}
        </button>
      </div>
      <div className="product-parts">
        {(part === 0 || all) && <>
        {source.alternative&&<label className="block text-[13px]">仕様名<input id="variant-label" maxLength={80} className="spec-input" placeholder="例　12oz・両面コート" value={f.variantLabel} onChange={e=>set('variantLabel',e.target.value)}/></label>}
        <SpecFields value={f.specification} locked={!!source.templateLocked} film={hasRollNotes(f.sizeNote)} change={chooseSpec}/>
        {!source.alternative&&<Section n={1} title="種類・形状・ディテール" hint="各項目で1つ選択">
          <div><p className={groupTitle}>種類</p><Chips label="種類" options={l1s.map(c => c.name)} value={f.l1} onChange={v => setF(s => ({ ...s, l1: v, l2: null, l3: null }))} /></div>
          {f.l1 && l2s.length > 0 && <div><p className={groupTitle}>形状</p><Chips label="形状" options={l2s.map(c => c.name)} value={f.l2} onChange={v => setF(s => ({ ...s, l2: v, l3: null }))} /></div>}
          {f.l2 && l3s.length > 0 && <div><p className={groupTitle}>ディテール</p><Chips label="ディテール" options={l3s.map(c => c.name)} value={f.l3} onChange={v => set('l3', v)} /></div>}
          <label className="block text-[11px] text-[#84787D]"><span className="sr-only">種類・形状の自由記入</span><input placeholder="自由記入" value={f.categoryNote} onChange={e => set('categoryNote', e.target.value)} className={freeInput} /></label>
        </Section>}

        <Section n={2} title="素材・印刷・付属品" hint="素材・印刷は各1つ選択">
          <div><p className={groupTitle}>素材</p><Chips label="素材" options={opt('material', [f.material || ''])} value={f.material} onChange={v => set('material', v)} />
            <label className="block text-[11px] text-[#84787D]"><span className="sr-only">素材の自由記入</span><input value={f.materialNote} onChange={e => set('materialNote', e.target.value)} placeholder="自由記入" className={freeInput} /></label></div>
          <div><p className={groupTitle}>印刷の色数</p><Chips label="印刷の色数" options={opt('print_colors', [f.print || ''])} value={f.print} onChange={v => set('print', v)} />
            <label className="block text-[11px] text-[#84787D]"><span className="sr-only">印刷の自由記入</span><input value={f.printNote} onChange={e => set('printNote', e.target.value)} placeholder="自由記入" className={freeInput} /></label></div>
          <div><p className={groupTitle}>付属品 <span className="font-normal text-[#84787D]">（複数選択可）</span></p>
            <div role="group" aria-label="付属品" className="flex flex-wrap gap-2">
              {opt('accessory', f.accessories).map(o => { const on = f.accessories.includes(o); return <button key={o} type="button" aria-pressed={on} onClick={() => set('accessories', on ? f.accessories.filter(a => a !== o) : [...f.accessories, o])} className={on ? chipOn : chipOff}>{o}</button> })}
            </div>
            <label className="block text-[11px] text-[#84787D]"><span className="sr-only">付属品の自由記入</span><input value={f.accessoriesNote} onChange={e => set('accessoriesNote', e.target.value)} placeholder="自由記入" className={freeInput} /></label></div>
        </Section>

        <Section n={3} title="大きさ" hint="測り方を1つ選択">
          <div role="group" aria-label="大きさの決め方" className="flex flex-wrap gap-2">
            {([['box', '縦×横×奥行'], ['round', '直径×高さ（瓶・缶など）'], ['capacity', '入る量で指定'], ['undecided', '未定']] as const).map(([k, t]) =>
              <button key={k} type="button" aria-pressed={f.sizeMode === k} onClick={() => set('sizeMode', k)} className={f.sizeMode === k ? chipOn : chipOff}>{t}</button>)}
          </div>
          {sizeFields.length > 0 && <div className="grid gap-3 sm:grid-cols-3">
            {sizeFields.map(([k, t]) => <label key={k} className="block text-[11px] text-[#84787D]">{t}（mm）<input id={`size-${k}`} inputMode="decimal" value={f[k]} onChange={e => set(k, e.target.value)} aria-invalid={!numeric(f[k].trim())} className={input + ' tabular-nums'} /></label>)}
          </div>}
          {f.sizeMode === 'capacity' && <div><Chips label="入る量" options={[...CAPACITIES, ...(f.capacity && !CAPACITIES.includes(f.capacity) ? [f.capacity] : [])]} value={f.capacity || null} onChange={v => set('capacity', v || '')} />
            <label className="block text-[11px] text-[#84787D]"><span className="sr-only">入る量の自由記入</span><input value={CAPACITIES.includes(f.capacity) ? '' : f.capacity} onChange={e => set('capacity', e.target.value)} placeholder="自由記入（例: 350ml）" className={freeInput} /></label></div>}
          <label className="block text-[11px] text-[#84787D]"><span className="sr-only">大きさの自由記入</span><textarea rows={2} value={freeSizeNote(f.sizeNote)} onChange={e => set('sizeNote', replaceFreeSizeNote(f.sizeNote, e.target.value))} placeholder="自由記入" className={freeInput + ' py-2'} /></label>
          {!rollSelected && (!f.specification||showRoll) && <button type="button" className={chipOff} aria-expanded={showRoll} onClick={() => {
            setRollOpen(!showRoll)
            if(!showRoll) chooseSpec(emptySpec('film'))
            else if(!source.templateLocked && !f.specification?.drawing && !f.specification?.extra.length) chooseSpec(null)
          }}>{showRoll ? 'ロールフィルム仕様を閉じる' : 'ロールフィルム仕様を設定'}</button>}
          {showRoll && <section aria-label="ロールフィルム仕様" className="rounded-card border border-[#E2E1DA] bg-[#FBFAF6] p-4 space-y-3">
            <div><h5 className="text-[15px] font-bold">ロールフィルム仕様</h5>
              <p className="mt-1 text-[12.5px] text-[#84787D]">候補を選ぶか数値を入力。未定は空欄のまま。巻き方向・テープ位置は図面と基準面を照合して確定します。</p>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {ROLL_FIELDS.filter(field=>field.key!=='requestedUnit').map(field => {
                const value = readRollField(f.sizeNote, field)
                const change = (v: string) => set('sizeNote', updateRollField(f.sizeNote, field, v))
                return <div key={field.key} id={'roll-field-' + field.key} tabIndex={-1} className="min-w-0 rounded-input border border-[#E2E1DA] bg-white p-3">
                  <p className={groupTitle}>{field.label}</p>
                  {field.options && <Chips label={field.label} options={[...field.options]} value={value || null} onChange={v => change(v || '')} />}
                  {field.kind !== 'choice' && <label className="block"><span className="sr-only">{field.label}</span><input aria-invalid={!validRollValue(field, value)} inputMode={field.kind === 'integer' ? 'numeric' : field.kind === 'decimal' ? 'decimal' : 'text'} maxLength={1000} value={value} onChange={e => change(e.target.value)} placeholder="未定" className={input + ' mt-2'} /></label>}
                  {!validRollValue(field, value) && <p className="stock-diff" role="alert">入力内容を確認してください。</p>}
                </div>
              })}
            </div>
            <p className="text-[12.5px] font-bold">見積単位は次の「数量・配送」で選びます。以前の補足欄に書いた希望単位は換算に使いません。</p>
            <details><summary className="min-h-11 cursor-pointer font-bold">保存する仕様を確認</summary><pre className="whitespace-pre-wrap break-words font-body text-[12.5px]">{f.sizeNote || '未入力'}</pre></details>
          </section>}
        </Section>

        </>}
        {(part === 1 || all) && <>
        <Section n={4} title="数量" hint={unit+'・必須・複数選択可'}>
          <div role="group" id="quantity-unit" aria-label="見積数量の単位" tabIndex={-1} className="spec-tabs">
            {QUANTITY_UNITS.map(u=><button type="button" key={u} disabled={!!source.unitLocked}
              className="ux-secondary" aria-pressed={f.unit===u} onClick={()=>{
                if(f.unit!==u && f.quantities.length&&f.unit) {
                  setQuantityError('別単位に換算できません。選択した数量をすべて外してから単位を選び直してください。')
                  return
                }
                set('unit',u);setQuantityError(null)
              }}>{u}</button>)}
          </div>
          {source.unitLocked&&<p className="spec-caption">登録済みの単位は固定です。別単位なら「仕様案を追加」で登録できます。</p>}
          <p className="prod-note">数量別に見積を比較します。承認時に商品ごとに1つ選びます。合算されず、この登録だけで発注されることもありません。</p>
          <div role="group" aria-label="数量比較セット" className="flex flex-wrap gap-2 mb-2">
            {QUANTITY_PRESETS.map(preset => {
              const added = preset.values.every(q => f.quantities.includes(q))
              return <button key={preset.label} type="button" disabled={added || pending}
                className={chipOff + ' disabled:opacity-50'} title={preset.values.map(fmt).join(' / ')}
                onClick={() => set('quantities', [...new Set([...f.quantities, ...preset.values])].sort((a,b) => a-b))}>
                {added ? '✓ ' : '＋ '}{preset.label} ({preset.values.map(fmt).join(' / ')})
              </button>
            })}
          </div>
          <div role="group" aria-label="よく使う数量" className="flex flex-wrap gap-2">
            {QUICK_QUANTITIES.map(q => { const on = f.quantities.includes(q); return <button key={q} type="button" aria-pressed={on} onClick={() => set('quantities', on ? f.quantities.filter(x => x !== q) : [...f.quantities, q].sort((a, b) => a - b))} className={(on ? chipOn : chipOff) + ' tabular-nums'}>{fmt(q)}</button> })}
            <button type="button" aria-expanded={wheel} onClick={() => setWheel(v => !v)} className={chipOff}>{wheel ? 'スロットを閉じる' : 'スロットで選ぶ'}</button>
          </div>
          {wheel && <QuantityWheel taken={f.quantities} onPick={addQuantity} />}
          <div className="flex flex-wrap items-end gap-2">
            <label className="block text-[11px] text-[#84787D]">数量を手で入力（{unit}）<input inputMode="numeric" id="manual-quantity" aria-invalid={!!quantityError} aria-describedby={quantityError ? 'quantity-error':undefined}
              value={manual} onChange={e => {setManual(e.target.value);setQuantityError(null)}} onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addManual() }
              }} placeholder="例: 12000" className={input + ' !w-[160px] tabular-nums'} /></label>
            <button type="button" onClick={addManual} disabled={!manual.trim()} className={chipOff}>この数量を追加</button>
          </div>
          {quantityError && <p role="alert" id="quantity-error" className="stock-diff">{quantityError}</p>}
          <div aria-live="polite">
            <p className={groupTitle}>見積を取る数量 <span className="font-normal text-[#84787D] tabular-nums">{f.quantities.length}件</span></p>
            <ul aria-label="選んだ数量" className="flex flex-wrap gap-2">
              {f.quantities.map(q => <li key={q} className="inline-flex items-center gap-1 rounded-full bg-[#D7EFFF] py-1 pl-3 pr-1 text-[13px] font-bold text-[#33566F] tabular-nums">{fmt(q)}{unit}
                <button type="button" aria-label={`数量 ${fmt(q)} を外す`} onClick={() => set('quantities', f.quantities.filter(x => x !== q))} className="min-h-[36px] min-w-[36px] rounded-full text-[13px]">×</button></li>)}
              {!f.quantities.length && <li className="text-[12.5px] text-[#84787D]">未選択</li>}
            </ul>
          </div>
        </Section>

        {!source.alternative&&<Section n={5} title="配送" hint="方法と手配を各1つ選択・未定可">
          <div><p className={groupTitle}>配送方法</p><div role="group" aria-label="配送方法" className="flex flex-wrap gap-2">
            {([['sea', '船便'], ['air', 'エアー（航空便）']] as const).map(([k, t]) => <button key={k} type="button" aria-pressed={f.shippingMode === k} onClick={() => set('shippingMode', f.shippingMode === k ? null : k)} className={f.shippingMode === k ? chipOn : chipOff}>{t}</button>)}
          </div></div>
          <div><p className={groupTitle}>配送の手配</p><div role="group" aria-label="配送の手配" className="flex flex-wrap gap-2">
            {([['factory', '工場に頼む'], ['partner', '提携の配送業者に頼む']] as const).map(([k, t]) => <button key={k} type="button" aria-pressed={f.arranger === k} onClick={() => set('arranger', f.arranger === k ? null : k)} className={f.arranger === k ? chipOn : chipOff}>{t}</button>)}
          </div></div>
        </Section>}

        </>}
        {(part === 2 || all) && source.alternative && <p className="prod-note">配送・サンプル・食品検査は商品共通です。元の商品から変更する場合は、商品編集を開いてください。</p>}
        {(part === 2 || all) && !source.alternative && <>
        <Section n={6} title="サンプル・食品検査" hint="各1つ選択">
          <p className="prod-note">初期値もそのまま保存されます。保存済みは記録された値を示し、顧客の確認状況は工程3で管理します。</p>
          <div><p className={groupTitle}>サンプル<span className="prod-status">{stateOf('sample')}</span></p><div role="group" aria-label="サンプル" className="flex flex-wrap gap-2">
            <button type="button" aria-pressed={f.sample} onClick={() => set('sample', true)} className={f.sample ? chipOn : chipOff}>サンプルを頼む</button>
            <button type="button" aria-pressed={!f.sample} onClick={() => set('sample', false)} className={!f.sample ? chipOn : chipOff}>頼まない</button>
          </div></div>
          <div><p className={groupTitle}>食品検査<span className="prod-status">{stateOf('food')}</span></p><div role="group" aria-label="食品検査" className="flex flex-wrap gap-2">
            <button type="button" aria-pressed={f.food} onClick={() => set('food', true)} className={f.food ? chipOn : chipOff}>必要</button>
            <button type="button" aria-pressed={!f.food} onClick={() => set('food', false)} className={!f.food ? chipOn : chipOff}>必要ない</button>
          </div></div>
        </Section>

        <Section n={7} title="備考">
          <label className="block text-[11px] text-[#84787D]"><span className="sr-only">備考</span><textarea value={f.memo} onChange={e => set('memo', e.target.value)} rows={3} placeholder="備考" className={input + ' py-2'} /></label>
        </Section>
        </>}
        {part === 3 && !all && <div className="prod-review" aria-label="登録内容の確認">
          {review.map((group, idx) => <section key={PARTS[idx]}>
            <div><h4>{PARTS[idx]}</h4><button type="button" className="ux-text-action" onClick={() => go(idx)}>{PARTS[idx]}を修正</button></div>
            <dl>{group.map(([label, text]) => <div key={label}><dt>{label}</dt><dd>{text || '未入力'}</dd></div>)}</dl>
            {idx === 1 && !!manual.trim() && <p role="alert">未追加の数量があります。手入力欄を確認してください。</p>}
            {idx === 2 && <p>初期値も表示どおり保存します。顧客への確認と工場への依頼は工程3で行います。</p>}
          </section>)}
        </div>}
      </div>

      {error && <p role="alert" className="stock-diff">{error}</p>}
      <div className="prod-footer">
        <button type="button" disabled={pending} onClick={() => { if (!dirty || window.confirm('入力した内容を捨てて閉じますか？')) onCancel() }} className={chipOff}>やめる</button>
        {!all && part > 0 && <button type="button" className="ux-secondary" onClick={() => go(part - 1)} disabled={pending}>前へ</button>}
        {!all && part < 3 ?
          <button type="button" className="ux-primary" onClick={() => { if (valid(part)) go(part + 1) }}>次へ　{PARTS[part + 1]}</button> :
          <button type="button" className="ux-primary" onClick={submit} disabled={pending}>{pending ? '保存中…' : productId ? 'この内容で保存する' : 'この内容で登録する'}</button>}
      </div>
    </div>
  )
}
