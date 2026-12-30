'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { contactReview, dateReview, staffFocus, workCount, shippingFocus, shippingPath, signalEvidence, type ShippingSignal } from '@/lib/handoffs/signals'
import { getHandoffDetails, saveHandoff } from '@/lib/actions/handoffs'
import { spareLabel } from '@/lib/handoffs/priority'
import { receiptVariance } from '@/lib/handoffs/forecast'
import { arrivalMessage, forecastDeadline, assignmentReason, canAnswer, compareDay, elapsed, foldedSummary, japanTime, noticeLabel, showRange } from '@/lib/handoffs/domain'
import { bases, type HandoffDetails, type HandoffInput, type HandoffSummary, type Task } from '@/lib/handoffs/types'
import { PARTY } from '@/lib/process/work'
import { dateText, diffDays } from '@/lib/process/delivery'
import { Editor, button, operations, type Edit } from './editor'
import type { Correspondence } from '@/lib/handoffs/correspondence'
import { ContactReview } from './contact-review'

type PanelProps = { dealId: string; defaultOpen?: boolean; readOnly?: boolean; initial?: HandoffSummary; asOf?:number }
type Open = (edit: Edit) => void
const muted = 'text-[12.5px] text-[var(--muted)]'
const links = 'flex items-center gap-2 flex-wrap'
const summary = 'cursor-pointer font-bold min-h-11 content-center'
const historyNames = { forecast: '見込みを更新', propose: '納品日を提案', accept: '納品日に合意', decline: '再調整の依頼', request: '登録内容を変更' }
const noticeNames = { ...historyNames, risk: '納期の懸念', task: '作業の引き継ぎ' }
const day = (value: string | null) => value ? dateText(value) : '未記録'

