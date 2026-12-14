'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'

export default function LoginPage() {
  const router = useRouter()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setLoading(true)

    const supabase = createClient()

    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    })

    if (error) {
      setError(error.message)
      setLoading(false)
      return
    }

    router.push('/')
    router.refresh()
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4 bg-[#EFEFEA]">
      <div className="w-full max-w-[380px] bg-white rounded-[16px] border border-[rgba(53,30,40,0.06)] p-8">
        {/* Logo */}
        <div className="text-center mb-7">
          <h1 className="flex items-center justify-center gap-2 mb-2 text-xl font-semibold">
            <span className="login-mark">B</span>BAO Connect
          </h1>
          <p className="text-[13px] text-[#84787D] font-body">
            包装資材の受発注管理　運営ログイン
          </p>
        </div>

        {/* Form */}
        <form onSubmit={handleLogin} className="flex flex-col gap-4">
          {/* Email */}
          <div>
            <label htmlFor="staff-email" className="block text-[12px] text-[#84787D] font-body mb-[6px]">
              メールアドレス
            </label>
            <input
              type="email"
              id="staff-email" autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="w-full bg-[#EFEFEA] rounded-[12px] px-[14px] py-[10px] text-[13px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#E2E1DA] transition-all"
              placeholder="email@example.com"
            />
          </div>

          {/* Password */}
          <div>
            <label htmlFor="staff-password" className="block text-[12px] text-[#84787D] font-body mb-[6px]">
              パスワード
            </label>
            <input
              type="password"
              id="staff-password" autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="w-full bg-[#EFEFEA] rounded-[12px] px-[14px] py-[10px] text-[13px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#E2E1DA] transition-all"
              placeholder="••••••••"
            />
          </div>

          {/* Error Message */}
          {error && (
            <div role="alert" className="text-[12px] py-2 px-3 rounded-[12px] bg-[#FFD8C2] text-[#B03616] font-body">
              {error}
            </div>
          )}

          {/* Submit Button */}
          <button
            type="submit"
            disabled={loading}
            className="w-full min-h-[44px] bg-[#E9F056] text-[#666C14] rounded-full px-4 py-[10px] text-[13px] font-extrabold font-body hover:brightness-95 disabled:opacity-50 transition-all cursor-pointer"
          >
            {loading ? 'ログイン中...' : 'ログイン'}
          </button>
        </form>
        <p className="text-center mt-4">
          <a href="/forgot-password" className="text-[11.5px] text-[#84787D] underline">
            パスワードを忘れた方はこちら
          </a>
        </p>
        <details className="login-links">
          <summary>お客様・お取引先のログイン</summary>
          <a href="/portal/login">お客様</a>
          <a href="/factory/login">工場 / 工厂登录</a>
          <a href="/logistics/login?task=delivery">配送業者</a>
          <a href="/logistics/login">倉庫</a>
        </details>
      </div>
    </div>
  )
}
