'use client'

// 再設計 工程5: 請求書を発行して送る → 顧客の承認で契約成立。

import { copyLink } from '@/lib/process/copy-link'
import { useState, useTransition } from 'react'
import { CaseStepLink } from './case-step-link'
import { useRouter } from 'next/navigation'
import { issueOrderInvoice, recordAgreementDecision, type AgreementRow } from '@/lib/actions/order-agreement'
import type { IssuerChoice } from '@/lib/actions/issuer-companies'
import { yen } from '@/lib/process/offer-format'
import { WorkDetails, TaskChecklist, type TaskCheck } from './task-checklist'
import { WorkDialog } from '@/components/ui/work-dialog'
import { jpDate, invoiceLineIssues, type InvoiceDraftLine } from '@/lib/process/invoice-format'
import { useUi } from '@/components/ui/ui-store'

export type { InvoiceDraftLine } from '@/lib/process/invoice-format'

const ghost = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-4 text-[12px] font-bold text-[#351E28] hover:bg-[#FBFAF6] disabled:opacity-40'
const dark = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#351E28] px-4 text-[12px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40'
const main = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#E9F056] px-5 text-[12.5px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-40'
const danger = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#FF5C34] bg-white px-4 text-[12px] font-bold text-[#B03616] disabled:opacity-40'
const pill = 'rounded-full px-2.5 py-1 text-[11px] font-bold whitespace-nowrap'
const dateInput = 'min-h-[44px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-3 text-[14px] tabular-nums text-[#351E28] outline-none focus:border-[#351E28]'
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }) : ''
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10)

