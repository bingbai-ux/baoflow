'use client'
import { WorkDialog } from '@/components/ui/work-dialog'

import { focusTask, TaskChecklist, WorkDetails } from './task-checklist'

// 再設計 工程6: 入稿（BAO が受け取って相手へ渡し、受け渡しを記録する）と、工場への前払い → 製作開始へ。

import { copyLink } from '@/lib/process/copy-link'
import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react'
import { CaseStepLink } from './case-step-link'
import { useRouter } from 'next/navigation'
import { uploadProcessFiles } from '@/lib/process/upload'
import { saveIntake, type DealIntake, type IntakeKind, type IntakeStep } from '@/lib/actions/deal-intake'
import { deleteDesignImage } from '@/lib/actions/designs'
import { useUi } from '@/components/ui/ui-store'

export interface IntakeFile { id: string; version?: number; kind: IntakeKind; name: string; url: string; sizeBytes: number | null; createdAt: string }

const ghost = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-4 text-[12px] font-bold text-[#351E28] hover:bg-[#FBFAF6] disabled:opacity-40'
const dark = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#351E28] px-4 text-[12px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40'
const main = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#E9F056] px-5 text-[12.5px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-40'
const link = 'min-h-[44px] inline-flex items-center px-2 text-[12px] underline disabled:opacity-40'
const pill = 'rounded-full px-2.5 py-1 text-[11px] font-bold whitespace-nowrap'
const field = 'min-h-[44px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-3 text-[14px] tabular-nums text-[#351E28] outline-none focus:border-[#351E28]'
const choice = (on: boolean) => 'min-h-[44px] rounded-full border px-4 text-[12px] font-bold disabled:opacity-40 ' + (on ? 'border-[#351E28] bg-[#351E28] text-[#C9A2B8]' : 'border-[#E2E1DA] bg-white text-[#351E28] hover:bg-[#FBFAF6]')
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }) : ''
const size = (n: number | null) => n == null ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const STEPS: Record<'customer' | 'template', IntakeStep[]> = { customer: ['artwork_received', 'artwork_sent', 'factory_ok'], template: ['template_received', 'template_sent', 'artwork_received', 'artwork_sent', 'factory_ok'] }
const LABEL: Record<IntakeStep, string> = { template_received: '工場から雛形を受け取る', template_sent: '雛形を顧客へ渡す', artwork_received: '顧客から入稿データを受け取る', artwork_sent: '入稿データを工場へ渡す', factory_ok: '工場がデータを確認' }
const FILE_OF: Partial<Record<IntakeStep, IntakeKind>> = { template_received: 'template', template_sent: 'template', artwork_received: 'artwork', artwork_sent: 'artwork' }

function IntakeHistory({ intake, children }: { intake: DealIntake; children: ReactNode }) {
  if (!intake.done.factory_ok) return children
  return <details className="handover-files">
    <summary>入稿履歴とファイルを見る{intake.pattern === 'template' ? '（工場の雛形）' : intake.pattern === 'customer' ? '（顧客が用意）' : ''}</summary>
    {children}
  </details>
}