function Dates({ d, now, open, more, busy }: {
  d: HandoffDetails; now: number; open: Open; more: () => void; busy: boolean
}) {
  const s = d.summary
  const staff = d.audience === 'staff'
  const arrival = arrivalMessage(s, now)
  const latest = d.dates[0]
  const answer = canAnswer(d, now)
  const comparison = compareDay(s.actualOn || s.etaOn, s.agreedOn || s.desiredOn, s.agreedOn ? '合意日' : '希望日')
  const forecast = d.publication ?? d.dates.find(e => e.kind === 'forecast' && e.day === s.etaOn)
  const before = d.publication?.beforeOn
  const shifted = before && (before !== s.etaOn || d.publication?.beforeFrom !== s.etaFrom)
  const variance = staff && s.actualOn ? receiptVariance(s) : null
  return <>
    <section aria-label="納期の確認" className="space-y-2 text-[14px]">
      <div className={links}>
        <span>{arrival.title}</span><strong className="text-[15px] num">{arrival.value}</strong>
        {comparison && <span className={s.risk ? 'bg-[var(--alert)] px-2 py-1 rounded-full text-[12.5px]' : muted}>{comparison}</span>}
      </div>
      {s.planCount > 0 && <p>{s.partial && '一部受領済み ・ '}全数受領した便　{s.receivedCount} / {s.planCount}便
        {s.partial && s.planCount === s.receivedCount && ' ・ 未手配の残数を確認してください'}</p>}
      {(staff || !s.proposedOn) && <p>合意日　<strong>{s.agreedOn ? day(s.agreedOn) : '未合意'}</strong>　希望日　{day(s.desiredOn)}</p>}
      {!!s.proposedOn && latest && <div className="rounded-input bg-[var(--tint)] p-3 space-y-2">
        {!staff && <p>{s.agreedOn ? '現在の合意日　'+day(s.agreedOn) : '希望日　'+day(s.desiredOn)+' ・ 未合意'}</p>}
        <p><strong>{staff ? '納品日の提案' : '変更案'}　{day(s.proposedOn)}</strong>{staff && ' ・ お客様の回答待ち'}</p>
        <p>{latest.reason}</p><p className={muted}>回答期限　{japanTime(latest.nextAt)}（日本時間）</p>
        {answer && <div className={links}>
          <button type="button" className="work-primary min-h-11" disabled={busy} onClick={() => open({kind:'accept'})}>{operations.accept}</button>
          <button type="button" className={button} disabled={busy} onClick={() => open({kind:'decline'})}>{operations.decline}</button>
        </div>}
      </div>}
      {latest?.kind === 'propose' && !s.proposedOn && !s.actualOn && !d.readonly &&
        <p>提案の回答期限を過ぎました。{staff ? '日程を確認し、もう一度提案してください。' : '担当者に次の日程をご確認ください。'}</p>}
      {latest?.kind === 'decline' && !s.actualOn && <p>再調整の依頼 ・ {latest.reason}</p>}
      {!s.actualOn && (forecast || s.nextUpdateAt) && <div className={muted}>
        {shifted && <span className="block font-semibold text-[var(--ink)]">
          前回の見込み　{showRange(d.publication?.beforeFrom||null,before)} ・ {compareDay(s.etaOn,before,'前回の最終日')}
        </span>}
        {forecast && <>{bases[forecast.basis]}{(!s.proposedOn || forecast.reason !== latest?.reason) && ' ・ '+forecast.reason}<br />
          見込みの更新　{japanTime(forecast.at)}<br /></>}
        次の更新予定　{japanTime(s.nextUpdateAt)}（日本時間）
      </div>}
      {staff && !s.actualOn && !d.readonly && <div className={links}>
        <button className={button} disabled={busy} type="button" onClick={() => open({kind:'forecast'})}>{operations.forecast}</button>
        <button className={button} disabled={busy} type="button" onClick={() => open({kind:'propose'})}>{operations.propose}</button>
      </div>}
    </section>
    <details className="ux-history">
      <summary className={summary}>当初の日程と変更履歴</summary>
      <div className="space-y-1 mt-2">
        <p>当初の約束　{day(s.originalOn)}　{compareDay(s.actualOn || s.etaOn, s.originalOn, '当初の約束')}</p>
        <p>初回の見込み（最終日）　{day(s.firstForecastOn)}　{compareDay(s.etaOn, s.firstForecastOn, '初回')}</p>
        {staff && s.actualOn && <p>全数受領と最新の見込み　{showRange(s.etaFrom,s.etaOn)} ・
          {variance === null ? '比較できる記録なし' : variance === 0 ? '見込みどおり' :
            `見込みより${Math.abs(variance)}日${variance > 0 ? '遅い' : '早い'}`}</p>}
      </div>
      {d.dates.length ? <ol aria-label="納期の変更履歴">{d.dates.map(e => <li key={e.id}>
        <b>{historyNames[e.kind]}　{showRange(e.from,e.day)}</b><span>{japanTime(e.at)}（日本時間）</span>
        <span>{bases[e.basis]} ・ {e.reason}</span>
        {e.nextAt && <span>{e.kind === 'propose' ? '回答期限' : '更新予定'}　{japanTime(e.nextAt)}</span>}
        {staff && e.evidence && <span>社内用の根拠 ・ {e.evidence}</span>}
      </li>)}</ol> : <p className={muted}>この案件ではまだ納期の提案や共有の記録がありません。</p>}
      {d.moreDates && <button type="button" disabled={busy} className={button} onClick={more}>以前の履歴を表示</button>}
    </details>
  </>
}

function PriorityNote({d, now, open, busy}: {d:HandoffDetails;now:number;open:Open;busy:boolean}) {
  const s=d.summary, c=s.criteria
  if (!('criteriaClient' in s) || (d.readonly && !c)) return null
  const due=s.agreedOn || s.desiredOn
  const usable=s.etaOn && !s.actualOn && s.dateIssue!=='stale' && !arrivalMessage(s,now).stale
  const spare=due && usable && s.etaOn && c?.reserveDays!=null ? diffDays(s.etaOn,due)-c.reserveDays : null
  return <details className="py-1 [overflow-wrap:anywhere]">
    <summary className={summary}>対応の優先条件（社内用）{spare!=null && ' ・ '+spareLabel(spare)}</summary>
    <div className="grid justify-items-start gap-2 py-2 text-[13px]">
      {c ? <>
        <p>{spare!=null && s.etaOn && due
          ? (s.agreedOn ? '合意 ' : '希望 ')+dateText(due)+' － 最終到着見込み '+dateText(s.etaOn)+' － 予備 '+c.reserveDays+'日'
          : '予備日数 '+(c.reserveDays == null ? '未確認' : c.reserveDays+'日')+(s.actualOn?' ・ 受領済み':' ・ 余裕は未計算')}</p>
        <p>追加費用の見込み {c.exposureYen==null?'未確認':c.exposureYen.toLocaleString('ja-JP')+'円'}
          {' ・ 契約上の優先対応 '}{c.contracted==null?'未確認':c.contracted?'あり':'なし'}</p>
        <p className={muted}>{japanTime(c.at)}（日本時間）　{c.evidence}</p>
      </> : <p className={muted}>予備日数、遅れた場合の追加費用、契約条件を確認できた時に記録します。</p>}
      {!!s.dependentCount && <p>次の作業が終わるのを待っている作業　{s.dependentCount}件</p>}
      {!d.readonly && <button className={button} type="button" disabled={busy} onClick={()=>open({kind:'priority'})}>{operations.priority}</button>}
    </div>
  </details>
}

