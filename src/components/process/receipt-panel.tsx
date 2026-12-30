'use client'

import {useDocumentDialog} from './use-document-dialog'
import { WorkDialog } from '@/components/ui/work-dialog'

import { TaskChecklist } from './task-checklist'

// 再設計 工程9: 検収（到着を記録 → 顧客が受領 → 納品書を送って完了）と、同じ内容での次回オーダー。

import { copyLink } from '@/lib/process/copy-link'
import { useEffect, useRef, useState, useTransition } from 'react'
import { CaseStepLink } from './case-step-link'
import { useRouter } from 'next/navigation'
import { recordReceiptDecision, repeatProject, requestReceipt, type ReceiptRow } from '@/lib/actions/deal-receipt'
import { useUi } from '@/components/ui/ui-store'

const ghost = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-4 text-[12px] font-bold text-[#351E28] no-underline hover:bg-[#FBFAF6] disabled:opacity-40'
const dark = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#351E28] px-4 text-[12px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40'
const main = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#E9F056] px-5 text-[12.5px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-40'
const danger = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#FF5C34] bg-white px-4 text-[12px] font-bold text-[#B03616] disabled:opacity-40'
const pill = 'rounded-full px-2.5 py-1 text-[11px] font-bold whitespace-nowrap'
const field = 'min-h-[44px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-3 text-[14px] tabular-nums text-[#351E28] outline-none focus:border-[#351E28]'
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }) : ''
const ymd = (d: string) => d.replace(/-/g, '/')

