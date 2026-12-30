'use client'

import { TaskChecklist, WorkDetails } from './task-checklist'

import { deliveryOutlook, type DeliveryOutlook } from '@/lib/process/delivery'

// 再設計 工程8: 発送（完了報告 → 届け先とラベル → 発送依頼・梱包確認 → 発送完了）。

import { useEffect, useState, useTransition } from 'react'
import { WorkDialog } from '@/components/ui/work-dialog'
import { CaseStepLink } from './case-step-link'
import { useRouter } from 'next/navigation'
import { recordShipped, saveShipment, type DealShipment } from '@/lib/actions/deal-shipment'
import { ProcessFiles, type ProcessFile } from '@/components/process/process-files'
import { useUi } from '@/components/ui/ui-store'

const ghost = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-4 text-[12px] font-bold text-[#351E28] no-underline hover:bg-[#FBFAF6] disabled:opacity-40'
const dark = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#351E28] px-4 text-[12px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40'
const main = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#E9F056] px-5 text-[12.5px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-40'
const pill = 'rounded-full px-2.5 py-1 text-[11px] font-bold whitespace-nowrap'
const field = 'w-full min-h-[44px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-3 text-[14px] text-[#351E28] outline-none focus:border-[#351E28] disabled:opacity-60'
const label = 'block text-[11px] text-[#84787D]'
const card = 'rounded-[16px] border border-[#E2E1DA] bg-white p-4'
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }) : ''
const ymd = (d: string) => d.replace(/-/g, '/')
const done = (at: string | null) => at ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>確認済み {day(at)}</span> : null

