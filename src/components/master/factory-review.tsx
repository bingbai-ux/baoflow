'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'next/navigation'
import { ArrowUpRight } from 'lucide-react'
import { WorkDialog } from '@/components/ui/work-dialog'
import { factoryHistory, recordFactoryReview } from '@/lib/actions/factory-review'
import { REVIEW_SCOPE, REVIEW_STATUS, inspectionRate, type Category, type ReviewDraft, type ReviewHistory } from '@/lib/process/factory-review'
import { QUANTITY_UNITS } from '@/lib/process/package-spec'
import { todayInJapan } from '@/lib/process/stages'

const input = 'block mt-1 w-full min-w-0 min-h-11 border border-[#E2E1DA] rounded-lg bg-white px-3 py-2 text-sm'
const secondary = 'min-h-11 rounded-lg border border-[#E2E1DA] px-3 text-sm disabled:opacity-50'
const primary = 'min-h-11 rounded-lg bg-[#351E28] text-white px-4 font-bold disabled:opacity-50'
const status = 'rounded-lg bg-[#F6F5F0] px-3 py-2'
const scopes = Object.keys(REVIEW_SCOPE) as Category[]
const blank = (day: string): ReviewDraft => ({
  kind: 'cup', decision: 'checking', reviewed_on: day, valid_through: '', equipment: '',
  checks: '', capacity: '', unit: '', evidence: '', action: '',
})

export function FactoryReview({ id, name }: { id: string; name: string }) {
  const params = useSearchParams()
  const [open, show] = useState(params.get('id') === id && params.get('review') === '1')
  return <>
    <button type="button" onClick={() => show(true)} className={secondary + ' w-full flex items-center justify-between gap-3'}>
      製品別の工場評価・検収実績 <ArrowUpRight size={16} aria-hidden />
    </button>
    {open && <ReviewPanel id={id} name={name} dismiss={() => show(false)} />}
  </>
}

