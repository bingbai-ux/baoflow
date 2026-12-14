// Sprint 8-2 (§0.5-2): 外部公開フォーム用レイアウト。
// 認証なし・サイドバーなし。社内と同じF&Cトークンを使う。

import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: '(bao) — フォーム',
  description: 'パッケージ製作のための情報をお伺いします',
  robots: { index: false, follow: false },
}

export default function ExternalLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="external-work">
      <a href="#external-content" className="sr-only focus:not-sr-only">本文へ移動</a>
      <header><span className="login-mark">B</span>BAO Connect</header>
      <main id="external-content">{children}</main>
      <footer>BAO Connect</footer>
    </div>
  )
}