function Times({ t, now }: { t: Task; now: number }) {
  const { held, first } = elapsed(t, now)
  return <p className={muted}>開始　{japanTime(t.openedAt)} ・ 経過 {held === null ? '未確認' : held + '分'}
    {first !== null && ` ・ 一次応答まで ${first}分`}</p>
}

function SourceWork({ dealId, s }: { dealId: string; s: HandoffSummary }) {
  const dates = dateReview(s)
  const signals = s.signals || []
  if (!dates && !signals.length) return null
  const row = (item: ShippingSignal) => {
    const focus = shippingFocus(item)
    return <div key={[item.orderId,item.planId,item.code,item.segment].join('/')} className="py-2">
      <p className={muted}>{signalEvidence(item)}</p>
      {item.lastReportAt && <p className={muted}>最終の配送実績　{japanTime(item.lastReportAt)}（日本時間）</p>}
      <Link prefetch={false} href={shippingPath(dealId,item)} className="inline-flex items-center min-h-11 font-bold text-[var(--accent)]">
        {item.overdue && <span className="mr-2 text-[var(--red)]">期限超過</span>}
        {item.owner || PARTY[item.party]} ・ {focus.action} →
      </Link>
    </div>
  }
  return <section className="border-t pt-3" aria-label="記録から見つかった確認事項">
    {dates && <p><strong>運営 ・ {dates.action}</strong>　{dates.reason}</p>}
    {signals.length>0 && row(signals[0])}
    {signals.length>1 && <details>
      <summary className={summary}>ほかの出荷・検収の確認　{signals.length-1}件</summary>
      {signals.slice(1).map(row)}
    </details>}
  </section>
}

function Reminder({task}: {task:Task}) {
  const review=contactReview(task)
  if (task.noticeStatus === 'draft' && !review) {
    return <p className={muted}>通知は未送信です。連絡済みか確認してください。</p>
  }
  return review ? <p className="text-[var(--amber)]">{review.reason} ・ 運営の対応　{review.action}。自動送信は行いません。</p> : null
}