export function IntakePanel({ dealId, intake, files, costUsd, agreed, today, readOnly }: {
  dealId: string; intake: DealIntake; files: IntakeFile[]; /** 承認済み見積の原価合計（$）。前払い額の目安に使う */ costUsd: number | null; agreed: boolean; today: string; readOnly?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [uploading, setUploading] = useState<IntakeKind | null>(null)
  const [paidOn, setPaidOn] = useState(today)
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [ask, setAsk] = useState<'start' | null>(null)

  const locked = readOnly || !agreed || !!intake.startedAt
  const steps = intake.pattern ? STEPS[intake.pattern] : []
  const nextStep = steps.find(s => !intake.done[s]) || null
  const lastDone = [...steps].reverse().find(s => intake.done[s]) || null
  const anyDone = steps.some(s => intake.done[s])
  const suggested = costUsd && intake.prepayRate ? Math.round(costUsd * intake.prepayRate) / 100 : null
  const paid = !!intake.prepayPaidOn
  const validAmount = /^\d+(\.\d{1,2})?$/.test(amount.trim()) && Number(amount) > 0 && Number.isFinite(Number(amount))
  const ready = !!intake.done.factory_ok && paid
  const editingPayment = useRef(false)
  useEffect(() => {
    if (!paid && editingPayment.current) {
      editingPayment.current = false
      focusTask('intake-amount')
    }
  }, [paid])

  const run = (action: Parameters<typeof saveIntake>[1], payload: Record<string, unknown>, done: string) => { setAsk(null); setError(null); startTransition(async () => {
    editingPayment.current = action === 'prepay_unpaid'
    const r = await saveIntake(dealId, action, payload)
    if (r.error) { editingPayment.current = false; setError(r.error); return }
    if (action === 'prepay_paid' || action === 'prepay_unpaid') { setAmount(''); setNote(''); setPaidOn(today) }
    toast(done); router.refresh()
  }) }
  const upload = (kind: IntakeKind) => async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files || []); e.target.value = ''
    if (!picked.length) return
    setError(null); setUploading(kind)
    try {
      toast(`${await uploadProcessFiles(dealId, `intake_${kind}`, picked)}件のファイルを登録しました`); router.refresh()
    } catch (err) { setError(err instanceof Error ? err.message : 'アップロードできませんでした'); router.refresh() } finally { setUploading(null) }
  }
  const remove = (f: IntakeFile) => { setError(null); startTransition(async () => {
    const r = await deleteDesignImage(f.id,f.version)
    if (!r.success) { setError(r.error || '削除できませんでした'); return }
    toast('ファイルを削除しました'); router.refresh()
  }) }

  const fileBox = (kind: IntakeKind, frozen: boolean) => {
    const list = files.filter(f => f.kind === kind), title = kind === 'template' ? '雛形' : '入稿データ'
    return (
      <div className="mt-2 rounded-[12px] border border-[#E2E1DA] bg-[#FBFAF6] p-3">
        <ul aria-label={`${title}のファイル`} className="space-y-1">
          {list.map(f => (
            <li key={f.id} className="flex flex-wrap items-center gap-x-2 text-[12.5px]">
              <a href={f.url} target="_blank" rel="noreferrer" className="min-w-0 break-all font-bold underline">{f.name}</a>
              <span className="text-[11px] text-[#84787D] tabular-nums">{size(f.sizeBytes)} ・ {day(f.createdAt)}</span>
              <button type="button" className={link} onClick={() => copyLink(f.url, toast)}>リンクをコピー</button>
              {!frozen && !locked && <button type="button" disabled={pending} aria-label={`${f.name} を削除`} className={link + ' text-[#B03616]'} onClick={() => remove(f)}>削除</button>}
            </li>
          ))}
          {!list.length && <li className="text-[12.5px] text-[#84787D]">{frozen ? title + 'のファイルはまだありません' : 'ファイルを登録すると、受け取りを記録できます。'}</li>}
        </ul>
        {!locked && !frozen && <label className={(list.length ? ghost : 'ux-primary') + ' mt-2 cursor-pointer focus-within:ring-2' + (uploading ? ' opacity-40' : '')}>{uploading === kind ? 'アップロード中…' : `${title}を登録`}
          <input type="file" multiple disabled={!!uploading} aria-label={`${title}のファイルを選ぶ`} className="sr-only" onChange={upload(kind)} /></label>}
      </div>
    )
  }

  // 工場確認後は未完了の振込記録を先に置く。履歴と取消操作はその下に残す。
  const [showSteps, setShowSteps] = useState(false)
  const paymentNext = !locked && !!intake.done.factory_ok && !paid
  const method = <div role="group" aria-label="入稿の進め方" className="flex flex-wrap gap-1">
    {([['customer', '顧客がデータを用意'], ['template', '工場の雛形を使う']] as const).map(([value, text]) =>
      <button key={value} type="button" aria-pressed={intake.pattern === value} disabled={pending || locked || (anyDone && intake.pattern !== value)} className={choice(intake.pattern === value)} onClick={() => run('pattern', { pattern: value }, '進め方を変更しました')}>{text}</button>)}
  </div>
  const artwork = (
    <div className="rounded-[16px] border border-[#E2E1DA] bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="intake-steps" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold">入稿
          {intake.done.factory_ok ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>工場確認済み {day(intake.done.factory_ok)}</span> : nextStep ? <span className="text-[13px] tabular-nums">{steps.indexOf(nextStep) + 1} / {steps.length}</span> : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>進め方を選ぶ</span>}</h3>
        {nextStep && !locked && <button type="button" className="ux-text-action" aria-controls="intake-flow"
          aria-expanded={showSteps} onClick={() => setShowSteps(v => !v)}>
          {showSteps ? '今の手順だけ表示' : `全${steps.length}手順・履歴を表示`}
        </button>}
      </div>
      {!intake.pattern && method}
      {steps.length > 0 && (
        <IntakeHistory intake={intake}>
        <ol id="intake-flow" aria-label="入稿の手順" className="mt-3 space-y-2">
          {steps.map((s, i) => {
            const at = intake.done[s], kind = FILE_OF[s], showFiles = s === 'template_received' || s === 'artwork_received'
            return (
              <li key={s} hidden={!locked && !!nextStep && !showSteps && s !== nextStep} data-next={s===nextStep && !locked} className="handover-step rounded-[12px] border border-[#E2E1DA] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="flex flex-wrap items-center gap-2 text-[13px] font-bold">{(showSteps || !nextStep || locked) && <span className="tabular-nums text-[#84787D]">{i + 1}</span>}{LABEL[s]}
                    {at && <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>記録済み {day(at)}</span>}</p>
                  {!locked && (at
                    ? s === lastDone && <button type="button" disabled={pending} className={link} onClick={() => run('step', { step: s, done: false }, '記録を取り消しました')}>取り消す</button>
                    : s === nextStep && <button type="button" disabled={pending || !!uploading || (showFiles && !files.some(f => f.kind === kind))} className={showFiles && !files.some(f => f.kind === kind) ? ghost : 'ux-primary'} onClick={() => run('step', { step: s }, '記録しました')}>記録する</button>)}
                </div>
                {showFiles && kind && (at
                  ? <details className="handover-files"><summary>{kind==='template'?'雛形':'入稿データ'}　{files.filter(f=>f.kind===kind).length}件を表示</summary>{fileBox(kind,true)}</details>
                  : (!locked && nextStep===s || files.some(f=>f.kind===kind)) && fileBox(kind,false))}
              </li>
            )
          })}
        </ol>
        </IntakeHistory>
      )}
      {intake.pattern && !intake.done.factory_ok && <details className="case-extra">
        <summary>入稿方法{!anyDone && !locked && 'を変更'}　{intake.pattern === 'template' ? '工場の雛形' : '顧客が用意'}</summary>
        {method}
      </details>}
    </div>
  )

  return (
    <section aria-label="入稿と前払い" className="space-y-3" data-case-unsaved={!!(uploading || (!locked && !paid && (amount.trim() || note.trim() || paidOn !== today))) || undefined}>
      {!agreed && <p className="rounded-[16px] border border-[#E2E1DA] bg-[#FBFAF6] p-3 text-[12.5px]">請求書の承認（契約成立）のあとに始められます<CaseStepLink dealId={dealId} step={8} className="ml-2 underline">請求・契約を開く</CaseStepLink></p>}
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616] break-words">{error}</p>}

      {!paymentNext && artwork}
      {!locked && !paymentNext && !ready && <TaskChecklist compact title="製作開始の準備" items={[
        {
          label: '入稿データの工場確認', done: !!intake.done.factory_ok,
          detail: !intake.pattern ? '顧客のデータを使うか、工場の雛形を使うか選んでください。'
            : nextStep && <>{LABEL[nextStep]}。{(nextStep === 'template_received' || nextStep === 'artwork_received') &&
              !files.some(f => f.kind === FILE_OF[nextStep]) && '受け取ったファイルを登録すると記録できます。'}</>,
          fix: { name: '入稿の手順へ', target: 'intake-steps' },
        },
        {
          label: '工場への前払い記録', done: paid,
          detail: intake.prepayRate == null ? '支払う割合を選び、振込後に実際の金額を記録します。' :
            !paidOn || paidOn > today ? '振込日は今日までの日付を指定してください。' :
            !validAmount ? '振込後に実際の米ドル額を入力してください。' : '日付と金額を確認して記録してください。',
          fix: { name: '振込の記録へ', target: 'intake-payment' },
        },
      ]} ready={<>入稿と振込を記録しました。<button type="button" onClick={() => focusTask('intake-start')}>開始の確認へ</button></>} />}

      <WorkDetails title="先に工場への前払いを確認する場合" fold={!locked && !intake.done.factory_ok && !paid}>
        <div className="rounded-[16px] border border-[#E2E1DA] bg-white p-4">
          {paymentNext && <div className="intake-last" role="group" aria-label="製作開始の準備のチェックリスト">
            <span>入稿完了</span>
            <b>残り 1 件</b>
            <span>{intake.prepayRate == null ? '前払いの割合を選びます。' : '振込後、実際の金額を記録します。'}</span>
          </div>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="intake-payment" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-[15px] font-bold">工場への前払い
              {paid ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>支払い済み {intake.prepayPaidOn!.replace(/-/g, '/')} ・ {usd(intake.prepayAmountUsd!)}（{intake.prepayRate}%）</span> : <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>未払い</span>}</h3>
            {!paid && !locked && <div role="group" aria-label="前払いの割合" className="flex flex-wrap gap-1">
              {[30, 50, 100].map(rate => <button key={rate} type="button" aria-pressed={intake.prepayRate === rate} disabled={pending || locked || paid} className={choice(intake.prepayRate === rate)} onClick={() => run('prepay_rate', { rate }, `前払いを ${rate}% にしました`)}>{rate}%</button>)}
            </div>}
          </div>
          {paid && intake.prepayNote && <p className="mt-2 break-words text-[12.5px] text-[#84787D]">{intake.prepayNote}</p>}
          {!locked && (paid
            ? <div className="mt-2 flex justify-end"><button type="button" disabled={pending} className={link} onClick={() => run('prepay_unpaid', {}, '振込の記録を取り消しました')}>振込の記録を取り消す</button></div>
            : intake.prepayRate != null && (
              <div className="intake-amounts mt-3 flex flex-wrap items-end gap-2">
                {suggested != null && <div><p className="mr-auto text-[12.5px] tabular-nums">目安 <span className="text-[15px] font-extrabold">{usd(suggested)}</span><span className="ml-1 text-[11px] text-[#84787D]">（原価 {usd(costUsd!)} × {intake.prepayRate}%）</span></p>
                <button type="button" className={link} disabled={pending}
                  onClick={() => setAmount(suggested.toFixed(2))}>目安額を入力</button></div>}
                <label className="text-[11px] text-[#84787D]">振込日<br /><input type="date" value={paidOn} max={today} onChange={e => setPaidOn(e.target.value)} className={field} /></label>
                <label className="text-[11px] text-[#84787D]">振り込んだ金額 $<br /><input inputMode="decimal" id="intake-amount" value={amount} placeholder="実際の金額" onChange={e => setAmount(e.target.value)} className={field + ' w-[120px] text-right'} /></label>
                <label className="text-[11px] text-[#84787D]">メモ<br /><input value={note} onChange={e => setNote(e.target.value)} maxLength={500} className={field + ' w-[160px]'} /></label>
                <button type="button" disabled={pending || !paidOn || paidOn > today || !validAmount} className={dark} onClick={() => run('prepay_paid', { paid_on: paidOn, amount_usd: amount.trim(), note }, '振込を記録しました')}>振込を記録する</button>
                {(!paidOn || paidOn > today) && <p className="stock-diff w-full" role="alert">振込日は今日までの日付を指定してください。</p>}
                {amount && !validAmount && <p className="stock-diff w-full" role="alert">振込額は0より大きい金額を小数点以下2桁までで入力してください。</p>}
                <p className="w-full text-[12px] text-[#84787D]">実際の振込日・金額を確認してから記録します。ここで送金は行いません。</p>
              </div>
            ))}
        </div>
      </WorkDetails>

      {paymentNext && artwork}

      {intake.startedAt
        ? <p role="status" className="rounded-[16px] bg-[#D7EFFF] p-3 text-[13px] font-bold text-[#33566F]">製作開始へ進みました {day(intake.startedAt)}　<CaseStepLink className="ux-text-action" dealId={dealId} step={10}>製造を開く</CaseStepLink></p>
        : !readOnly && agreed && <div hidden={!ready} className="flex justify-end"><button id="intake-start" type="button" disabled={pending || !ready} className={main} onClick={() => setAsk('start')}>製作開始へ進む</button></div>}

      {ask === 'start' && (
        <WorkDialog title="製作開始へ進む" closeLabel="確認画面を閉じる" close={() => setAsk(null)}>
          <div className="ux-prompt">
            <p className="text-[15px] font-bold">製作開始へ進みますか？</p>
            <p className="mt-1 text-[12.5px] text-[#84787D]">進んだあとは、入稿と前払いの記録を変更できません。</p>
            <div className="ux-actions">
              <button type="button" className={ghost} onClick={() => setAsk(null)}>やめる</button>
              <button type="button" className={dark} onClick={() => run('start', {}, '製作開始へ進みました')}>進む</button>
            </div>
          </div>
        </WorkDialog>
      )}
    </section>
  )
}
