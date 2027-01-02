'use client'

import { quantityText, specDetails } from '@/lib/process/package-spec'
import type { ConfirmationItem } from '@/lib/pdf/customer-confirmation'
import { copyLink } from '@/lib/process/copy-link'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { recordCustomerConfirmed, sendCustomerConfirmation, type ConfirmationEvent, type ConfirmationState } from '@/lib/actions/customer-confirmation'
import { WorkDialog } from '@/components/ui/work-dialog'
import { WorkDetails } from './task-checklist'
import { useUi } from '@/components/ui/ui-store'

const date = (iso: string | null) => iso && Number.isFinite(Date.parse(iso))
  ? new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '日時の記録なし'
const source = (via: ConfirmationEvent['via']) => via === 'staff' ? '営業が記録' : via === 'link' ? '顧客がリンクで確認' : '確認方法の記録なし'
const mail = (status: ConfirmationEvent['sendStatus']) => status === 'accepted' ? 'メール送信受付'
  : status === 'rejected' ? 'メール送信失敗' : status === 'unknown' ? '送信結果不明' : 'メール受付の記録なし'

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

export function CustomerConfirmPanel({ dealId, state, items, canRequest, readOnly }: {
  items: Array<ConfirmationItem & { id:string }>
  dealId: string; state: ConfirmationState; canRequest: boolean; readOnly?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [ask, setAsk] = useState<'send' | 'record' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const [requestId,setRequestId]=useState('')
  const [reviewKey,setReviewKey]=useState('')
  const [basis,setBasis]=useState('')
  const open = (action:'send'|'record')=>{
    if(!state.reviewKey)return
    setRequestId(crypto.randomUUID());setReviewKey(state.reviewKey)
    setBasis('');setAsk(action)
  }
  const preview = canRequest && <ul aria-label="現在の商品と見積数量" className="case-quantities">
    {items.map(item => <li key={item.id}>
      <strong>{item.name}{item.variant_label&&item.variant_label!=='標準'?' ／ '+item.variant_label:''}</strong>
      {item.specification&&<details><summary>仕様の内訳</summary>{specDetails(item.specification).map((s,i)=><p key={i}>{s}</p>)}</details>}
      <span>見積数量　{item.quantities.map(q => quantityText(q,item.quantity_unit)).join(' / ')}</span>
    </li>)}
  </ul>
  const confirmed = state.current
  const waiting = state.status === 'pending' && !state.stale
  const badge = state.stale?'の再確認が必要です':confirmed ? `確認済み ${date(state.confirmedAt)}（${source(state.via)}）`
    : state.expired ? '確認リンクの期限切れ'
    : waiting ? `${mail(state.sendStatus)}${state.sentAt ? '　' + date(state.sentAt) : ''}` : '未依頼'
  const send = () => { setAsk(null); setError(null); startTransition(async () => {
    const r = await sendCustomerConfirmation(dealId,reviewKey,requestId)
    setLink(r.link); setError(r.error)
    if (r.sent) toast(`${r.to} 宛てのメール送信を受け付けました`)
    router.refresh()
  }) }
  const record = () => { setAsk(null); setError(null); startTransition(async () => {
    const r = await recordCustomerConfirmed(dealId,reviewKey,requestId,basis)
    if (r.error) { setError(r.error); return }
    setLink(null)
    toast('確認済みとして記録しました'); router.refresh()
  }) }

  return <section aria-label="顧客の確認" id="customer-confirm" tabIndex={-1} className={confirmed ? 'case-confirmed' : 'ux-confirm'}>
    {state.unavailable&&<div className="ux-callout" role="alert"><p>最新の仕様と履歴を照合できません。再取得してから確認してください。</p>
      <button type="button" className="ux-text-action" onClick={()=>router.refresh()}>再試行</button></div>}
    {state.stale&&<p className="ux-callout" role="status">以前の回答は旧版です。{state.changes.length?state.changes.join('・'):'確認先または版'}が変わりました。最新の内容を顧客に確認してください。</p>}
    <WorkDetails fold={confirmed} title={`商品${badge}`}>
      {!confirmed && <div><h3>{waiting ? '依頼の記録' : '顧客への確認内容'}</h3><b>{badge}</b></div>}
      {state.status !== 'none' && <p>{state.contactName || '担当者未登録'}{state.contactEmail && ` <${state.contactEmail}>`}</p>}
      {waiting && <p>{state.expired ? 'このリンクは期限切れです。回答がなければ再依頼してください。'
        : state.sendStatus === 'accepted' ? 'メールの到着は未確認です。'
        : '確認リンクを共有済みか確認してください。'}</p>}
      {(state.status === 'none'||state.stale) && canRequest && (items.length === 1 ? preview :
        <details className="case-extra"><summary>商品と見積数量（{items.length}商品）</summary>{preview}</details>)}
      {!readOnly && (state.status === 'none'||state.stale) && <div className="case-choice">
        <p>明細PDFと回答リンクを送ります。顧客が回答すると確認済みになります。</p>
        <button type="button" disabled={pending || !canRequest} className="ux-primary" onClick={() => open('send')}>確認メールを送る</button>
      </div>}
      {!readOnly && !confirmed && !state.expired && !(state.stale&&state.status==='pending') && <details className="case-extra">
        <summary>電話などで確認済みの場合</summary>
        <div className="case-choice">
          <p>メールは送りません。{waiting ? '前回の依頼内容' : '現在の商品内容'}への回答を営業が記録します。</p>
          <button type="button" disabled={pending || !canRequest} className="ux-secondary" onClick={() => open('record')}>確認済みとして記録</button>
        </div>
      </details>}
      {!readOnly && !state.stale && state.status !== 'none' && <details className="case-extra">
        <summary>確認メールを再依頼する場合</summary>
        <div className="case-choice">
          <p>{waiting ? '再発行すると前の未回答リンクは使えなくなります。' : '変更内容をもう一度確認するときに送ります。'}</p>
          <button type="button" disabled={pending || !canRequest} className="ux-secondary" onClick={() => open('send')}>送り直す</button>
        </div>
      </details>}
      {state.evidence&&<p>記録の根拠　{state.evidence}</p>}
      {!!state.history.length && <ConfirmationHistory history={state.history} />}
    </WorkDetails>
    {pending && <p role="status">処理中です。完了までお待ちください。</p>}
    {error && <p role="alert">{error}</p>}
    {link && !confirmed && <p>確認ページ　<a href={link} target="_blank" rel="noreferrer">{link}</a>{' '}
      <button type="button" className="ux-secondary" onClick={() => copyLink(link, toast)}>コピー</button></p>}
    {ask && <WorkDialog title={ask === 'send' ? '確認メールを送る' : '確認済みとして記録'} closeLabel="確認画面を閉じる" close={() => setAsk(null)}>
      <div className="ux-prompt">
        <p>{ask === 'send' ? '案件の担当者へ明細PDFと確認ページのリンクを送ります。' : '顧客からこの内容で進めてよいと返答がありましたか？'}</p>
        <p>{ask === 'record' ? `メールは送りません。${waiting ? '依頼時点' : '現在'}の内容で、確認済みとして記録します。`
          : waiting ? '前の未回答リンクは使えなくなります。送信後は新しいリンクからの回答を待ちます。' : '顧客の回答後に確認済みとなります。'}</p>
        {state.revision&&<p>確認版　{state.revision.slice(0,8)}</p>}
        {ask==='send'&&<p>送付先　{state.recipient||'未登録・リンクの発行のみ'}</p>}
        {preview}
        {ask==='record'&&<label>確認方法と回答の根拠<input className="spec-input" value={basis} maxLength={600}
          placeholder="確認日時・相手・回答内容を記録" onChange={e=>setBasis(e.target.value)}/></label>}
        {reviewKey!==state.reviewKey&&<p role="alert">内容が更新されました。閉じて再確認してください。</p>}
        <div className="ux-actions">
          <button type="button" className="ux-secondary" onClick={() => setAsk(null)}>やめる</button>
          <button type="button" className="ux-primary" disabled={!reviewKey||reviewKey!==state.reviewKey||(ask==='record'&&!basis.trim())} onClick={ask === 'send' ? send : record}>{ask === 'send' ? '送る' : '記録する'}</button>
        </div>
      </div>
    </WorkDialog>}
  </section>
}