export function InvoicePanel({ dealId, lines, taxRate, agreements, issuers, today, readOnly, showPrices, legacyMissing }: {
  dealId: string; lines: InvoiceDraftLine[]; taxRate: number; agreements: AgreementRow[]; issuers: IssuerChoice[]; today: string; readOnly?: boolean; showPrices: () => void; legacyMissing: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [issueDate, setIssueDate] = useState(today)
  const [dueDate, setDueDate] = useState(addDays(today, 30))
  const [issuerId, setIssuerId] = useState(() => issuers.find(i => i.isDefault)?.id || '')
  const issuer = issuers.find(i => i.id === issuerId) || null
  const issuerGaps = issuer ? issuer.missing : []
  const [ask, setAsk] = useState<'issue' | 'agree' | 'cancel' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(null)

  const agreed = agreements.find(a => a.status === 'agreed') || null
  const open = agreements.find(a => a.status === 'sent') || null
  const shown = agreed || open
  const rows: InvoiceDraftLine[] = shown ? shown.snapshot.lines.map(l => ({ name: l.name, quantity: l.quantity, unitJpy: l.unit_jpy, netJpy: l.net_jpy })) : lines
  const subtotal = shown ? shown.snapshot.subtotal_jpy : lines.reduce((s, l) => s + l.netJpy, 0)
  const total = shown ? shown.snapshot.total_jpy : Math.ceil(subtotal * (1 + taxRate / 100) - 1e-9)

  const gaps = invoiceLineIssues(lines)
  const hasLines = lines.length > 0 && !gaps.length
  const checks: TaskCheck[] = [
    {
      label: '承認済みの見積と請求金額',
      done: hasLines,
      detail: !lines.length ? '承認済みのお見積がありません。工程4で採用する数量・価格と承認状況を確認してください。'
        : <>正の値が必要です。全行が揃うまで一部だけの合計は表示しません。<br />{gaps.join('、')}</>,
      fix: { name: '価格提示を開く', run: showPrices },
    },
    {
      label: '発行する会社と振込先',
      done: !!issuer && issuerGaps.length === 0,
      detail: issuer ? <span role="alert">「{issuer.name}」の登録情報が足りません: {issuerGaps.join('・')}</span>
        : issuers.length ? '下の発行元から会社を選んでください。' : '利用できる会社を登録してください。',
      fix: !issuer && issuers.length ? { name: '会社を選ぶ', target: 'invoice-issuer' }
        : { name: '発行元の会社を開く', href: '/settings/companies' },
    },
    {
      label: '発行日と振込期限',
      done: !!issueDate && !!dueDate && dueDate >= issueDate,
      detail: !issueDate || !dueDate ? '両方の日付を指定してください。' : '振込期限は発行日以降にしてください。',
      fix: { name: '日付を修正', target: !issueDate ? 'invoice-date' : 'invoice-due' },
    },
  ]
  const canIssue = checks.every(i => i.done)
  const issue = () => { setAsk(null); setError(null); startTransition(async () => {
    const r = await issueOrderInvoice(dealId, issueDate, dueDate, issuerId)
    setLink(r.link); setError(r.error)
    if (r.sent) toast(`${r.to} へ請求書を送りました`)
    router.refresh()
  }) }
  const decide = (decision: 'agree' | 'cancel') => { setAsk(null); setError(null); startTransition(async () => {
    const r = await recordAgreementDecision(dealId, decision)
    if (r.error) { setError(r.error); return }
    setLink(null)
    toast(decision === 'agree' ? '契約成立として記録しました' : '請求書を取り消しました'); router.refresh()
  }) }

  const waiting = open?.sendStatus === 'accepted' && !open.expired
  const badge = agreed ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>契約成立 {day(agreed.agreedAt)}{agreed.agreedVia === 'staff' ? '（営業が記録）' : ''}</span>
    : open ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>{open.expired ? '承認リンクの期限切れ' : open.sendStatus === 'accepted' ? `${day(open.sentAt)} メール送信受付` : open.sendStatus === 'unknown' ? '送信結果不明・共有を確認' : 'メール未送信・共有を確認'}</span>
    : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>未発行</span>

  return (
    <section aria-label="請求書と契約" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="sr-only">請求書と契約</span>{badge}{shown && <span className="text-[12.5px] font-normal text-[#84787D] tabular-nums">{shown.invoiceNumber} ・ {shown.snapshot.issuer?.name || '発行元の記録なし'} ・ 発行日 {jpDate(shown.issueDate)} ・ 振込期限 {jpDate(shown.dueDate)}</span>}</h3>
        {agreed && !readOnly && <CaseStepLink dealId={dealId} step={9} className={main + ' no-underline'}>入稿に進む</CaseStepLink>}
      </div>
      {!shown && !readOnly && <TaskChecklist title="請求書の発行" items={checks}
        ready="明細と振込期限を確認し、下のボタンで発行・送信します。顧客の承認で契約が成立します。"
        note={legacyMissing && hasLines && <>旧方式の帳票のみ、採用見積の数量・税別・税込金額も必要です。
          <button type="button" onClick={showPrices}>採用見積を確認</button></>} />}
      {open && !waiting && !readOnly && <p className="text-[13px]">{open.expired ? '期限切れのリンクは使えません。再発行が必要な場合は請求書を取り消してから発行し直してください。' : '請求書の共有状況を確認してください。'} 別途承認を得た場合だけ「承認済みとして記録」を使います。</p>}
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616]">{error}</p>}
      {link && <p className="flex flex-wrap items-center gap-2 text-[12.5px]"><span className="text-[#84787D]">請求書ページ</span><a href={link} target="_blank" rel="noreferrer" className="break-all underline">{link}</a>
        <button type="button" className={ghost} onClick={() => copyLink(link, toast)}>コピー</button></p>}

      {(shown || hasLines) && <WorkDetails title="送付した請求の明細" fold={waiting}>
        <div className="overflow-x-auto rounded-[16px] border border-[#E2E1DA] bg-white">
          <table aria-label="請求の明細" className="w-full text-[12.5px] tabular-nums">
            <thead><tr className="bg-[#FBFAF6] text-[11px] text-[#84787D]"><th className="px-4 py-2 text-left font-normal">商品</th><th className="px-2 py-2 text-right font-normal">数量</th><th className="px-2 py-2 text-right font-normal">単価</th><th className="px-4 py-2 text-right font-normal">金額</th></tr></thead>
            <tbody>
              {rows.map((l, i) => <tr key={i} className={`border-t border-[#E2E1DA] ${i % 2 ? 'bg-[#FBFAF6]' : ''}`}><td className="px-4 py-2 break-words">{l.name}</td><td className="whitespace-nowrap px-2 py-2 text-right">{l.quantity.toLocaleString('ja-JP')}個</td><td className="whitespace-nowrap px-2 py-2 text-right">{yen(l.unitJpy)}</td><td className="whitespace-nowrap px-4 py-2 text-right">{yen(l.netJpy)}</td></tr>)}
              <tr className="border-t border-[#E2E1DA]"><td colSpan={3} className="px-4 py-2 text-right text-[#84787D]">小計 {yen(subtotal)} ・ 消費税 {yen(total - subtotal)} ・ 合計（税込）</td><td className="whitespace-nowrap px-4 py-2 text-right text-[15px] font-extrabold">{yen(total)}</td></tr>
            </tbody>
          </table>
        </div>
        <p className="text-[12px] text-[var(--muted)]">単価と明細金額は税別です。小計に消費税 {shown ? shown.snapshot.tax_rate : taxRate}% を加え、請求書全体で一度だけ1円未満を切り上げます。</p>
      </WorkDetails>}

      {!readOnly && !agreed && (
        <div className="flex flex-wrap items-end justify-end gap-2">
          {open ? <WorkDetails title="別途承認を記録・請求書を取り消す" fold={waiting}>
            <div className="ux-actions">
              <button type="button" disabled={pending} className={danger} onClick={() => setAsk('cancel')}>請求書を取り消す</button>
              <button type="button" disabled={pending} className={ghost} onClick={() => setAsk('agree')}>承認済みとして記録</button>
            </div>
          </WorkDetails> : <>
            <label className="text-[11px] text-[#84787D]">発行元<br /><select id="invoice-issuer" value={issuerId} onChange={e => setIssuerId(e.target.value)} className={dateInput + ' max-w-[240px]'}>{!issuer && <option value="">選んでください</option>}{issuers.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}</select></label>
            <label className="text-[11px] text-[#84787D]">発行日<br /><input id="invoice-date" type="date" value={issueDate} onChange={e => setIssueDate(e.target.value)} className={dateInput} /></label>
            <label className="text-[11px] text-[#84787D]">振込期限<br /><input id="invoice-due" type="date" value={dueDate} min={issueDate} onChange={e => setDueDate(e.target.value)} className={dateInput} /></label>
            <button type="button" disabled={pending || !canIssue} className={canIssue ? main : ghost} onClick={() => setAsk('issue')}>請求書を発行して送る</button>
          </>}
        </div>
      )}

      {(agreements.length > 1 || (!shown && agreements.length > 0)) && (
        <ul aria-label="請求書の履歴" className="rounded-[16px] border border-[#E2E1DA] bg-white text-[12.5px] tabular-nums">
          {agreements.map(a => <li key={a.id} className="flex flex-wrap items-center gap-2 border-b border-[#E2E1DA] px-4 py-2 last:border-b-0"><span className="font-bold">{a.invoiceNumber}</span><span className="text-[#84787D]">{day(a.createdAt)}</span>
            <span className={pill + (a.status === 'agreed' ? ' bg-[#D7EFFF] text-[#33566F]' : a.status === 'cancelled' ? ' bg-[#AEB8A0] text-[#4C5544]' : ' bg-[#FFD8C2] text-[#B03616]')}>{a.status === 'agreed' ? '契約成立' : a.status === 'cancelled' ? '取り消し' : a.expired ? '期限切れ' : a.sendStatus === 'accepted' ? '承認待ち' : '送付を確認'}</span><span className="ml-auto">{yen(a.snapshot.total_jpy)}</span></li>)}
        </ul>
      )}

      {ask && (
        <WorkDialog title={{ issue: '請求書を発行して送る', agree: '承認済みとして記録', cancel: '請求書を取り消す' }[ask]} close={() => setAsk(null)} closeLabel="確認画面を閉じる">
          <div className="ux-prompt">
            <p className="text-[15px] font-bold">{{ issue: '請求書を発行して送りますか？', agree: '顧客の承認が取れましたか？', cancel: '請求書を取り消しますか？' }[ask]}</p>
            <p className="mt-1 text-[12.5px] text-[#84787D] tabular-nums">{{ issue: `${issuer?.name || ''} ・ 合計 ${yen(total)} ・ 振込期限 ${jpDate(dueDate)}`, agree: '契約成立として履歴に残ります。', cancel: '送ったリンクは使えなくなります。' }[ask]}</p>
            <div className="ux-actions">
              <button type="button" className={ghost} onClick={() => setAsk(null)}>やめる</button>
              {ask === 'issue' && <button type="button" className={dark} disabled={!canIssue} onClick={issue}>発行して送る</button>}
              {ask === 'agree' && <button type="button" className={dark} onClick={() => decide('agree')}>記録する</button>}
              {ask === 'cancel' && <button type="button" className={danger} onClick={() => decide('cancel')}>取り消す</button>}
            </div>
          </div>
        </WorkDialog>
      )}
    </section>
  )
}