function Assignments({ d, now, open, busy }: { d: HandoffDetails; now: number; open: Open; busy: boolean }) {
  const scope = (t: Task) => d.scopes.find(s => s.subject === t.subject && t.subjectId === s.id)?.name || '対象を再確認'
  return <section aria-label="並行して進める作業" className="border-t pt-3 space-y-2">
    <div className={links}><h3 className="font-bold text-[14px]">引き継ぎ　{d.tasks.length}件</h3>
      {!d.readonly && <button className={button} disabled={busy} type="button" onClick={() => open({kind:'add'})}>{operations.add}</button>}
    </div>
    {!d.tasks.length && <p className={muted}>追加の作業はありません。各工程で必要な手続きを進めてください。</p>}
    <ol>{d.tasks.map(t => <li key={t.id} className="py-2 border-b">
      <p className="text-[14px]"><strong>{t.owner || PARTY[t.party]}　{t.action}</strong></p>
      <p className={muted}>{scope(t)} ・ {assignmentReason(t)} ・ 回答期限　{japanTime(t.dueAt)}（日本時間）</p>
      <Reminder task={t}/>
      {t.blocked ? <p>先に必要な作業　{d.tasks.find(p => p.threadId === t.dependsOn)?.action}</p> :
        !d.readonly && <div className={links}>
          <button type="button" className="min-h-11 text-[var(--accent)] font-bold" disabled={busy} onClick={() => open({kind:'transfer',task:t})}>
            確認して次の担当に渡す
          </button>
          <details><summary className={summary}>応答・差し戻し・完了</summary>
            <Times t={t} now={now} />
            {t.response && <p>応答の根拠 ・ {t.response}</p>}
            <div className={links}>{(['respond','return','complete'] as const).map(kind =>
              kind === 'respond' && t.respondedAt ? null :
                <button key={kind} disabled={busy} className={button} type="button" onClick={() => open({kind,task:t})}>{operations[kind]}</button>
            )}</div>
          </details>
        </div>}
    </li>)}</ol>
    <details><summary className={summary}>直近の引き継ぎと通知候補</summary>
      <p className={muted}>各20件まで表示。通知候補はこの画面から送信されません。</p>
      {!!d.unresolvedParties?.length && <p role="alert">送信結果が不明です。再送せず、{d.unresolvedParties.map(p=>PARTY[p]).join('・')}への送信記録を照合してください。</p>}
      {!d.recent.length && !d.notices.length && <p>まだ記録がありません。</p>}
      <ol>{d.recent.map(t => <li className="py-2 border-b" key={t.id}>
        <b>{t.owner || PARTY[t.party]} ・ {t.action}</b>
        <p>{scope(t)} ・ {t.outcome === 'transfer' ? '引き継ぎ' : t.outcome === 'return' ? '差し戻し' : '作業完了'}　{japanTime(t.closedAt)}</p>
        <Times t={t} now={now} />
        {t.response && t.response !== t.evidence && <p>一次応答 ・ {t.response}</p>}
        <p>根拠 ・ {t.evidence}</p>
      </li>)}</ol>
      <ol aria-label="通知候補">{d.notices.map(n => <li className="py-2 border-b" key={n.id}>
        {noticeNames[n.kind]} → {PARTY[n.party]}　{noticeLabel(n)}
        <p className={muted}>{japanTime(n.at)}</p>
      </li>)}</ol>
    </details>
  </section>
}