function ReviewPanel({ id, name, dismiss }: { id: string; name: string; dismiss: () => void }) {
  const today = todayInJapan()
  const [period, setPeriod] = useState({ from: today.slice(0, 8) + '01', through: today })
  const [report, setReport] = useState<ReviewHistory>()
  const [draft, setDraft] = useState<ReviewDraft>()
  const [targetChosen, setTargetChosen] = useState(false)
  const [busy, setBusy] = useState(true)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const [retry, setRetry] = useState(0)
  const key = useRef('')
  const submitLock = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const alert = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    let closed = false
    setBusy(true)
    setProblem('')
    factoryHistory(id, period.from, period.through).then(r => {
      if (closed) return
      if (!r.entries) setProblem(r.error)
      else setReport(r.entries)
    }).catch(() => {
      if (!closed) setProblem('評価を読み込めませんでした。通信を確認してください。')
    }).finally(() => { if (!closed) setBusy(false) })
    return () => { closed = true }
  }, [id, period, retry])
  const editing = !!draft
  useEffect(() => { heading.current?.focus() }, [editing])
  useEffect(() => { if (problem) alert.current?.focus() }, [problem])
  function leave() {
    if (busy && draft) return
    if (draft && !window.confirm('入力中の評価を破棄しますか？')) return
    if (draft) { setDraft(undefined); setProblem('') }
    else dismiss()
  }
  async function more() {
    if (!report || busy) return
    const before = report.history.at(-1)?.revision
    if (!before || before <= 1) return
    setBusy(true)
    setProblem('')
    try {
      const r = await factoryHistory(id, report.from, report.through, before)
      if (!r.entries) setProblem(r.error)
      else if (r.entries.revision !== report.revision || !r.entries.history.length) setProblem('履歴が更新されました。再読込してください。')
      else setReport({ ...report, history: report.history.concat(r.entries.history) })
    } catch { setProblem('履歴を読み込めませんでした。再試行してください。') }
    finally { setBusy(false) }
  }
  function change(patch: Partial<ReviewDraft>) {
    setDraft(prev => prev && ({ ...prev, ...patch }))
    key.current = ''
  }
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!draft || !report || busy || submitLock.current) return
    if (!window.confirm(name + 'の' + REVIEW_SCOPE[draft.kind] + 'を「' + REVIEW_STATUS[draft.decision] + '」で記録しますか？ 新規の発注判断に反映されます。')) return
    submitLock.current = true
    setBusy(true)
    setProblem('')
    try {
      key.current ||= crypto.randomUUID()
      const reviewed = draft.decision === 'approved' ? draft : {
        ...draft, equipment: '', checks: '', valid_through: '', capacity: '', unit: '',
      }
      const r = await recordFactoryReview(id, report.revision, key.current, reviewed)
      if (!r.saved) { setProblem(r.error || '保存結果を確認してください。'); return }
      setDraft(undefined)
      setNotice('評価を記録しました（第' + r.saved + '版）')
      setReport(undefined)
      setRetry(n => n + 1)
    } catch { setProblem('保存結果が不明です。入力を変えずに再試行すると同じ記録を照合します。') }
    finally { submitLock.current = false; setBusy(false) }
  }
  return <WorkDialog title="工場評価・検収実績" side close={leave} busy={busy && !!draft}>
    <section className="p-4 space-y-4 text-sm break-words">
      <p className="text-xs text-[#68595F]">{name} · 社内専用</p>
      <h3 ref={heading} tabIndex={-1} className="font-bold text-base">{draft ? '評価を記録' : '新規発注の可否'}</h3>
      {notice && <p role="status" className={status}>{notice}</p>}
      {problem && <p tabIndex={-1} ref={alert} role="alert" className="text-[#943819]">{problem}
        {!draft && <button type="button" onClick={() => { setReport(undefined); setRetry(n => n + 1) }} className={secondary}>再読込</button>}
      </p>}
      {busy && <p role="status">{draft ? '保存中…' : '評価と実績を読み込んでいます…'}</p>}
      {report && !draft && <>
        {report.current.all?.decision === 'hold' && <p role="alert" className="font-bold text-[#943819]">工場全体で新規発注を停止中です。製品別の承認より優先します。</p>}
        {!report.revision ? <p className={status}>評価が未登録です。新しい製品仕様の発注前に、設備と検査範囲を確認してください。</p> :
          <ul className="divide-y">{scopes.map(kind => {
            const mark = report.current[kind]
            if (!mark) return null
            return <li key={kind} className="py-2">
              <div className="flex justify-between gap-2"><span>{REVIEW_SCOPE[kind]}</span><strong>{REVIEW_STATUS[mark.decision]}</strong></div>
              {mark.capacity && <span>日産 {mark.capacity.toLocaleString('ja-JP')}{mark.unit}　</span>}
              {mark.through && <span>{mark.through} まで</span>}
            </li>
          })}</ul>}
        <button type="button" className={primary + ' w-full'} disabled={busy || !!problem} onClick={() => {
          setNotice(''); setTargetChosen(false); setDraft(blank(today)); key.current = ''
        }}>評価を記録</button>
        <details>
          <summary className="min-h-11 cursor-pointer font-bold">根拠・是正の履歴（{report.revision}件）</summary>
          {report.history.length === 0 && <p>評価の記録はありません。</p>}
          {report.history.map(row => <article className="space-y-1 border-t py-3" key={row.revision}>
            <h4 className="font-bold">第{row.revision}版 · {REVIEW_SCOPE[row.kind]} · {REVIEW_STATUS[row.decision]}</h4>
            <p>{row.reviewed_on} 確認{row.valid_through && ' ／ ' + row.valid_through + ' まで'}</p>
            {row.equipment && <p>設備　{row.equipment}</p>}
            {row.checks && <p>対象と検査　{row.checks}</p>}
            {row.capacity && <p>日産　{row.capacity.toLocaleString('ja-JP')}{row.unit}</p>}
            <p>根拠　{row.evidence}</p><p>判断・是正　{row.action}</p>
            <p className="text-xs text-[#68595F]">{row.reviewer || '氏名未設定'} が {new Date(row.created_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })} に記録 · 適用 {row.orders}件</p>
          </article>)}
          {(report.history.at(-1)?.revision ?? 0) > 1 && <button className={secondary} disabled={busy} onClick={more}>前の履歴を表示</button>}
        </details>
        <section className="space-y-3 border-t pt-4">
          <h3 className="font-bold">出荷前検査と顧客検収</h3>
          <p className="text-xs">{report.from} 〜 {report.through}（日本時間）</p>
          <details>
            <summary className="cursor-pointer min-h-11">集計期間を変更</summary>
            <form className="space-y-2" onSubmit={e => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const from = String(data.get('from')), through = String(data.get('through'))
              const span = (Date.parse(through) - Date.parse(from)) / 86400000
              if (!Number.isFinite(span) || span < 0 || span > 365) {
                setProblem('開始日と終了日を確認してください。集計は最大366日です。')
                return
              }
              setReport(undefined); setPeriod({ from, through })
            }}>
              <label className="block">開始日<input type="date" name="from" required max={today} className={input} defaultValue={report.from} /></label>
              <label className="block">終了日<input type="date" name="through" required max={today} className={input} defaultValue={report.through} /></label>
              <button className={secondary} disabled={busy}>集計する</button>
            </form>
          </details>
          {report.qc.approved + report.qc.rejected === 0 ? <p>検査の判定はまだありません。</p> :
            <p>出荷前の判定　承認 {report.qc.approved}件 ／ 差戻し {report.qc.rejected}件</p>}
          {!report.units.length && <p>検収実績はまだありません。</p>}
          {report.units.map(u => <div className={status} key={u.unit}>
            <strong>検収時の不良申告率　{inspectionRate(u.inspected, u.defective)}</strong>
            <p>{u.shipments}便 · 検収 {u.inspected.toLocaleString('ja-JP')}{u.unit}のうち {u.defective.toLocaleString('ja-JP')}{u.unit}</p>
          </div>)}
          <p className="text-xs text-[#68595F]">検収日は顧客が記録した日付を使います。再検収は数量に含めません。不良の原因は別途確認してください。</p>
        </section>
      </>}
      {report && draft && <form onSubmit={submit} className="space-y-4">
        <fieldset className="space-y-3 min-w-0" disabled={busy}>
          <label className="block">評価対象
            <select required value={targetChosen ? draft.kind : ''} className={input} onChange={e => {
              const kind = e.target.value as Category
              if (targetChosen && (draft.equipment || draft.evidence || draft.action || draft.checks || draft.capacity)
                && !window.confirm('対象を変更すると入力中の内容を消去します。変更しますか？')) return
              setTargetChosen(true)
              change({ ...blank(today), kind, decision: kind === 'all' ? 'hold' : 'checking' })
            }}><option value="" disabled>製品または工場全体を選択</option>{scopes.map(k => <option key={k} value={k}>{REVIEW_SCOPE[k]}</option>)}</select>
          </label>
          {targetChosen && <>
          <label className="block">発注の判断
            <select value={draft.decision} onChange={e => change({ decision: e.target.value as ReviewDraft['decision'] })} className={input}>
              {draft.kind !== 'all' && <><option value="checking">要確認</option><option value="approved">製品の承認</option></>}
              <option value="hold">新規発注を停止</option>
              {draft.kind === 'all' && report.current.all?.decision === 'hold' && <option value="cleared">是正確認後に全体停止を解除</option>}
            </select>
          </label>
          <p className={status}>{draft.kind === 'all' ? 'すべての新規発注に影響します。全体停止の解除後も製品ごとの確認が必要です。' :
            draft.decision === 'approved' ? '発注先としての確認です。商品ごとの食品用途、製造仕様の承認と出荷前検査は別に行います。' :
            'この製品の新しい仕様での発注は、承認が記録されるまで止まります。'}</p>
          <label className="block">確認日<input type="date" className={input} max={today} required value={draft.reviewed_on} onChange={e => change({ reviewed_on: e.target.value })} /></label>
          {draft.decision === 'approved' && <>
            <label className="block">有効期限<input type="date" min={today} className={input} required value={draft.valid_through} onChange={e => change({ valid_through: e.target.value })} /></label>
            <label className="block">製造所・設備<input maxLength={500} required value={draft.equipment} className={input} onChange={e => change({ equipment: e.target.value })} /></label>
            <label className="block">対象の規格・用途・検査範囲<textarea maxLength={500} required value={draft.checks} className={input} onChange={e => change({ checks: e.target.value })} /></label>
            <div className="flex gap-2">
              <label className="min-w-0 flex-1">確認した日産能力<input type="number" min={1} max={999999999} required value={draft.capacity} className={input} onChange={e => change({ capacity: e.target.value })} /></label>
              <label>数量単位<select className={input} required value={draft.unit} onChange={e => change({ unit: e.target.value })}>
                <option value="">選択</option>{QUANTITY_UNITS.map(unit => <option key={unit}>{unit}</option>)}
              </select></label>
            </div>
          </>}
          <label className="block">根拠資料の名称・版・保管先<textarea maxLength={500} required value={draft.evidence} className={input} onChange={e => change({ evidence: e.target.value })} /></label>
          <label className="block">判断の理由・是正内容<textarea maxLength={500} required value={draft.action} className={input} onChange={e => change({ action: e.target.value })} /></label>
          </>}
        </fieldset>
        {targetChosen && <p>保存した履歴は残ります。修正は新しい版で記録します。</p>}
        <div className="flex justify-between gap-2">
          <button type="button" className={secondary} disabled={busy} onClick={leave}>戻る</button>
          {targetChosen && <button className={primary} disabled={busy}>評価を確認して保存</button>}
        </div>
      </form>}
    </section>
  </WorkDialog>
}