export function ShippingPanel({ dealId, shipment, outlook, desiredDate, files, productionFinished, foodInspection, transitDays, defaultName, today, readOnly }: {
  dealId: string; shipment: DealShipment; outlook: DeliveryOutlook; desiredDate: string | null; files: ProcessFile[]; productionFinished: boolean; foodInspection: boolean; /** 工程7で入れた「完成から到着までの日数」 */ transitDays: number | null; defaultName: string; today: string; readOnly?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  // Form markup can arrive before the deferred client code. Prevent the
  // DOM from accepting a tracking number that React has not observed.
  const [ready,setReady]=useState(false)
  useEffect(()=>setReady(true),[])
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [to, setTo] = useState({ name: shipment.shipTo.name || defaultName, postal: shipment.shipTo.postalCode, address: shipment.shipTo.address, phone: shipment.shipTo.phone,
    cartons: shipment.cartonCount == null ? '' : String(shipment.cartonCount), inspection: shipment.inspectionDays == null ? '' : String(shipment.inspectionDays) })
  const [toDirty, setToDirty] = useState(false)
  const [savingTo, setSavingTo] = useState(false)
  const [ship, setShip] = useState({ carrier: '', number: '', url: '', on: today })
  const [ask, setAsk] = useState(false)

  const shipped = !!shipment.shippedOn
  const locked = readOnly || !productionFinished || shipped
  const savedTo = !!shipment.shipTo.address && shipment.cartonCount != null
  const has = (category: string) => files.some(f => f.category === category)
  const proposed = ask ? deliveryOutlook({
    shippedOn:ship.on, inspectionDays:shipment.inspectionDays, inspectionRequired:foodInspection, transitDays,
  },desiredDate,today) : null
  const arrival = outlook.date
  const editTo = (patch: Partial<typeof to>) => { setTo(v => ({ ...v, ...patch })); setToDirty(true) }
  const cartonsOk = /^\d{1,3}$/.test(to.cartons) && Number(to.cartons) >= 1
  const inspectionOk = !foodInspection || (/^\d{1,3}$/.test(to.inspection) && Number(to.inspection) <= 365)
  const toReady = !!to.name.trim() && !!to.address.trim() && cartonsOk && inspectionOk

  const run = (action: Parameters<typeof saveShipment>[1], payload: Record<string, unknown>, message: string, after?: () => void) => { setError(null); startTransition(async () => {
    if (action === 'destination') setSavingTo(true)
    const r = await saveShipment(dealId, action, payload, shipment).finally(() => setSavingTo(false))
    if (r.error) { setError(r.error); return }
    after?.(); toast(message) // saveShipment が revalidatePath で更新を返す。再取得を重ねない。
  }) }
  const finish = () => { setAsk(false); setError(null); startTransition(async () => {
    const r = await recordShipped(dealId, { carrier: ship.carrier, trackingNumber: ship.number, trackingUrl: ship.url, shippedOn: ship.on }, shipment)
    if (r.error) { setError(r.error); return }
    setNotice(r.notice); toast(r.notice ? '発送完了を記録しました' : '発送完了を記録し、顧客へ知らせました'); router.refresh()
  }) }

  if (!productionFinished && !files.length && !shipment.completionAt && !savedTo && !shipment.requestedAt && !shipped) {
    return <section aria-label="発送" className={card}>
      <p className="text-[13px]">製造完了を記録すると始められます。{foodInspection && '食品検査の日数も確認してください。'}</p>
      <CaseStepLink dealId={dealId} step={10} className="inline-flex min-h-11 items-center text-[13px] underline">製造を開く</CaseStepLink>
    </section>
  }
  const invalidUrl = !!ship.url.trim() && !/^https?:\/\/\S+$/i.test(ship.url.trim())
  return (
    <section aria-label="発送" aria-busy={!ready}
      data-case-unsaved={!locked && (toDirty || (!shipment.completionAt && !!note.trim()) || !!(ship.carrier || ship.number || ship.url || ship.on !== today)) || undefined}>
      {!ready&&<p data-case-loading role="status">発送の入力欄を準備しています…</p>}
      <fieldset disabled={!ready} className="min-w-0 space-y-3">
      {!productionFinished && <p className="rounded-[16px] border border-[#E2E1DA] bg-[#FBFAF6] p-3 text-[12.5px]">製造完了を記録すると始められます<CaseStepLink dealId={dealId} step={10} className="ml-2 underline">製造を開く</CaseStepLink></p>}
      {!locked && <TaskChecklist compact title={shipment.packedAt ? '発送完了の記録' : shipment.requestedAt ? '梱包の確認' : '工場への発送依頼'} items={[
        { label: '工場の完了報告', done: !!shipment.completionAt,
          detail: has('ship_done') ? '完成写真を確認して記録します。' : '完成した商品の写真を登録します。',
          fix: { name: '完了報告へ', target: 'ship-completion' } },
        { label: '届け先と箱数' + (foodInspection ? '・検査日数' : ''), done: savedTo && !toDirty,
          detail: toReady ? '入力した内容を保存し、ラベルを確認してください。'
            : ['名前と住所', '箱数（1〜999箱）', foodInspection && '食品検査の日数（0〜365日）'].filter(Boolean).join('、') + 'を入力してください。',
          fix: { name: '届け先へ', target: 'ship-destination' } },
        ...(shipment.requestedAt ? [{
          label: '梱包とラベルの写真確認', done: !!shipment.packedAt,
          detail: has('ship_pack') && has('ship_label') ? '両方の写真を確認し、記録します。'
            : [!has('ship_pack') && '梱包', !has('ship_label') && 'ラベル貼付'].filter(Boolean).join('・') + 'の写真を工場から受け取り、登録します。',
          fix: { name: '梱包の確認へ', target: 'ship-package' },
        }] : []),
        ...(shipment.packedAt ? [{
          label: '追跡番号と発送日', done: !!ship.number.trim() && !!ship.on && ship.on <= today && !invalidUrl,
          detail: invalidUrl ? '追跡URLは https:// または http:// で始めてください。' : '配送業者の追跡番号と、実際に発送した日を入力してください。',
          fix: { name: '追跡情報へ', target: 'ship-tracking' },
        }] : []),
      ]} ready={shipment.packedAt ? '発送内容を照合し、確認画面で記録します。' : shipment.requestedAt ? '写真を確認済みとして記録してください。' : 'ラベルを工場に渡し、発送の依頼を記録してください。'} />}
      {shipped && <p className="ux-callout">{outlook.source === 'receipt' ? outlook.basis : '発送を記録しました。顧客に届いたら到着日を記録します。'} <CaseStepLink dealId={dealId} step={12} className="ux-text-action">検収を開く</CaseStepLink></p>}
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616] break-words">{error}</p>}
      {notice && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616] break-words">{notice}</p>}

      <div className={card}>
        <h3 id="ship-completion" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="tabular-nums text-[#84787D]">1</span>工場の完了報告 {done(shipment.completionAt)}</h3>
        <WorkDetails fold={!!shipment.completionAt} title="完成品の写真・備考を見る">
        {shipment.completionNote && <p className="mt-1 break-words text-[12.5px] text-[#84787D]">{shipment.completionNote}</p>}
        <ProcessFiles dealId={dealId} category="ship_done" title="完成品の写真・動画" files={files} editable={!locked && !shipment.completionAt} onError={setError} />
        </WorkDetails>
        {!locked && !shipment.completionAt && (
          <div className="mt-2 flex flex-wrap items-end justify-end gap-2">
            <label className={label + ' min-w-[200px] flex-1'}>備考<input value={note} onChange={e => setNote(e.target.value)} maxLength={2000} className={field} /></label>
            <button type="button" disabled={pending || !has('ship_done')} className={dark} onClick={() => run('completion', { note }, '記録しました')}>完了報告を確認した</button>
          </div>
        )}
      </div>

      <WorkDetails title="先に届け先・箱数を入力する場合" fold={!shipment.completionAt && !savedTo}>
        <div className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="ship-destination" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="tabular-nums text-[#84787D]">2</span>届け先と段ボールラベル
              {savedTo ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>{shipment.cartonCount}箱</span> : <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>未入力</span>}
              {foodInspection && <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>食品検査あり</span>}</h3>
            {savedTo && !toDirty && !pending && <a href={`/deals/${dealId}/carton-labels`} target="_blank" rel="noreferrer" className={ghost}>ラベルPDFを開く</a>}
          </div>
          <WorkDetails fold={!!shipment.requestedAt && savedTo} title={`${shipment.shipTo.name}　届け先を確認`}>
          {!locked && shipment.requestedAt && <p className="mt-1 text-[13px]">変更したらラベルを再発行し、工場に差し替えを依頼してください。</p>}
          <div className="mt-3 grid gap-3 sm:grid-cols-4">
            <label className={label + ' sm:col-span-2'}>届け先の名前<input value={to.name} disabled={locked || savingTo} onChange={e => editTo({ name: e.target.value })} className={field} /></label>
            <label className={label}>郵便番号<input value={to.postal} disabled={locked || savingTo} onChange={e => editTo({ postal: e.target.value })} className={field} /></label>
            <label className={label}>電話<input type="tel" value={to.phone} disabled={locked || savingTo} onChange={e => editTo({ phone: e.target.value })} className={field} /></label>
            <label className={label + ' sm:col-span-2'}>住所<input value={to.address} disabled={locked || savingTo} onChange={e => editTo({ address: e.target.value })} className={field} /></label>
            <label className={label}>箱数<input inputMode="numeric" value={to.cartons} disabled={locked || savingTo} onChange={e => editTo({ cartons: e.target.value })} className={field + ' text-right tabular-nums'} /></label>
            {foodInspection && <label className={label}>食品検査の日数<input inputMode="numeric" value={to.inspection} disabled={locked || savingTo} onChange={e => editTo({ inspection: e.target.value })} className={field + ' text-right tabular-nums'} /></label>}
          </div>
          {to.cartons && !cartonsOk && <p className="stock-diff" role="alert">箱数は1〜999の整数で入力してください。</p>}
          {foodInspection && to.inspection && !inspectionOk && <p className="stock-diff" role="alert">食品検査の日数は0〜365の整数で入力してください。</p>}
          {!locked && <div className="mt-2 flex justify-end"><button type="button" disabled={pending || !toDirty || !toReady} className={dark}
            onClick={() => run('destination', { name: to.name, postal_code: to.postal, address: to.address, phone: to.phone, carton_count: to.cartons, inspection_days: to.inspection }, '届け先を保存しました', () => setToDirty(false))}>届け先を保存する</button></div>}
          </WorkDetails>
          {toDirty && savedTo && <p role="status" className="mt-2 text-[13px]">届け先を編集中です。保存後にラベルと発送内容を確認できます。</p>}
        </div>
      </WorkDetails>

      <div hidden={!shipment.requestedAt && (!shipment.completionAt || !savedTo)}>
        <div className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="ship-package" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="tabular-nums text-[#84787D]">3</span>発送依頼と梱包の確認
              {shipment.packedAt ? done(shipment.packedAt) : shipment.requestedAt ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>依頼済み {day(shipment.requestedAt)} ・ 梱包写真待ち</span> : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>未依頼</span>}</h3>
            {!locked && !shipment.requestedAt && <button type="button" disabled={pending || !shipment.completionAt || !savedTo || toDirty} className={dark} onClick={() => run('request', {}, '記録しました')}>工場へ発送を依頼した</button>}
          </div>
          {shipment.requestedAt && <WorkDetails fold={!!shipment.packedAt} title="梱包とラベルの写真を見る">
            <ProcessFiles dealId={dealId} category="ship_pack" title="梱包の写真" files={files} editable={!locked && !shipment.packedAt} onError={setError} />
            <ProcessFiles dealId={dealId} category="ship_label" title="ラベルを貼った写真" files={files} editable={!locked && !shipment.packedAt} onError={setError} />
            {!locked && !shipment.packedAt && <div className="mt-2 flex justify-end"><button type="button" disabled={pending || toDirty || !has('ship_pack') || !has('ship_label')} className={dark} onClick={() => run('packed', {}, '記録しました')}>梱包とラベルを確認した</button></div>}
          </WorkDetails>}
        </div>
      </div>

      {(shipped || shipment.packedAt) &&
        <div className={card}>
          <h3 id="ship-tracking" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="tabular-nums text-[#84787D]">4</span>発送完了
            {shipped ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>発送済み {ymd(shipment.shippedOn!)}</span> : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>未発送</span>}
            {shipped && shipment.notifyStatus && <span className={pill + (shipment.notifyStatus === 'accepted' ? ' bg-[#D7EFFF] text-[#33566F]' : ' bg-[#FFD8C2] text-[#B03616]')}>{shipment.notifyStatus === 'accepted' ? '顧客へ通知済み' : '顧客へ未通知'}</span>}</h3>
          {shipped ? (
            <dl aria-label="発送の内容" className="mt-3 grid gap-2 sm:grid-cols-2">
              <div className="rounded-[16px] bg-[#D7EFFF] p-3 text-[#33566F]"><dt className="text-[11px]">追跡番号{shipment.carrier ? `（${shipment.carrier}）` : ''}</dt>
                <dd className="break-all text-[21px] font-extrabold tabular-nums">{shipment.trackingNumber}</dd>
                {shipment.trackingUrl && <dd><a href={shipment.trackingUrl} target="_blank" rel="noreferrer" className="break-all text-[12.5px] underline">追跡ページを開く</a></dd>}</div>
              <div className="rounded-[16px] bg-[#D7EFFF] p-3 text-[#33566F]"><dt className="text-[11px]">{outlook.title}{arrival && outlook.kind !== 'actual' && transitDays != null ? `（発送 + ${transitDays + (shipment.inspectionDays || 0)}日${shipment.inspectionDays ? '・検査を含む' : ''}）` : ''}</dt>
                <dd className="text-[21px] font-extrabold tabular-nums">{arrival ? ymd(arrival) : outlook.source === 'receipt' ? '記録なし' : '未算出'}</dd></div>
            </dl>
          ) : !locked && (
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className={label + ' w-[140px]'}>配送業者<input value={ship.carrier} onChange={e => setShip({ ...ship, carrier: e.target.value })} maxLength={100} className={field} /></label>
              <label className={label + ' w-[180px]'}>追跡番号<input value={ship.number} onChange={e => setShip({ ...ship, number: e.target.value })} maxLength={100} className={field + ' tabular-nums'} /></label>
              <label className={label + ' min-w-[200px] flex-1'}>追跡URL<input type="url" value={ship.url} onChange={e => setShip({ ...ship, url: e.target.value })} maxLength={500} placeholder="https://" className={field} /></label>
              <label className={label}>発送日<input type="date" value={ship.on} max={today} onChange={e => setShip({ ...ship, on: e.target.value })} className={field + ' tabular-nums'} /></label>
              <button type="button" disabled={pending || toDirty || !ship.number.trim() || !ship.on || ship.on > today || invalidUrl} className={main} onClick={() => setAsk(true)}>発送完了を記録する</button>
              {invalidUrl && <p className="stock-diff" role="alert">追跡URLは https:// または http:// で始めてください。</p>}
              {ship.on > today && <p className="stock-diff" role="alert">発送日は今日までの日付を選んでください。</p>}
            </div>
          )}
        </div>
      }

      {ask && (
        <WorkDialog title="発送完了を記録する" close={() => setAsk(false)}>
          <div className="space-y-3 break-words p-4 text-[13px]">
            <p className="text-[15px] font-bold">ラベルと発送内容は合っていますか？</p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              <dt>届け先</dt><dd><b>{shipment.shipTo.name}</b><br/>{shipment.shipTo.postalCode} {shipment.shipTo.address}</dd>
              <dt>箱数</dt><dd>{shipment.cartonCount}箱</dd>
              <dt>発送日</dt><dd>{ymd(ship.on)}</dd>
              {proposed && <><dt>{proposed.title}</dt><dd>{proposed.date ? <><b>{ymd(proposed.date)}</b> {proposed.comparison}</> : '未算出'}
                <small className="block">{proposed.basis}</small></dd></>}
              <dt>配送業者</dt><dd>{ship.carrier.trim() || '未入力'}</dd>
              <dt>追跡番号</dt><dd className="break-all font-semibold">{ship.number.trim()}</dd>
              {ship.url.trim() && <><dt>追跡URL</dt><dd className="break-all">{ship.url.trim()}</dd></>}
            </dl>
            <p className="mt-1 text-[12.5px] text-[#84787D]">顧客へ追跡番号をメールで知らせ、検収へ進みます。記録したあとは変更できません。</p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className={ghost} onClick={() => setAsk(false)}>やめる</button>
              <button type="button" className={dark} onClick={finish}>記録する</button>
            </div>
          </div>
        </WorkDialog>
      )}
      </fieldset>
    </section>
  )
}
