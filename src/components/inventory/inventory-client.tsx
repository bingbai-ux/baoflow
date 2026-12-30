'use client'

// Sprint 10: 在庫管理(社内MVP)クライアントUI。
// 1行=1商品の密な表。入庫・出庫は行の中の小さなフォームで完結させる。

import { useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  type InventoryItemRow,
  type InventoryTxRow,
  listItemTransactions,
  uploadInventoryItemPhoto,
} from '@/lib/actions/inventory'
import { useUi } from '@/components/ui/ui-store'
import { formatDate } from '@/lib/utils/format'
import { useStockEntry } from './stock-entry'
import { todayInJapan } from '@/lib/process/stages'
import { quantityGroups,stockVersion } from '@/lib/warehouse/stock-ledger'
import type { ClientOpt as ClientOption, DealOpt as DealOption } from './inventory-tabs'
import {SearchField,matchesSearch} from '@/components/ui/search-field'

const TX_LABEL: Record<InventoryTxRow['tx_type'], string> = {
  inbound: '入庫',
  outbound: '出庫',
  adjust: '調整',
}

export function InventoryClient({
  actor,
  items,
  clients,
  deals,
}: {
  actor:string
  items: InventoryItemRow[]
  clients: ClientOption[]
  deals: DealOption[]
}) {
  const [search, setSearch] = useState('')
  const companies=new Map(clients.map(client=>[client.id,client.company_name]))
  const visibleItems=items.filter(item=>matchesSearch(search,[item.item_name,item.item_code,item.warehouse_name,
    item.client_id?companies.get(item.client_id):null,item.client?.short_name,item.deal?.deal_code]))
  const [showNew, setShowNew] = useState(false)
  const groups=quantityGroups(items)
  const lowCount = items.filter((i) => i.quantity_on_hand <= 0).length

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between py-3 gap-3">
        <div>
          <h2 className="font-display text-[15px] font-extrabold text-[#351E28]">在庫台帳</h2>
          <p className="text-[12.5px] text-[#84787D] font-body mt-1">
            倉庫の商品 <span className="fc-num">{items.length}件</span>
            {groups.map(g=><span className="fc-num" key={g.unit}> ・ {g.quantity.toLocaleString('ja-JP')}{g.unit}</span>)}
            {lowCount > 0 && (
              <span className="ml-1 text-[#B03616]">· 在庫切れ {lowCount}件</span>
            )}
            <span className="block mt-1">既存商品は行の「入庫」「出庫」から記録します。</span>
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowNew((v) => !v)}
          className="rounded-full bg-[#E9F056] text-[#666C14] text-[12.5px] font-extrabold px-5 py-2.5 hover:brightness-95 transition-[filter] whitespace-nowrap"
        >
          {showNew ? '入庫フォームを閉じる' : '新しい商品を登録して入庫'}
        </button>
      </div>

      {showNew && (
        <NewItemForm actor={actor} clients={clients} deals={deals} onDone={() => setShowNew(false)} />
      )}

      {items.length>0&&<SearchField label="商品・クライアントで検索" value={search} onChange={setSearch} count={visibleItems.length}/>}
      {items.length>0&&visibleItems.length===0&&<p className="text-[13px] p-4">一致する商品がありません。検索を解除してください。</p>}
      {items.length === 0 && !showNew ? (
        <div className="bg-white rounded-[16px] border border-[#E2E1DA] px-5 py-8 text-[12.5px] text-[#84787D] font-body">
          在庫はまだありません。発注した商品が物流倉庫に届いたら
          「新しい商品を登録して入庫」から登録してください。
        </div>
      ) : (
        <div className="bg-white rounded-[16px] border border-[#E2E1DA] overflow-x-auto">
          <div className="hidden lg:grid grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,1fr)_90px_70px_minmax(0,1fr)_150px] gap-2 px-4 py-2 bg-[#FBFAF6] border-b border-[#E2E1DA] text-[11px] font-bold text-[#84787D]">
            <span>商品</span>
            <span>クライアント</span>
            <span>案件</span>
            <span className="text-right">現在庫</span>
            <span className="text-right">CTN</span>
            <span>倉庫</span>
            <span className="text-right">操作</span>
          </div>
          {visibleItems.map((item) => (
            <ItemRow actor={actor} key={item.id} item={item} />
          ))}
        </div>
      )}
    </div>
  )
}

