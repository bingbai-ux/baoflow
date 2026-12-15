'use client'

import { useRef, useState, useTransition } from 'react'
import { WorkDialog } from '@/components/ui/work-dialog'
import { Copy, KeyRound } from 'lucide-react'
import { createAccountInvitation, findAccountInvitation } from '@/lib/actions/account-invites'
import { accountInviteScope, normalizeAccountInviteEmail } from '@/lib/utils/account-invites'

interface Props {
  portalRole: 'client' | 'logistics' | 'factory'
  clientId?: string
  partnerId?: string
  factoryId?: string
  orgLabel: string
}

export function AccountInviteButton({ portalRole, clientId, partnerId, factoryId, orgLabel }: Props) {
  // ダイアログ表示中の結果はダイアログ内で伝える。背景の通知は読めない。
  const [feedback, setFeedback] = useState<{text:string; warn:boolean} | null>(null)
  const report = (text:string, warn = false) => setFeedback({text,warn})
  const [pending, startTransition] = useTransition()
  const [url, setUrl] = useState('')
  const [open, setOpen] = useState(false)
  const [email, setEmail] = useState('')
  const busy = useRef(false)
  const scope = `${portalRole}:${clientId || ''}:${partnerId || ''}:${factoryId || ''}`
  const currentScope = useRef(scope)
  currentScope.current = scope
  const [linkScope, setLinkScope] = useState(scope)
  const visibleUrl = linkScope === scope ? url : ''
  const recipient = normalizeAccountInviteEmail(email)

  const load = (existing: boolean, copy = false) => {
    if (busy.current || !recipient || (!existing && visibleUrl)) return
    setFeedback(null)
    busy.current = true
    const requestedScope = scope
    startTransition(async () => {
      try {
        const r = await (existing ? findAccountInvitation : createAccountInvitation)({
          portal_role: portalRole, recipient_email: recipient,
          client_id: clientId || null, partner_id: partnerId || null,
          factory_id: factoryId || null, label: orgLabel,
        })
        if (currentScope.current !== requestedScope) return
        if (!r.token || r.error) { setUrl(''); report(r.error || '招待の確認に失敗しました', true); return }
        setEmail(recipient)
        const nextUrl = `${window.location.origin}/account-invite/${r.token}`
        setLinkScope(requestedScope)
        setUrl(nextUrl)
        if (copy) {
          try { await navigator.clipboard.writeText(nextUrl); report('コピーしました') }
          catch { report('コピーに失敗しました。リンク欄からコピーしてください', true) }
        } else report(existing ? '既存の有効な招待リンクを再表示しました' : '指定したメールアドレス専用の招待リンクを生成しました')
      } catch { setUrl(''); report('招待の確認に失敗しました', true) }
      finally { busy.current = false }
    })
  }
  const generate = (e: React.FormEvent) => { e.preventDefault(); load(false) }
  const close = () => { if (!busy.current) { setOpen(false); setUrl(''); setEmail('') } }

  return (
    <>
      <button type="button" onClick={() => { setFeedback(null); setLinkScope(scope); setUrl(''); setEmail(''); setOpen(true) }} disabled={pending}
        className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[11px] font-bold px-3 py-1.5 inline-flex items-center gap-1 disabled:opacity-40 hover:brightness-95"
        title={`${orgLabel} のポータルログインを発行`}>
        <KeyRound className="w-3 h-3" /> ログイン招待
      </button>
      {open && linkScope === scope && (
        <WorkDialog title={`ポータルログイン招待 — ${orgLabel}`} close={close} busy={pending} closeLabel="招待画面を閉じる">
          <div className="p-5 break-words">
            <p className="text-[12px] mb-3">{accountInviteScope(portalRole, orgLabel)}</p>
            <p className="text-[11px] text-[#84787D] mb-3">指定したメールアドレスを確認済みのアカウントだけが受け取れます。有効期限7日・1回使い切りです。</p>
            <form onSubmit={generate}>
              <label htmlFor="account-invite-email" className="block text-[12px] mb-1">招待先メールアドレス</label>
              <input id="account-invite-email" type="email" required autoComplete="off" value={email} onChange={(e) => { setFeedback(null); setEmail(e.target.value) }} disabled={pending || !!visibleUrl}
                className="w-full bg-[#EFEFEA] rounded-[12px] px-3 py-2 text-[13px] mb-3" />
              {!visibleUrl && <>
                <button type="button" onClick={() => load(true)} disabled={pending || !recipient} className="w-full min-h-11 border rounded-full text-[12px] mb-2 disabled:opacity-40">既存の有効な招待を再表示</button>
                <button type="submit" disabled={pending || !recipient} className="w-full min-h-11 rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-bold disabled:opacity-40">{pending ? '確認中…' : 'この宛先と権限で招待リンクを生成'}</button>
              </>}
            </form>
            {visibleUrl && <>
              <p className="text-[12px] my-3"><b>{email}</b> にこのリンクを渡してください。メールは自動送信されません。</p>
              <div className="flex items-center gap-2 bg-[#FBFAF6] border border-[#E2E1DA] rounded-[12px] px-3 py-2">
                <input aria-label="生成した招待リンク" value={visibleUrl} readOnly onFocus={(e) => e.currentTarget.select()} className="flex-1 min-w-0 bg-transparent text-[11px]" />
                <button type="button" disabled={pending} onClick={() => load(true, true)} className="text-[11px] min-h-11 px-3 rounded-full inline-flex items-center gap-1 disabled:opacity-40"><Copy className="w-3 h-4" /> コピー</button>
              </div>
            </>}
            {feedback && <p role={feedback.warn ? 'alert' : 'status'} className="mt-3 text-[13px]">{feedback.text}</p>}
          </div>
        </WorkDialog>
      )}
    </>
  )
}
