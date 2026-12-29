import type { Metadata } from 'next'
import localFont from 'next/font/local'
import '@/styles/globals.css'
import '@/styles/workspace.css'
import '@/styles/task-guidance.css'

// F&C Design System: 英数 = Manrope / かなカナ漢字 = M PLUS 2(指定順で自動振り分け)
const manrope = localFont({
  src: '../../public/fonts/Manrope-Variable.woff2',
  weight: '200 800',
  variable: '--font-manrope',
  display: 'swap',
})

export const metadata: Metadata = {
  title: 'BAO Connect',
  description: 'パッケージ受発注管理プラットフォーム',
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="ja" className={`${manrope.variable}`}>
      <head>
        <link rel="preload" href="/fonts/MPLUS2-UI.woff2" as="font" type="font/woff2" crossOrigin="anonymous" media="(max-width: 767px)" />
        <link rel="preload" href="/fonts/MPLUS2-Variable.woff2" as="font" type="font/woff2" crossOrigin="anonymous" media="(min-width: 768px)" />
      </head>
      <body className="bg-[#EFEFEA] text-[#351E28] font-body">
        {children}
      </body>
    </html>
  )
}