export function ReceiptPanel({ dealId, receipts, shippedOn, lines, today, readOnly, hasIssuer, defaultIssuer }: {
  defaultIssuer?: string
  hasIssuer: boolean; dealId: string; receipts: ReceiptRow[]; shippedOn: string | null; /** 納品する内容（承認済みの数量） */ lines: Array<{ name: string; quantity: number }>; today: string; readOnly?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [arrivedOn, setArrivedOn] = useState(today)
  const [recording, setRecording] = useState(false)
  const dateInput = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const [repeatId] = useState(() => crypto.randomUUID()) // やり直しても同じ要求として扱われ、案件が2つできない

  const received = receipts.find(r => r.status === 'received') || null
  const open = receipts.find(r => r.status === 'sent') || null
  const {ask,setAsk,reviewKey,reviewError,reviewNote,linkOnly,documentId}=useDocumentDialog<'request' | 'received' | 'cancel'>(dealId,open?.id)
  const shown = received || open
  const rows = shown ? shown.snapshot.lines : lines
  const awaitingArrival = !!shippedOn && !shown && !readOnly
  useEffect(() => {
    if (recording && awaitingArrival) dateInput.current?.focus()
  }, [recording, awaitingArrival])

  const request = () => { setAsk(null); setError(null); startTransition(async () => {
    const r = await requestReceipt(dealId, arrivedOn, reviewKey)
    setLink(r.link); setError(r.error)
    if (r.sent) toast(`${r.to} 宛てのメール送信を受け付けました`)
    router.refresh()
  }) }
  const decide = (decision: 'received' | 'cancel') => { setAsk(null); setError(null); startTransition(async () => {
    const r = await recordReceiptDecision(dealId, documentId, decision)
    if (r.error) { setError(r.error); return }
    setRecording(false)
    setNotice(r.notice); toast(decision === 'received' ? '受領済みとして記録しました' : '確認依頼を取り消しました'); router.refresh()
  }) }
  const repeat = () => { setError(null); startTransition(async () => {
    const r = await repeatProject(repeatId, dealId)
    if (r.error || !r.dealId) { setError(r.error || '新しい案件をつくれませんでした'); return }
    router.push(`/deals/${r.dealId}?step=2`)
  }) }

  const badge = received ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>受領済み {day(received.receivedAt)}{received.receivedVia === 'staff' ? '（営業が記録）' : ''} ・ 案件完了</span>
    : open ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>{open.expired ? '確認リンクの期限切れ' : open.sendStatus === 'accepted' ? `顧客の確認待ち（${day(open.sentAt)} 送信）` : open.sendStatus === 'unknown' ? '送信結果不明・再送保留' : 'メール受付の記録なし・共有を確認'}</span>
    : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>到着の記録前</span>

  return (
    <section aria-label="検収" className="space-y-3"
      data-case-unsaved={!!(awaitingArrival && arrivedOn !== today) || undefined}>
      {!shippedOn && <p className="rounded-[16px] border border-[#E2E1DA] bg-[#FBFAF6] p-3 text-[12.5px]">発送完了を記録すると始められます<CaseStepLink dealId={dealId} step={11} className="ml-2 underline">発送を開く</CaseStepLink></p>}
      {awaitingArrival && <button type="button" className="case-reveal"
        aria-expanded={recording} aria-controls="arrival-form" onClick={() => setRecording(v => !v)}>
        顧客に届いたら、到着日を入力
      </button>}
      {!awaitingArrival && <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="sr-only">検収</span>{badge}{shown && <span className="text-[12.5px] font-normal text-[#84787D] tabular-nums">納品書 {shown.deliveryNoteNumber} ・ 到着日 {ymd(shown.arrivedOn)}</span>}</h3>
        {received && <a href={`/deals/${dealId}/delivery-note`} target="_blank" rel="noreferrer" className={ghost}>納品書を開く</a>}
      </div>}
      {open && !readOnly && <p className="ux-callout">{open.expired ? 'リンクの期限が切れています。必要なら依頼を取り消し、確認を依頼し直してください。'
        : open.sendStatus === 'accepted' ? '顧客が届いた商品と数量を確認します。' : '受領確認のリンクを共有済みか確認してください。'}
</p>}
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616] break-words">{error}</p>}
      {notice && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616] break-words">{notice}</p>}
      {link && open && <p className="flex flex-wrap items-center gap-2 text-[12.5px]"><span className="text-[#84787D]">確認ページ</span><a href={link} target="_blank" rel="noreferrer" className="break-all underline">{link}</a>
        <button type="button" className={ghost} onClick={() => copyLink(link, toast)}>コピー</button></p>}

      <div id="arrival-form" hidden={awaitingArrival && !recording} className="space-y-3">
        {!shown && !readOnly && shippedOn && defaultIssuer &&
          <p className="text-[13px]">納品書は既定の発行元「{defaultIssuer}」で作成します。</p>}
        {shippedOn && !shown && !readOnly && <TaskChecklist title="顧客への受領確認" items={[
          { label: '承認された納品数量', done: !!rows.length, detail: '数量が入った承認済みの見積が必要です。',
            fix: { name: '承認内容を開く', dealId, step: 6 } },
          { label: '納品書の発行元', done: hasIssuer, detail: '請求書の発行元、または既定の会社を確認してください。',
            fix: { name: '会社の設定へ', href: '/settings/companies' } },
          { label: '実際の到着日', done: !!arrivedOn && arrivedOn >= shippedOn && arrivedOn <= today,
            detail: '発送日から今日までの日付を指定してください。', fix: { name: '到着日を入力', target: 'receipt-date' } },
        ]} ready="実際の到着日を入力します。顧客の受領記録で案件が完了します。" />}
        {rows.length > 0 && (
          <div className="overflow-x-auto rounded-[16px] border border-[#E2E1DA] bg-white">
            <table aria-label="納品の内容" className="w-full text-[12.5px] tabular-nums">
              <thead><tr className="bg-[#FBFAF6] text-[11px] text-[#84787D]"><th className="px-4 py-2 text-left font-normal">商品</th><th className="px-4 py-2 text-right font-normal">数量</th></tr></thead>
              <tbody>{rows.map((l, i) => <tr key={i} className={`border-t border-[#E2E1DA] ${i % 2 ? 'bg-[#FBFAF6]' : ''}`}><td className="px-4 py-2 break-words">{l.name}</td><td className="whitespace-nowrap px-4 py-2 text-right">{Number(l.quantity).toLocaleString('ja-JP')}個</td></tr>)}</tbody>
            </table>
          </div>
        )}

        {!readOnly && shippedOn && !received && (
          <div className="flex flex-wrap items-end justify-end gap-2">
            {open ? <details className="case-extra"><summary>別途受領の連絡があった場合・依頼の取り消し</summary><div className="ux-actions">
              <button type="button" disabled={pending} className={danger} onClick={() => setAsk('cancel')}>確認依頼を取り消す</button>
              <button type="button" disabled={pending} className={ghost} onClick={() => setAsk('received')}>受領済みとして記録</button>
            </div></details> : <>
              <label className="text-[11px] text-[#84787D]">到着日<br /><input ref={dateInput} id="receipt-date" type="date" value={arrivedOn} min={shippedOn} max={today} onChange={e => setArrivedOn(e.target.value)} className={field} /></label>
              <button type="button" disabled={pending || !hasIssuer || !rows.length || !arrivedOn || arrivedOn < shippedOn || arrivedOn > today} className={main} onClick={() => setAsk('request',{
                kind:'receipt',latestId:receipts[0]?.id??null,arrivedOn,quantities:lines.map(l=>l.quantity)
              })}>到着を記録して確認を依頼</button>
            </>}
          </div>
        )}
      </div>
      {!readOnly && received && <div className="flex justify-end"><button type="button" disabled={pending} className={main} onClick={repeat}>同じ内容で次の案件をつくる</button></div>}

      {ask && (
        <WorkDialog title={{ request: '到着を記録して確認を依頼', received: '受領済みとして記録', cancel: '確認依頼を取り消す' }[ask]} closeLabel="確認画面を閉じる" close={() => setAsk(null)}>
          <div className="ux-prompt">
            <p className="text-[15px] font-bold">{{ request: `到着日 ${ymd(arrivedOn)} で顧客へ確認を依頼しますか？`, received: '顧客から受領の連絡がありましたか？', cancel: '確認依頼を取り消しますか？' }[ask]}</p>
            <p className="mt-1 text-[12.5px] text-[#84787D]">{{ request: '確認ページのリンクをメールで送ります。', received: '納品書を顧客へ送り、案件完了になります。', cancel: '送ったリンクは使えなくなります。' }[ask]}</p>
            {reviewNote && <p role="status" className="ux-callout [overflow-wrap:anywhere]">{reviewNote}</p>}
            {reviewError && <p role="alert" className="ux-callout">{reviewError}</p>}
            <div className="ux-actions">
              <button type="button" className={ghost} onClick={() => setAsk(null)}>やめる</button>
              {ask === 'request' && <button type="button" className={dark} disabled={!reviewKey} onClick={request}>{linkOnly?'リンクを発行する':'依頼する'}</button>}
              {ask === 'received' && <button type="button" className={dark} onClick={() => decide('received')}>記録する</button>}
              {ask === 'cancel' && <button type="button" className={danger} onClick={() => decide('cancel')}>取り消す</button>}
            </div>
          </div>
        </WorkDialog>
      )}
    </section>
  )
}
