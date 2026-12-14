'use client'

// Sprint 11: 外部関係者 (クライアント / 工場 / 物流パートナー) 共通のログイン画面。
// アカウントは BAO が発行する (自己サインアップは無し)。

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'

interface Props {
  title: string
  subtitle: string
  redirectTo: string
  deliveryPath?: string
  emailLabel?: string
  passwordLabel?: string
  buttonLabel?: string
  footnote?: string
}

export function PortalLogin({
  title,
  subtitle,
  redirectTo,
  deliveryPath,
  emailLabel = 'メールアドレス',
  passwordLabel = 'パスワード',
  buttonLabel = 'ログイン',
  footnote = 'アカウントは BAO Connect の運営が発行します。ログインできない場合は担当者にご連絡ください。',
}: Props) {
  const router = useRouter()
  const [destination,setDestination] = useState(redirectTo)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setLoading(true)
    const supabase = createClient()
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) {
      setError(error.message)
      setLoading(false)
      return
    }
    router.push(destination)
    router.refresh()
  }

  return (
    <div className="partner-login min-h-screen flex items-center justify-center px-4 py-6">
      <div className="w-full max-w-[400px]">
        <div className="flex items-center justify-center gap-2 mb-5 text-xl font-semibold">
          <span className="login-mark">B</span>BAO Connect
        </div>
        <div className="bg-white rounded-[16px] border p-8" style={{ borderColor: '#E2E1DA' }}>
          <div className="text-center mb-6">
            <h1 className="text-[18px] font-bold font-display text-[#351E28]">{title}</h1>
            <p className="text-[12px] text-[#84787D] font-body mt-1">{subtitle}</p>
          </div>
          <form onSubmit={handleLogin} className="flex flex-col gap-4">
            {deliveryPath && <fieldset className="partner-choice" disabled={loading}>
              <legend className="sr-only">ログイン後の作業</legend>
              {[[deliveryPath,'配送業者','配送・検査'],['/logistics','倉庫','入庫・出荷']].map(([path,label,detail]) =>
                <label key={path}>
                  <input type="radio" name="work" value={path} checked={destination===path} onChange={() => setDestination(path)}/>
                  <span>{label}<small>{detail}</small></span>
                </label>
              )}
            </fieldset>}
            <div>
              <label className="block text-[12px] text-[#84787D] font-body mb-[6px]" htmlFor="portal-email">{emailLabel}</label>
              <input
                type="email"
                id="portal-email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="w-full bg-[#EFEFEA] rounded-[12px] px-[14px] py-[10px] text-[13px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#E2E1DA]"
                placeholder="email@example.com"
              />
            </div>
            <div>
              <label className="block text-[12px] text-[#84787D] font-body mb-[6px]" htmlFor="portal-password">{passwordLabel}</label>
              <input
                type="password"
                id="portal-password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="w-full bg-[#EFEFEA] rounded-[12px] px-[14px] py-[10px] text-[13px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#E2E1DA]"
                placeholder="••••••••"
              />
            </div>
            {error && (
              <div role="alert" className="text-[12px] py-2 px-3 rounded-[12px] bg-[#FFD8C2] text-[#B03616] font-body">
                {error}
              </div>
            )}
            <button
              type="submit"
              disabled={loading}
              className="w-full min-h-[44px] bg-[#E9F056] text-[#666C14] rounded-full px-4 py-[10px] text-[13px] font-extrabold font-body hover:brightness-95 disabled:opacity-50"
            >
              {loading ? '…' : buttonLabel}
            </button>
          </form>
          <p className="text-center mt-4">
            <a href="/forgot-password" className="text-[11.5px] text-[#84787D] underline">
              {redirectTo === '/factory' ? '忘记密码？' : 'パスワードを忘れた方はこちら'} / Forgot password
            </a>
          </p>
        </div>
        <p className="text-[10.5px] text-[#84787D] font-body text-center mt-4 leading-relaxed">{footnote}</p>
      </div>
    </div>
  )
}
