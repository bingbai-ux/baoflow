'use client'

import { useState, useTransition } from 'react'
import { agreeByCustomer } from '@/lib/actions/order-agreement'

// Cross the public / private boundary with a document navigation. A client
// transition can prefetch the login redirect and send the link token as referrer.
export function PaymentPortalLink({confirmed=false}:{confirmed?:boolean}) {
  // eslint-disable-next-line @next/next/no-html-link-for-pages -- referrerPolicy requires native navigation
  return <a href="/portal/documents" referrerPolicy="no-referrer" className={confirmed?'font-bold underline':'underline'}>
    {confirmed?'顧客ポータルで支払条件を確認':'顧客ポータル'}
  </a>
}

export function AgreeButton({ token, portal, agreed=false }: { token: string; portal:boolean; agreed?:boolean }) {
  const [pending, startTransition] = useTransition()
  const [done, setDone] = useState(false)
  const [notice,setNotice] = useState<string>()
  const [error, setError] = useState<string | null>(null)
  if (done || agreed) return <p role="status" className="rounded-[16px] bg-[#D7EFFF] p-4 text-[14px] font-bold text-[#33566F]">{agreed?'ご契約成立済みです。':'ご発注を承りました。ご契約成立です。'}
    <span className="mt-1 block text-[13px] font-normal">{portal
      ? <>次は<PaymentPortalLink confirmed />してください。</>
      : '請求書の振込先とお支払期限をご確認ください。'}</span>
    {notice && <span className="mt-2 block text-[13px] font-normal">{notice}</span>}
  </p>
  return (
    <div>
      {error && <p role="alert" className="mb-3 rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[13px] text-[#B03616]">{error}</p>}
      <button type="button" disabled={pending} onClick={() => { setError(null); startTransition(async () => { const r = await agreeByCustomer(token); if (r.success) { setNotice(r.notice); setDone(true) } else setError(r.error || '記録できませんでした') }) }}
        className="min-h-[48px] w-full rounded-full bg-[#E9F056] px-6 text-[15px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-60 sm:w-auto">{pending ? '送信しています…' : 'この内容で発注する'}</button>
      <p className="mt-2 text-[12.5px] text-[#84787D]">ボタンを押した時点でご契約成立となります。</p>
    </div>
  )
}