function ItemRow({ item,actor }: { item: InventoryItemRow;actor:string }) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<'inbound' | 'outbound' | null>(null)
  const [txs, setTxs] = useState<InventoryTxRow[] | null>(null)

  const [problem,setProblem]=useState(false)
  const [limit,setLimit]=useState(50)
  const ticket=useRef(0)
  async function refreshTxs(){
    const current=++ticket.current
    setTxs(null)
    setProblem(false)
    setLimit(50)
    try{
      const result=await listItemTransactions(item.id)
      if(current!==ticket.current)return
      if(result.error)setProblem(true)
      else setTxs(result.txs)
    }catch{if(current===ticket.current)setProblem(true)}
  }
  function toggleOpen(){
    setOpen(!open)
    if(!open)void refreshTxs()
  }
  const empty = item.quantity_on_hand <= 0

  return (
    <div className="min-w-0 border-b border-[#EFEFEA] last:border-b-0 [overflow-wrap:anywhere]">
      <div
        className={`grid grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,1fr)_90px_70px_minmax(0,1fr)_150px] gap-2 px-4 py-2.5 items-center cursor-pointer hover:bg-[#FBFAF6] ${
          empty ? 'bg-[#FFD8C2]' : ''
        }`}
        onClick={toggleOpen}
      >
        <div className="min-w-0 flex items-center gap-2 max-lg:col-span-full">
          {item.thumbnail_url ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={item.thumbnail_url} alt="" className="w-8 h-8 rounded-[8px] object-cover flex-shrink-0" />
          ) : (
            <span className="w-8 h-8 rounded-[8px] bg-[#EFEFEA] border border-[#E2E1DA] flex-shrink-0" />
          )}
          <div className="min-w-0">
            <button type="button" aria-expanded={open} aria-controls={open?'movements-'+item.id:undefined}
              aria-label={item.item_name+'の入出庫と写真'} onClick={event=>{event.stopPropagation();toggleOpen()}}
              className="block min-h-11 text-left font-bold text-[14px] text-[var(--ink)]">
              <span aria-hidden="true">{open?'▾ ':'▸ '}</span>{item.item_name}
            </button>
            <p className={`text-[10.5px] truncate ${empty ? 'text-[#B03616] opacity-80' : 'text-[#84787D]'}`}>
              {item.item_code || ''}{item.spec_note ? ` · ${item.spec_note}` : ''}
            </p>
          </div>
        </div>
        <span className={`text-[11.5px] truncate ${empty ? 'text-[#B03616]' : 'text-[#351E28]'}`}>
          {item.client?.short_name || item.client?.company_name || '—'}
        </span>
        <span className="text-[11px] truncate">
          {item.deal ? (
            <Link
              href={`/deals/${item.deal_id}`}
              onClick={(e) => e.stopPropagation()}
              className={`no-underline fc-num ${empty ? 'text-[#B03616]' : 'text-[#84787D] hover:text-[#351E28]'}`}
            >
              {item.deal.deal_code}
            </Link>
          ) : (
            <span className={empty ? 'text-[#B03616]' : 'text-[#84787D]'}>—</span>
          )}
        </span>
        <span className={`text-right fc-num text-[13px] font-extrabold ${empty ? 'text-[#B03616]' : 'text-[#351E28]'}`}>
          <span className="lg:hidden mr-1">現在庫</span>
          {item.quantity_on_hand.toLocaleString('ja-JP')}
          <span className="text-[10px] font-normal ml-0.5">{item.unit}</span>
        </span>
        <span className={`text-right fc-num text-[11.5px] ${empty ? 'text-[#B03616]' : 'text-[#84787D]'}`}>
          {item.cartons_verified && item.cartons_on_hand != null
            ? <>{item.cartons_on_hand.toLocaleString('ja-JP')}<span className="lg:hidden"> 箱</span></>
            : <>箱数未確認{item.cartons_on_hand != null && <small className="block">記録 {item.cartons_on_hand.toLocaleString('ja-JP')}箱</small>}</>}
        </span>
        <span className={`text-[11px] truncate ${empty ? 'text-[#B03616]' : 'text-[#84787D]'}`}>
          <span className="lg:hidden">倉庫　</span>{item.warehouse_name || '—'}
        </span>
        <span className="text-right whitespace-nowrap max-lg:col-span-full" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => { setOpen(true); setForm('inbound'); if (txs === null) refreshTxs() }}
            className="rounded-full bg-white border border-[#E2E1DA] text-[var(--ink)] text-[13px] font-bold min-h-11 px-3 mr-1"
          >
            入庫
          </button>
          <button
            type="button"
            onClick={() => { setOpen(true); setForm('outbound'); if (txs === null) refreshTxs() }}
            className="rounded-full bg-[var(--ink)] text-white text-[13px] font-bold min-h-11 px-3"
          >
            出庫
          </button>
        </span>
      </div>

      {open && (
        <div id={`movements-${item.id}`} className="min-w-0 bg-[var(--row)] border-t px-4 py-3">
          {form && (
            <TxForm key={form} actor={actor}
              item={item}
              type={form}
              onDone={() => { setForm(null); refreshTxs() }}
              onCancel={() => setForm(null)}
            />
          )}
          <PhotoUpload item={item} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[14px] font-bold">入出庫の記録{txs&&'　'+txs.length+'件'}</h3>
            <button type="button" disabled={txs===null&&!problem} className="min-h-11 text-[13px] font-semibold text-[var(--accent)]"
              onClick={()=>void refreshTxs()}>{problem?'もう一度読み込む':'記録を更新'}</button>
          </div>
          {problem?<p role="alert">入出庫の記録を確認できませんでした。再読み込みしてください。</p>:txs === null ? (
            <p role="status">読み込み中…</p>
          ) : txs.length === 0 ? (
            <p className="text-[11px] text-[#84787D]">まだ記録がありません。</p>
          ) : (
            <ul className="space-y-1">
              {txs.slice(0,limit).map((t) => (
                <li key={t.id} className="grid grid-cols-[minmax(0,1fr)_42px_auto] md:grid-cols-[90px_52px_100px_minmax(0,1fr)] gap-2 border-b py-2 text-[12px] items-baseline">
                  <span className="fc-num text-[#84787D]">{formatDate(t.occurred_on)}</span>
                  <span className={`font-bold ${
                    t.tx_type === 'inbound' ? 'text-[#666C14]' : t.tx_type === 'outbound' ? 'text-[#B03616]' : 'text-[#33566F]'
                  }`}>
                    {TX_LABEL[t.tx_type]}
                  </span>
                  <span className="fc-num text-right text-[#351E28]">
                    {t.quantity_delta > 0 ? '+' : ''}{t.quantity_delta.toLocaleString('ja-JP')} {t.quantity_unit || '単位未記録'}
                    <small className="block text-[var(--muted)]">
                      {t.cartons_delta == null ? '箱数未確認' : (t.cartons_delta > 0 ? '+' : '') + t.cartons_delta.toLocaleString('ja-JP') + '箱'}
                    </small>
                  </span>
                  <span className="text-[var(--muted)] max-md:col-span-full">
                    {[t.destination, t.note].filter(Boolean).join(' · ') || ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {txs&&txs.length>limit&&<button type="button" className="min-h-11 text-[var(--accent)]"
            onClick={()=>setLimit(n=>n+50)}>前の記録を表示（残り{txs.length-limit}件）</button>}
        </div>
      )}
    </div>
  )
}

// Sprint 13: 商品写真 (ポータルにも表示される)
function PhotoUpload({ item }: { item: InventoryItemRow }) {
  const router = useRouter()
  const { toast } = useUi()
  const inputRef = useRef<HTMLInputElement>(null)
  const [uploading, startUpload] = useTransition()

  const onFile = (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    const fd = new FormData()
    fd.append('file', file)
    fd.append('previous',item.thumbnail_url||'')
    startUpload(async () => {
      const r = await uploadInventoryItemPhoto(item.id, fd)
      if (r.success) {
        toast('商品写真を設定しました')
        router.refresh()
      } else {
        toast(r.error || 'アップロードに失敗しました', 'warn')
      }
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5 mb-3">
      {item.thumbnail_url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={item.thumbnail_url} alt="" className="w-14 h-14 rounded-[12px] object-cover border border-[#E2E1DA]" />
      ) : (
        <span className="w-14 h-14 rounded-[12px] bg-white border border-[#E2E1DA] flex items-center justify-center text-[10px] text-[#AEB8A0]">
          写真なし
        </span>
      )}
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={uploading}
        className="min-h-11 shrink-0 whitespace-nowrap rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[12px] font-bold px-3 focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-40"
      >
        {uploading ? 'アップロード中…' : item.thumbnail_url ? '写真を差し替え' : '写真を追加'}
      </button>
      <span className="text-[11px] text-[var(--muted)]">お客様の画面にも表示されます</span>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => onFile(e.target.files)}
      />
    </div>
  )
}

function TxForm({
  actor,
  item,
  type,
  onDone,
  onCancel,
}: {
  actor:string
  item: InventoryItemRow
  type: 'inbound' | 'outbound'
  onDone: () => void
  onCancel: () => void
}) {
  const {submit:save,locked,pending,feedback}=useStockEntry(actor,'movement/'+item.id,onDone)
  // Follow incoming refreshes until the first edit. After editing, preserve
  // the exact version the operator used so concurrent changes are rejected.
  const [editing,setEditing]=useState<ReturnType<typeof stockVersion>|null>(null)
  const seen=editing ?? stockVersion(item)
  const [qty, setQty] = useState('')
  const [date, setDate] = useState(todayInJapan())
  const [destination, setDestination] = useState('')
  const [note, setNote] = useState('')

  const isOut = type === 'outbound'

  const submit=()=>void save({kind:'movement',seen,input:{
    item_id:item.id,tx_type:type,quantity:Number(qty),occurred_on:date,destination:isOut?destination:null,note,
  }})

  const inputCls =
    'bg-white rounded-[12px] border border-[#E2E1DA] px-3 py-1.5 text-[12px] font-body text-[#351E28] outline-none focus:border-[#351E28]'

  return (
    <div className="bg-white rounded-[12px] border border-[#E2E1DA] p-3 mb-3">
      <p className="text-[12px] font-bold text-[#351E28] mb-2">
        {isOut ? 'この商品を出庫する' : 'この商品を追加入庫する'}
      </p>
      {feedback}
      <fieldset disabled={locked} onChangeCapture={()=>{if(!editing)setEditing(seen)}} className="flex min-w-0 flex-wrap items-end gap-2">
        <legend className="text-[13px] mb-2">保存前の在庫　{seen.quantity.toLocaleString('ja-JP')}{seen.unit}
          {qty&&Number.isSafeInteger(Number(qty))&&Number(qty)>0&&
            <> → 保存後　{(seen.quantity+(isOut?-1:1)*Number(qty)).toLocaleString('ja-JP')}{seen.unit}</>}
        </legend>
        <label className="flex flex-col gap-1 text-[10.5px] text-[#84787D]">
          数量({seen.unit})
          <input type="number" min={1} value={qty} onChange={(e) => setQty(e.target.value)} className={`${inputCls} w-[100px] fc-num`} placeholder="0" />
        </label>
        <label className="flex flex-col gap-1 text-[10.5px] text-[#84787D]">
          日付（日本時間）
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={`${inputCls} fc-num`} />
        </label>
        {isOut && (
          <label className="flex flex-col gap-1 text-[10.5px] text-[#84787D] flex-1 min-w-[160px]">
            出庫先(納品先・宛先)
            <input value={destination} onChange={(e) => setDestination(e.target.value)} className={inputCls} placeholder="例: カフェ・ルミエール 渋谷店" />
          </label>
        )}
        <label className="flex flex-col gap-1 text-[10.5px] text-[#84787D] flex-1 min-w-[140px]">
          メモ
          <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="任意" />
        </label>
        <button
          type="button"
          onClick={submit}
          disabled={locked || !qty || !date}
          className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[11.5px] font-bold px-4 py-2 hover:brightness-95 disabled:opacity-50"
        >
          {pending ? '記録中…' : isOut ? 'この内容で出庫する' : 'この内容で入庫する'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-full text-[#84787D] text-[11.5px] px-3 py-2 hover:bg-[#EFEFEA]"
        >
          やめる
        </button>
      </fieldset>
    </div>
  )
}

function NewItemForm({
  actor,
  clients,
  deals,
  onDone,
}: {
  clients: ClientOption[]
  deals: DealOption[]
  actor:string
  onDone: () => void
}) {
  const {submit:save,locked,pending,feedback}=useStockEntry(actor,'new',onDone)
  const initial=()=>({
    item_name: '',
    item_code: '',
    spec_note: '',
    unit: '個',
    client_id: '',
    deal_id: '',
    warehouse_name: '',
    first_quantity: '',
    first_cartons: '',
    first_arrived_at: todayInJapan(),
    note: '',
  })
  const [f, setF] = useState(initial)
  function changeRecipient(client_id:string,deal_id:string){
    const switching=(f.client_id&&client_id!==f.client_id)||(f.deal_id&&deal_id!==f.deal_id)
    const clear=switching&&(f.item_name||f.item_code||f.spec_note||f.first_quantity||f.first_cartons||
      f.warehouse_name||f.note||f.unit!=='個'||f.first_arrived_at!==todayInJapan())
    if(clear&&!window.confirm('登録先を変更すると、入力中の商品名・数量・メモなどを破棄します。変更しますか？'))return
    setF({...(clear?initial():f),client_id,deal_id})
  }
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF((prev) => ({ ...prev, [k]: e.target.value }))

  const submit=()=>void save({kind:'new',input:{
    item_name: f.item_name,
    item_code: f.item_code || null,
    spec_note: f.spec_note || null,
    unit: f.unit.trim(),
    client_id: f.client_id || null,
    deal_id: f.deal_id || null,
    warehouse_name: f.warehouse_name || null,
    first_quantity: Number(f.first_quantity),
    first_cartons: f.first_cartons ? Number(f.first_cartons) : null,
    first_arrived_at: f.first_arrived_at || null,
    note: f.note || null,
  }})

  const inputCls =
    'bg-[#EFEFEA] rounded-[12px] px-3 py-2 text-[12.5px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#E2E1DA] w-full'
  const labelCls = 'flex flex-col gap-1 text-[11px] font-bold text-[#84787D]'

  return (
    <div className="bg-white rounded-[16px] border border-[#E2E1DA] p-5 mb-3">
      <p className="text-[15px] font-bold text-[#351E28] mb-1">新しい商品を登録して入庫</p>
      <p className="text-[11.5px] text-[#84787D] font-body mb-4">
        顧客から預かった商品はクライアントを選択してください。未指定の在庫は社内だけに表示されます。
      </p>
      {feedback}
      <fieldset disabled={locked} className="min-w-0">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <label className={labelCls}>
          商品名(必須)
          <input value={f.item_name} onChange={set('item_name')} className={inputCls} placeholder="例: Peanuts Craft bag" />
        </label>
        <label className={labelCls}>
          クライアント
          <select value={f.client_id} onChange={e=>{
            const client_id=e.currentTarget.value
            changeRecipient(client_id,'')
          }} className={inputCls}>
            <option value="">未指定（社内のみ）</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>{c.short_name || c.company_name}</option>
            ))}
          </select>
        </label>
        <label className={labelCls}>
          関連案件
          <select value={f.deal_id} onChange={e=>{
            const deal_id=e.currentTarget.value
            const customer=deals.find(d=>d.id===deal_id)?.client_id
            changeRecipient(customer||f.client_id,deal_id)
          }} className={inputCls}>
            <option value="">(なし)</option>
            {deals.filter(d=>!f.client_id||!d.client_id||d.client_id===f.client_id).map((d) => (
              <option key={d.id} value={d.id}>{d.deal_code} {d.deal_name || ''}</option>
            ))}
          </select>
        </label>
        <label className={labelCls}>
          数量の単位
          <input value={f.unit} onChange={set('unit')} className={inputCls} placeholder="個・枚・巻 など"/>
        </label>
        <label className={labelCls}>
          入庫数量(必須)
          <input type="number" min={1} value={f.first_quantity} onChange={set('first_quantity')} className={`${inputCls} fc-num`} placeholder="0" />
        </label>
        <label className={labelCls}>
          カートン数
          <input type="number" min={0} value={f.first_cartons} onChange={set('first_cartons')} className={`${inputCls} fc-num`} placeholder="任意" />
        </label>
        <label className={labelCls}>
          入庫日（日本時間）
          <input type="date" value={f.first_arrived_at} onChange={set('first_arrived_at')} className={`${inputCls} fc-num`} />
        </label>
        <label className={labelCls}>
          商品コード
          <input value={f.item_code} onChange={set('item_code')} className={inputCls} placeholder="任意" />
        </label>
        <label className={labelCls}>
          倉庫名
          <input value={f.warehouse_name} onChange={set('warehouse_name')} className={inputCls} placeholder="例: 新ロジセンター" />
        </label>
        <label className={labelCls}>
          仕様メモ
          <input value={f.spec_note} onChange={set('spec_note')} className={inputCls} placeholder="サイズ・色など(任意)" />
        </label>
      </div>
      <div className="flex items-center gap-2 mt-4">
        <button
          type="button"
          onClick={submit}
          disabled={locked || !f.item_name.trim() || !f.unit.trim() || !f.first_quantity || !f.first_arrived_at}
          className="rounded-full bg-[#E9F056] text-[#666C14] text-[12.5px] font-extrabold px-5 py-2.5 hover:brightness-95 disabled:opacity-50"
        >
          {pending ? '登録中…' : 'この内容で入庫する'}
        </button>
        <button
          type="button"
          onClick={onDone}
          className="rounded-full text-[#84787D] text-[12px] px-3 py-2 hover:bg-[#EFEFEA]"
        >
          やめる
        </button>
      </div>
      </fieldset>
    </div>
  )
}
