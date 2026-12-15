'use client'

import { copyLink } from '@/lib/process/copy-link'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { recordCustomerConfirmed, sendCustomerConfirmation, type ConfirmationEvent, type ConfirmationState } from '@/lib/actions/customer-confirmation'
import { WorkDialog } from '@/components/ui/work-dialog'
import { useUi } from '@/components/ui/ui-store'

const date = (iso: string | null) => iso && Number.isFinite(Date.parse(iso))
  ? new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '日時の記録なし'
const source = (via: ConfirmationEvent['via']) => via === 'staff' ? '営業が記録' : via === 'link' ? '顧客がリンクで確認' : '確認方法の記録なし'
const mail = (status: ConfirmationEvent['sendStatus']) => status === 'accepted' ? 'メール送信受付'
  : status === 'rejected' ? 'メール送信失敗' : status === 'unknown' ? '送信結果不明' : 'メール未送信'

function ConfirmationHistory({ history }: Pick<ConfirmationState, 'history'>) {
  return <details className="ux-history">
    <summary>確認の履歴（{history.length}）</summary>
    {history.length ? <ol aria-label="商品確認の履歴">
      {history.map(e => <li key={e.id}>
        <b>{date(e.createdAt)} 作成</b>
        <span>{e.contactName || '担当者未登録'}{e.contactEmail && ` <${e.contactEmail}>`}</span>
        <span>{mail(e.sendStatus)}{e.sentAt && ` ・ ${date(e.sentAt)}`}</span>
        <strong>{e.status === 'cancelled' ? '取り消し済み' : e.status === 'confirmed'
          ? `${date(e.confirmedAt)} ・ ${source(e.via)}` : e.expired ? '確認リンクの期限切れ' : '未回答'}</strong>
      </li>)}
    </ol> : <p>まだ依頼・確認の記録はありません。</p>}
  </details>
}

export function CustomerConfirmPanel({ dealId, state, canRequest, readOnly }: {
  dealId: string; state: ConfirmationState; canRequest: boolean; readOnly?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [ask, setAsk] = useState<'send' | 'record' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const confirmed = state.status === 'confirmed'
  const waiting = state.status === 'pending'
  const badge = confirmed ? `確認済み ${date(state.confirmedAt)}（${source(state.via)}）`
    : state.expired ? '確認リンクの期限切れ'
    : waiting ? `返事待ち（${mail(state.sendStatus)}）` : '未依頼'
  const send = () => { setAsk(null); setError(null); startTransition(async () => {
    const r = await sendCustomerConfirmation(dealId)
    setLink(r.link); setError(r.error)
    if (r.sent) toast(`${r.to} 宛てのメール送信を受け付けました`)
    router.refresh()
  }) }
  const record = () => { setAsk(null); setError(null); startTransition(async () => {
    const r = await recordCustomerConfirmed(dealId)
    if (r.error) { setError(r.error); return }
    setLink(null)
    toast('確認済みとして記録しました'); router.refresh()
  }) }

  return <section aria-label="顧客の確認" id="customer-confirm" tabIndex={-1} className="ux-confirm">
    <div><h3>顧客に仕様と数量を確認</h3><b>{badge}</b></div>
    {state.status !== 'none' && <p>対象の担当者　{state.contactName || '担当者未登録'}{state.contactEmail && ` <${state.contactEmail}>`}</p>}
    {waiting && <p>{state.expired ? '期限切れのため、このリンクからは確認できません。'
      : state.sendStatus === 'accepted' ? 'メールの到着は未確認です。顧客がリンクで回答すると確認済みに変わります。'
      : 'リンクをすでに共有したか確認してください。再発行すると前の未回答リンクは使えなくなります。'}</p>}
    {!readOnly && <div className="ux-choice">
      <div>
        <h4>{confirmed ? '変更内容を再確認したい' : waiting ? '改めて依頼したい' : 'これから確認を依頼する'}</h4>
        <p>明細PDFと回答用リンクを送ります。送信だけでは確認済みになりません。</p>
        <button type="button" disabled={pending || !canRequest} className={waiting || confirmed ? 'ux-secondary' : 'ux-primary'} onClick={() => setAsk('send')}>
          {state.status === 'none' ? '確認メールを送る' : '送り直す'}
        </button>
      </div>
      {!confirmed && <div>
        <h4>すでに電話などで確認した</h4>
        <p>メールは送りません。{waiting ? '前回の依頼内容' : '現在の商品内容'}を営業が確認済みとして履歴に残します。</p>
        <button type="button" disabled={pending || (!waiting && !canRequest)} className="ux-secondary" onClick={() => setAsk('record')}>確認済みとして記録</button>
      </div>}
    </div>}
    {pending && <p role="status">処理中です。完了までお待ちください。</p>}
    {error && <p role="alert">{error}</p>}
    {link && !confirmed && <p>確認ページ　<a href={link} target="_blank" rel="noreferrer">{link}</a>{' '}
      <button type="button" className="ux-secondary" onClick={() => copyLink(link, toast)}>コピー</button></p>}
    <ConfirmationHistory history={state.history} />
    {ask && <WorkDialog title={ask === 'send' ? '確認メールを送る' : '確認済みとして記録'} closeLabel="確認画面を閉じる" close={() => setAsk(null)}>
      <div className="ux-prompt">
        <p>{ask === 'send' ? '案件の担当者へ明細PDFと確認ページのリンクを送ります。' : '顧客からこの内容で進めてよいと返答がありましたか？'}</p>
        <p>{ask === 'record' ? `メールは送りません。${waiting ? '依頼時点' : '現在'}の内容で、確認済みとして記録します。`
          : waiting ? '前の未回答リンクは使えなくなります。送信後は新しいリンクからの回答を待ちます。' : '顧客の回答後に確認済みとなります。'}</p>
        <div className="ux-actions">
          <button type="button" className="ux-secondary" onClick={() => setAsk(null)}>やめる</button>
          <button type="button" className="ux-primary" onClick={ask === 'send' ? send : record}>{ask === 'send' ? '送る' : '記録する'}</button>
        </div>
      </div>
    </WorkDialog>}
  </section>
}
