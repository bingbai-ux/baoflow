'use client'

import { useRef, useState } from 'react'
import { Copy, Link as LinkIcon } from 'lucide-react'
import {
  createClientInvitation,
  createFactoryInvitation,
  createPartnerInvitation,
} from '@/lib/actions/external-forms'
import { WorkDialog } from '@/components/ui/work-dialog'

const labels = {
  client: '取引先',
  factory: '工場',
  shipping: '発送業者',
  logistics: '物流会社',
} as const
type Kind = keyof typeof labels

/** 相手が新しい会社の情報を入力するフォーム。既存の会社へのログイン招待とは別。 */
export function InviteButton({ kind }: {kind: Kind}) {
  // Only this submission owns the close lock. A page refresh can outlive
  // the action and must not keep the already displayed result modal locked.
  const [pending, setPending] = useState(false)
  const submitting = useRef(false)
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const name = labels[kind]
  const close = () => {
    if (submitting.current) return
    setOpen(false)
    setUrl('')
    setError('')
    setCopied(false)
  }
  const generate = async () => {
    if (submitting.current || url) return
    submitting.current = true
    setPending(true)
    setError('')
    try {
      const result = kind === 'client' ? await createClientInvitation()
        : kind === 'factory' ? await createFactoryInvitation() : await createPartnerInvitation(kind)
      if (!result.token || result.error) {
        setError(result.error || 'リンクを発行できませんでした。')
        return
      }
      setUrl(`${window.location.origin}/external/${result.token}`)
    } catch {
      setError('発行結果を確認できません。再発行の前に運営へご確認ください。')
    } finally {
      submitting.current = false
      setPending(false)
    }
  }
  const copy = async () => {
    setError('')
    setCopied(false)
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setError('コピーできませんでした。リンク欄を選択してコピーしてください。')
    }
  }

  return <>
    <button type="button" className="ux-secondary" onClick={() => setOpen(true)}>
      <LinkIcon aria-hidden="true" size={15}/>{kind === 'client' ? '相手に登録を依頼' : name + 'の登録フォーム'}
    </button>
    {open && <WorkDialog title={name + '情報の登録を依頼'} close={close} busy={pending}>
      <div className="hub-form">
        {!url ? <>
          <p>新しい{name}に会社情報を入力してもらうためのリンクを発行します。メールは送られません。</p>
          <p>登録済みの{name}にログインしてもらう場合は、該当する会社の詳細から「ログイン招待」を選んでください。</p>
          <div className="ux-actions">
            <button type="button" className="ux-secondary" disabled={pending} onClick={close}>やめる</button>
            <button type="button" className="ux-primary" disabled={pending} onClick={generate}>{pending ? '発行中…' : '登録用リンクを発行'}</button>
          </div>
        </> : <>
          <p>有効期限は7日間です。下のリンクをコピーし、登録を依頼する相手に渡してください。</p>
          <label>登録用リンク<input value={url} readOnly onFocus={e=>e.currentTarget.select()}/></label>
          <div className="ux-actions">
            <button type="button" className="ux-secondary" onClick={close}>閉じる</button>
            <button type="button" className="ux-primary" onClick={copy}><Copy size={15} aria-hidden="true"/>リンクをコピー</button>
          </div>
          {copied && <p role="status">リンクをコピーしました。</p>}
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
    </WorkDialog>}
  </>
}
