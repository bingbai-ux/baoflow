'use client'

import { TaskChecklist, WorkDetails } from './task-checklist'

import { addDays, diffDays, type DeliveryOutlook } from '@/lib/process/delivery'

// 再設計 工程7: サンプル製造（必要な案件だけ）と本製造。完成まであと何日か・到着目安を常に出す。

import { copyLink } from '@/lib/process/copy-link'
import { useState, useTransition } from 'react'
import { CaseStepLink } from './case-step-link'
import { useRouter } from 'next/navigation'
import { saveProduction, type DealProduction, type ProductionAction, type SampleRound } from '@/lib/actions/deal-production'
import { filePreview } from '@/lib/process/file-preview'
import { deleteDesignImage } from '@/lib/actions/designs'
import { uploadProcessFiles } from '@/lib/process/upload'
import { WorkDialog } from '@/components/ui/work-dialog'
import { useUi } from '@/components/ui/ui-store'

export interface ProductionFile { id: string; version?: number; category: string; name: string; url: string; sizeBytes: number | null; createdAt: string }

const ghost = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-4 text-[12px] font-bold text-[#351E28] hover:bg-[#FBFAF6] disabled:opacity-40'
const dark = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#351E28] px-4 text-[12px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40'
const main = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#E9F056] px-5 text-[12.5px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-40'
const link = 'min-h-[44px] inline-flex items-center px-2 text-[12px] underline disabled:opacity-40'
const pill = 'rounded-full px-2.5 py-1 text-[11px] font-bold whitespace-nowrap'
const field = 'min-h-[44px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-3 text-[14px] tabular-nums text-[#351E28] outline-none focus:border-[#351E28]'
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }) : ''
const ymd = (d: string | null) => d ? d.replace(/-/g, '/') : ''
const size = (n: number | null) => n == null ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`
export { addDays, diffDays } from '@/lib/process/delivery'

export function ProductionPanel({ dealId, production, outlook, files, sampleRequired, intakeStarted, desiredDate, today, readOnly, sampleOnly=false }: {
  sampleOnly?:boolean
  dealId: string; production: DealProduction; outlook: DeliveryOutlook; files: ProductionFile[]; sampleRequired: boolean; intakeStarted: boolean; desiredDate: string | null; today: string; readOnly?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [uploading, setUploading] = useState<string | null>(null)
  const [expectedOn, setExpectedOn] = useState('')
  const [startedOn, setStartedOn] = useState(production.startedOn || today)
  const [dueOn, setDueOn] = useState(production.dueOn || '')
  const [transit, setTransit] = useState(production.transitDays == null ? '' : String(production.transitDays))
  const [ask, setAsk] = useState<'approve' | 'revise' | 'finish' | null>(null)
  const [feedback, setFeedback] = useState('')
  const [editing, setEditing] = useState(false)
  const [comparing, setComparing] = useState(false)

  const { rounds } = production
  const current = rounds.length ? rounds[rounds.length - 1] : null
  const previous = rounds.at(-2)
  const open = current && !current.result ? current : null
  const approved = rounds.some(r => r.result === 'approved')
  const started = !!production.startedOn, finished = !!production.finishedAt
  const locked = readOnly || !intakeStarted || finished
  const canStartSample = !started && !open && !approved // サンプル不要の案件でも、希望があれば依頼できる
  const canStartProduction = !started && !open && (!sampleRequired || approved)
  const transitN = /^\d{1,3}$/.test(transit) && Number(transit) <= 365 ? Number(transit) : null
  const changedDates = !locked && (!started || editing) && (
    dueOn !== (production.dueOn ?? '') || transit !== String(production.transitDays ?? '') ||
    startedOn !== (production.startedOn || today))
  const dispatched = outlook.source !== 'production'
  const plannedArrival = production.dueOn && production.transitDays != null ? addDays(production.dueOn, production.transitDays) : null
  const left = production.dueOn ? diffDays(today, production.dueOn) : null
  const margin = outlook.kind === 'stale' ? null : outlook.difference
  const marginText = outlook.kind === 'stale' ? '日程を再確認'
    : margin == null ? '—' : margin < 0 ? `${-margin}日 遅れ`
    : margin === 0 ? '希望日と同日'
    : outlook.kind === 'actual' ? `${margin}日前に到着` : `${margin}日前に着く見込み`

  const run = (action: ProductionAction, payload: Record<string, unknown>, done: string, after?: () => void) => { setAsk(null); setError(null); startTransition(async () => {
    const r = await saveProduction(dealId, action, payload)
    if (r.error) { setError(r.error); return }
    after?.(); toast(done); router.refresh()
  }) }
  const upload = (category: string) => async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files || []); e.target.value = ''
    if (!picked.length) return
    setError(null); setUploading(category)
    try { toast(`${await uploadProcessFiles(dealId, category, picked)}件のファイルを登録しました`) } catch (err) { setError(err instanceof Error ? err.message : 'アップロードできませんでした') } finally { setUploading(null); router.refresh() }
  }
  const remove = (f: ProductionFile) => { setError(null); startTransition(async () => {
    const r = await deleteDesignImage(f.id,f.version)
    if (!r.success) { setError(r.error || '削除できませんでした'); return }
    toast('ファイルを削除しました'); router.refresh()
  }) }
  const fileList = (category: string, title: string, editable: boolean) => {
    const list = files.filter(f => f.category === category)
    return (
      <div className="mt-2 rounded-[12px] border border-[#E2E1DA] bg-[#FBFAF6] p-3">
        <ul aria-label={title} className="space-y-1">
          {list.map(f => (
            <li key={f.id} className="flex flex-wrap items-center gap-x-2 text-[12.5px]">
              <a href={f.url} target="_blank" rel="noreferrer" className="min-w-0 break-all font-bold underline">{f.name}</a>
              <span className="text-[11px] text-[#84787D] tabular-nums">{size(f.sizeBytes)}</span>
              <button type="button" className={link} onClick={() => copyLink(f.url, toast)}>リンクをコピー</button>
              {editable && !locked && <button type="button" disabled={pending} aria-label={`${f.name} を削除`} className={link + ' text-[#B03616]'} onClick={() => remove(f)}>削除</button>}
            </li>
          ))}
          {!list.length && <li className="text-[12.5px] text-[#84787D]">{title}はまだありません</li>}
        </ul>
        {editable && !locked && <label className={ghost + ' mt-2 cursor-pointer' + (uploading ? ' opacity-40' : '')}>{uploading === category ? 'アップロード中…' : `${title}を登録`}
          <input type="file" multiple disabled={!!uploading} aria-label={`${title}を選ぶ`} className="sr-only" onChange={upload(category)} /></label>}
      </div>
    )
  }
  const roundBadge = (r: SampleRound) => r.result === 'approved' ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>承認 {day(r.decidedAt)}</span>
    : r.result === 'revise' ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>修正 {day(r.decidedAt)}</span>
    : <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>{!r.completedAt ? `工場で製作中${r.expectedOn ? `（完成予定 ${ymd(r.expectedOn)}）` : ''}` : !r.sharedAt ? '顧客へ渡す前' : '顧客の返事待ち'}</span>

  return (
    <section aria-label="サンプルと本製造" className="space-y-3"
      data-case-unsaved={!!(changedDates || (canStartSample && expectedOn) || (ask === 'revise' && feedback.trim()) || uploading) || undefined}>
      {!intakeStarted && <p className="rounded-[16px] border border-[#E2E1DA] bg-[#FBFAF6] p-3 text-[12.5px]">入稿と前払いを済ませて「製作開始へ進む」を押すと始められます<CaseStepLink dealId={dealId} step={9} className="ml-2 underline">入稿を開く</CaseStepLink></p>}
      {!sampleOnly&&!locked && (!started || editing) && <TaskChecklist compact title={started ? '製造予定の変更' : '本製造の開始'} items={[
        ...(!started && (sampleRequired || open || approved) ? [{
          label: 'サンプルの確認', done: approved,
          detail: !open ? 'サンプルを依頼して、顧客の承認まで記録します。'
            : !open.completedAt ? '工場から届いたサンプルの写真を登録し、完成を記録します。'
            : !open.sharedAt ? 'サンプルを顧客に共有し、共有済みと記録します。' : '顧客の承認か修正指示を記録してください。',
          fix: { name: 'サンプルへ', target: 'production-sample' },
        }] : []),
        ...(canStartProduction || editing ? [{
          label: '開始日・完成予定日と輸送日数', done: !!startedOn && !!dueOn && dueOn >= startedOn && transitN != null,
          detail: '開始日以降の完成予定日と、完成から到着までの日数（0〜365日）を入力してください。',
          fix: { name: '予定を入力', target: !startedOn ? 'production-start' : !dueOn || dueOn < startedOn ? 'production-due' : 'production-transit' },
        }] : []),
      ]} ready={<>保存前の到着目安　{dueOn && transitN != null && ymd(addDays(dueOn, transitN))}（完成予定日 ＋ {transitN}日・検査日数を除く）</>} />}
      {finished && <p className="ux-callout">製造完了を記録しました。<CaseStepLink dealId={dealId} step={11} className="ux-text-action">発送を開く</CaseStepLink></p>}
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616] break-words">{error}</p>}

      {(!started || rounds.length > 0 || sampleRequired) && <WorkDetails
        fold={started || approved || (!sampleRequired && !rounds.length)}
        title={started || approved ? 'サンプルの記録' : 'サンプルを追加する場合'}>
        <div className="rounded-[16px] border border-[#E2E1DA] bg-white p-4">
          <h3 id="production-sample" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="tabular-nums text-[#84787D]">1</span>サンプル
            {approved ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>承認済み</span> : open ? null : sampleRequired ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>必要</span> : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>なし</span>}</h3>
          {previous && current && <div className="review-instruction">
            <div><strong>第{previous.round}回の修正指示</strong>
              <p>{previous.feedback || '修正内容の記録がありません'}</p>
              {files.filter(f => f.category === `sample_fix_r${previous.round}`).map(f =>
                <a key={f.id} href={f.url} target="_blank" rel="noreferrer">{f.name} ↗</a>)}
            </div>
            <button type="button" className={ghost} onClick={() => setComparing(true)}>前回と今回を比較</button>
            {comparing && <WorkDialog title="サンプルの比較" close={() => setComparing(false)}>
              <div className="sample-compare">
                <p>確認する修正点　{previous.feedback || '記録なし'}</p>
                {[previous,current].map(r => <ReviewPhoto key={r.id} round={r}
                  files={files.filter(f => f.category === `sample_r${r.round}`)}/>)}
              </div>
            </WorkDialog>}
          </div>}
          <ol aria-label="サンプルの回" className="mt-2 space-y-2">
            {rounds.slice(-1).map(r => (
              <li key={r.id} className="rounded-[12px] border border-[#E2E1DA] p-3">
                <p className="flex flex-wrap items-center gap-2 text-[13px] font-bold">第{r.round}回 {roundBadge(r)}</p>
                {r.feedback && <p className="mt-1 break-words text-[12.5px]"><span className="text-[#84787D]">修正の内容: </span>{r.feedback}</p>}
                {fileList(`sample_r${r.round}`, `第${r.round}回の写真・動画`, r === open && !r.completedAt)}
                {(r.result === 'revise' || files.some(f => f.category === `sample_fix_r${r.round}`)) && fileList(`sample_fix_r${r.round}`, `第${r.round}回の修正データ`, r.result === 'revise' && r === current && !started)}
                {r === open && !locked && (
                  <div className="mt-2 flex flex-wrap justify-end gap-2">
                    {!r.completedAt && <button type="button" disabled={pending || !!uploading || !files.some(f => f.category === `sample_r${r.round}`)} className={dark} onClick={() => run('sample_done', {}, '記録しました')}>工場から受け取った</button>}
                    {r.completedAt && !r.sharedAt && <button type="button" disabled={pending} className={dark} onClick={() => run('sample_shared', {}, '記録しました')}>顧客へ渡した</button>}
                    {r.sharedAt && <><button type="button" disabled={pending} className={ghost} onClick={() => { setFeedback(''); setAsk('revise') }}>修正の指示があった</button>
                      <button type="button" disabled={pending} className={dark} onClick={() => setAsk('approve')}>顧客が承認した</button></>}
                  </div>
                )}
              </li>
            ))}
          </ol>
          {previous && <details className="past-samples">
            <summary>過去のサンプルと修正履歴（{rounds.length-1}件）</summary>
            {rounds.slice(0,-1).reverse().map(r =>
              <div key={r.id}>
                <strong>第{r.round}回 </strong>{roundBadge(r)}
                {r.feedback && <p>{r.feedback}</p>}
                {fileList(`sample_r${r.round}`, `第${r.round}回の写真・動画`,false)}
                {files.some(f => f.category === `sample_fix_r${r.round}`) &&
                  fileList(`sample_fix_r${r.round}`, `第${r.round}回の修正データ`,false)}
              </div>)}
          </details>}
          {!locked && canStartSample && (
            <div className="mt-2 flex flex-wrap items-end justify-end gap-2">
              <label className="text-[11px] text-[#84787D]">サンプルの完成予定日<br /><input type="date" value={expectedOn} min={today} onChange={e => setExpectedOn(e.target.value)} className={field} /></label>
              <button type="button" disabled={pending || !expectedOn} className={sampleRequired || rounds.length ? dark : ghost} onClick={() => run('sample_start', { expected_on: expectedOn }, `第${rounds.length + 1}回サンプルを依頼しました`, () => setExpectedOn(''))}>第{rounds.length + 1}回サンプルを依頼</button>
            </div>
          )}
        </div>
      </WorkDetails>}

      {!sampleOnly&&<WorkDetails fold={!started && !canStartProduction} title="サンプルの承認後に本製造へ">
        <div className="rounded-[16px] border border-[#E2E1DA] bg-white p-4">
          {(!started || finished) && <h3 id="production-dates" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="tabular-nums text-[#84787D]">2</span>本製造
            {finished ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>製造完了 {day(production.finishedAt)}</span> : started ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>製造中</span> : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>{canStartProduction ? '未開始' : 'サンプルの承認後'}</span>}</h3>}
          {started && <div aria-label="製造の予定" role="group" className="case-production">
            <div>
              <span>完成予定</span><strong>{ymd(production.dueOn) || '未登録'}</strong>
              {!finished && left != null && <b data-late={left < 0}>{left < 0 ? `${-left}日 超過` : left === 0 ? '今日' : `あと ${left}日`}</b>}
              {!locked && !editing && <button type="button" disabled={pending} className={ghost} onClick={() => setEditing(true)}>予定を直す</button>}
            </div>
            <WorkDetails fold={!dispatched} title="製造日程の内訳">
              <p>開始日 {ymd(production.startedOn)} ・ 輸送 {production.transitDays ?? '未登録'}{production.transitDays != null && '日'}</p>
              <p>{outlook.title}　{outlook.date ? ymd(outlook.date) : outlook.source === 'receipt' ? '記録なし' : '未算出'}
                {outlook.excludesInspection && '（検査日数を除く）'}
                {outlook.date && outlook.kind !== 'actual' && !outlook.excludesInspection && (dispatched ? '（発送記録から）' : `（完成予定 + ${production.transitDays}日）`)}
              </p>
              <p>希望納期 {desiredDate ? ymd(desiredDate) : '未設定'} ・ {marginText}</p>
            </WorkDetails>
          </div>}
          {dispatched && plannedArrival && (
            <details className="mt-2 text-xs"><summary>製造時の計画を確認</summary>
              <p>製造計画での到着目安　{ymd(plannedArrival)}（完成予定日 ＋ 輸送 {production.transitDays}日・検査日数を除く）</p>
            </details>
          )}
          {!locked && (!started || editing) && (
            <div className="mt-3 flex flex-wrap items-end justify-end gap-2">
              {!started && <label className="text-[11px] text-[#84787D]">開始日<br /><input type="date" id="production-start" value={startedOn} onChange={e => setStartedOn(e.target.value)} className={field} /></label>}
              <label className="text-[11px] text-[#84787D]">完成予定日<br /><input type="date" id="production-due" value={dueOn} min={started ? production.startedOn! : startedOn} onChange={e => setDueOn(e.target.value)} className={field} /></label>
              <label className="text-[11px] text-[#84787D]">完成から到着までの日数<br /><input inputMode="numeric" id="production-transit" value={transit} onChange={e => setTransit(e.target.value)} className={field + ' w-[96px] text-right'} /></label>
              {transit && transitN == null && <p role="alert" className="stock-diff">輸送日数は0〜365の整数で入力してください。</p>}
              {dueOn && dueOn < startedOn && <p role="alert" className="stock-diff">完成予定日は開始日以降にしてください。</p>}
              {started
                ? <><button type="button" className={ghost} onClick={() => {
                  setDueOn(production.dueOn || '');setTransit(String(production.transitDays ?? ''));setEditing(false)
                }}>やめる</button><button type="button" disabled={pending || !dueOn || dueOn < startedOn || transitN == null} className={dark} onClick={() => run('production_update', { due_on: dueOn, transit_days: transitN }, '予定を変更しました', () => setEditing(false))}>予定を変更する</button></>
                : <button type="button" disabled={pending || !canStartProduction || !startedOn || !dueOn || transitN == null || dueOn < startedOn} className={dark} onClick={() => run('production_start', { started_on: startedOn, due_on: dueOn, transit_days: transitN }, '本製造を開始しました')}>本製造を開始</button>}
            </div>
          )}
          {!locked && started && !editing && <WorkDetails title="工場から完成の連絡が来たら">
            <button type="button" disabled={pending} className={main} onClick={() => setAsk('finish')}>製造完了 → 発送へ進む</button>
          </WorkDetails>}
        </div>
      </WorkDetails>}

      {ask && (
        <WorkDialog title={{ approve: '顧客が承認した', revise: '修正の指示があった', finish: '製造完了' }[ask]} closeLabel="確認画面を閉じる" close={() => setAsk(null)}>
          <div className="ux-prompt">
            <p className="text-[15px] font-bold">{{ approve: `第${open?.round}回サンプルを顧客が承認しましたか？`, revise: `第${open?.round}回サンプルの修正内容`, finish: '製造完了を記録して発送へ進みますか？' }[ask]}</p>
            {ask === 'finish' && <p className="mt-1 text-[12.5px] text-[#84787D]">進んだあとは、サンプルと製造の記録を変更できません。</p>}
            {ask === 'revise' && <label className="mt-2 block text-[11px] text-[#84787D]">顧客からの指示
              <textarea value={feedback} onChange={e => setFeedback(e.target.value)} rows={3} maxLength={2000} className="mt-1 w-full rounded-[12px] border border-transparent bg-[#EFEFEA] p-3 text-[14px] text-[#351E28] outline-none focus:border-[#351E28]" /></label>}
            <div className="ux-actions">
              <button type="button" className={ghost} onClick={() => setAsk(null)}>やめる</button>
              {ask === 'approve' && <button type="button" className={dark} onClick={() => run('sample_result', { result: 'approved' }, '承認を記録しました')}>記録する</button>}
              {ask === 'revise' && <button type="button" className={dark} disabled={!feedback.trim()} onClick={() => run('sample_result', { result: 'revise', feedback }, '修正の指示を記録しました')}>記録する</button>}
              {ask === 'finish' && <button type="button" className={dark} onClick={() => run('production_finish', {}, '発送へ進みました')}>進む</button>}
            </div>
          </div>
        </WorkDialog>
      )}
    </section>
  )
}

// 比較を開いた時だけ画像を読む。動画・製版用データは原本を開いて確認する。
function ReviewPhoto({round,files}:{round:SampleRound; files:ProductionFile[]}) {
  const images = files.filter(f => /\.(jpe?g|png|webp|gif)$/i.test(f.name))
  const [selected,setSelected] = useState(images[0]?.id)
  const [failed,setFailed] = useState<string | null>(null)
  const photo = images.find(f => f.id === selected)
  return <section aria-label={`第${round.round}回の比較資料`}>
    <h3>第{round.round}回　{round.result === 'approved' ? '承認' : round.result === 'revise' ? '修正' : '確認中'}</h3>
    {images.length > 1 && <select aria-label={`第${round.round}回の写真`} value={selected} onChange={e => setSelected(e.target.value)}>
      {images.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
    </select>}
    {photo && failed !== photo.id ?
      // eslint-disable-next-line @next/next/no-img-element
      <img key={photo.id} src={filePreview(photo.url)} alt={`第${round.round}回　${photo.name}`} onError={() => setFailed(photo.id)} referrerPolicy="no-referrer"/>
      : <p role="status">{!files.length ? '写真・動画は未登録です。' : photo ? '写真を読み込めません。原本を開いて確認してください。' : '以下の原本を開いて確認してください。'}</p>}
    {files.map(f => <a key={f.id} target="_blank" rel="noreferrer" href={f.url}>{f.name} ↗</a>)}
  </section>
}