function Panel({ dealId, audience, defaultOpen, readOnly, initial, asOf=0, correspondence }: PanelProps & {
  audience: HandoffDetails['audience']; correspondence?: Correspondence
}) {
  const [data, setData] = useState<HandoffDetails | null>(null)
  const [edit, setEdit] = useState<Edit | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(0)
  const container = useRef<HTMLDetailsElement>(null)
  const locked = useRef(false)
  const retry = useRef<{ id: string; content: string } | null>(null)
  const staff = audience === 'staff'
  const anchor = `${staff ? 'handoff' : 'delivery'}-${dealId}`
  const current = data?.summary || (error ? null : initial)
  const observedAt=Math.max(now,asOf)
  const deadline=staff?null:forecastDeadline(current)
  useEffect(()=>{
    // Expiring an ETA changes the wording only. Do not request a new date or
    // send a reminder from the browser, especially for a page of many cases.
    if(!deadline||deadline<=observedAt)return
    const timer=setTimeout(()=>setNow(Date.now()),Math.min(2_147_000_000,Math.max(1,deadline-Date.now())))
    return ()=>clearTimeout(timer)
  },[deadline,observedAt])
  const preview = foldedSummary(current,staff,observedAt)
  const focus = staff && current ? staffFocus(current) : null
  const taskFirst = staff && (!focus || focus.origin === 'notice') && data?.tasks.some(t => t.id === data.summary.next?.id)
  const assignments = staff && data && <Assignments d={data} now={now} open={setEdit} busy={busy} />
  const refresh = !edit && <button type="button" disabled={busy} className="min-h-11 text-[var(--accent)] font-bold" onClick={() => void request()}>
    {busy ? '読み込み中…' : error ? '再試行' : '最新の情報に更新'}
  </button>

  useEffect(() => {
    const reveal = () => {
      if (container.current && (defaultOpen || window.location.hash === '#' + anchor)) {
        container.current.open = true
        if (!defaultOpen) {
          for (let parent = container.current.parentElement; parent; parent = parent.parentElement) {
            if (parent instanceof HTMLDetailsElement) parent.open = true
          }
          container.current.querySelector('summary')?.focus({preventScroll:true})
          container.current.scrollIntoView({ block: 'center' })
        }
      }
    }
    reveal()
    window.addEventListener('hashchange', reveal)
    return () => window.removeEventListener('hashchange', reveal)
  }, [anchor, defaultOpen])

  async function request(input?: HandoffInput, before?: string) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    setError(null)
    setMessage('')
    let saved = false
    try {
      if (input) {
        const content = JSON.stringify(input)
        if (retry.current?.content !== content) retry.current = {id: crypto.randomUUID(), content}
        const result = await saveHandoff(dealId, retry.current.id, input)
        if (!result.data) { setError(result.error); return }
        saved = true
        retry.current = null
        setEdit(null)
        setMessage(result.data.replayed ? '同じ内容を保存済みです。' :
          input.kind === 'priority' ? '社内の優先条件を記録しました。' :
          input.kind === 'accept' ? '納品日に合意しました。' : input.kind === 'decline' ? '再調整を依頼しました。' :
          input.kind === 'forecast' || input.kind === 'propose' ? 'お客様ページに掲載しました。メールは未送信です。' :
          'source' in input && input.source
            ? input.kind === 'transfer' ? '連絡記録を根拠に次の担当へ渡しました。外部への送信はありません。'
              : '一次応答を記録しました。担当は変わりません。' :
          '引き継ぎの記録を保存しました。')
      }
      const result = await getHandoffDetails(dealId, audience, before ?? null)
      if (!result.data) { setError(result.error); setData(null); return }
      const update = result.data
      if (before && data?.dateId !== update.dateId) {
        setError('日程が変更されました。最新の内容を読み直してください。')
        setData(null)
        return
      }
      setNow(Date.now())
      setData(before && data ? { ...data, dates: [...data.dates, ...update.dates], moreDates: update.moreDates }
        : { ...update, readonly: update.readonly || !!readOnly })
    } catch {
      setError(input && !saved ? '保存結果が不明です。履歴を読み直して確認してください。' : '読み込みに失敗しました。再試行してください。')
      if (!input || saved) setData(null)
    } finally {
      locked.current = false
      setBusy(false)
    }
  }

  return <details ref={container} className="case-extra group/dates min-w-0 [overflow-wrap:anywhere]" id={anchor}
    onToggle={event => {
      if (event.target !== event.currentTarget || !event.currentTarget.open || edit || locked.current) return
      setData(null)
      void request()
    }}>
    <summary className={summary}>
      {preview.badge && <span className={`inline-block rounded-full text-[11px] px-2 py-1 mr-2 ${
        ['回答待ち','一部受領済み'].includes(preview.badge) ? 'bg-[var(--row)]' : 'bg-[var(--alert)] text-[var(--amber)]'
      }`}>{preview.badge}</span>}
      {preview.base}
      {staff && current && workCount(current)>0
        ? <span className="ml-2 text-[12.5px] font-normal">未完了 {workCount(current)}件</span>
        : !staff && preview.detail && <span className="ml-2 text-[12.5px] font-normal group-open/dates:hidden">{preview.detail}</span>}
    </summary>
    <div className="min-w-0 space-y-3" aria-busy={busy}>
      {!edit && (busy || error || message) && <div className={links}>
        {(busy || error) && refresh}
        {message && <span role="status">{message}</span>}
        {error && <p role="alert">{error}</p>}
      </div>}
      {data && <>
        {taskFirst && assignments}
        {staff && <SourceWork dealId={dealId} s={data.summary}/>}
        {staff && correspondence && !data.readonly && <ContactReview key={correspondence.focusId} refresh={()=>void request()} dealId={dealId} details={data} correspondence={correspondence} now={now}/>}
        <Dates d={data} now={now} busy={busy} open={setEdit} more={() => void request(undefined, data.dates.at(-1)?.id)} />
        {staff && <PriorityNote d={data} now={now} open={setEdit} busy={busy} />}
        {!taskFirst && assignments}
        {!busy && !error && refresh}
        {edit && <Editor dealId={dealId} clearError={()=>setError(null)} edit={edit} details={data} busy={busy} error={error} close={() => {
          setEdit(null)
          setError(null)
        }} save={input => void request(input)} />}
      </>}
    </div>
  </details>
}

export function HandoffPanel(props: PanelProps & {correspondence?: Correspondence}) {
  return <Panel key={props.dealId} {...props} audience="staff" />
}

export function CustomerDates(props: PanelProps) {
  return <Panel key={props.dealId} {...props} audience="customer" />
}
