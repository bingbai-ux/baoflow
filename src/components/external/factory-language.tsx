'use client'

import { useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { PortalShell } from '@/components/external/portal-shell'
import { FactoryLanguageContext, factoryText, useFactoryText, type FactoryLanguage } from '@/lib/hooks/use-factory-text'

export function FactoryOrderFrame({ initialLanguage, orderId, children }: {
  initialLanguage: FactoryLanguage
  orderId: string
  children: ReactNode
}) {
  const [language, setLanguage] = useState(initialLanguage)
  const shipping = usePathname().endsWith('/shipping')
  const zh = language === 'zh-CN'
  const t = factoryText(language)
  const order = '/factory/orders/' + orderId
  return (
    <FactoryLanguageContext.Provider value={language}>
      <PortalShell title={t('工場発注', '工厂订单')} loginPath="/factory/login" userLabel={null} factoryLanguage={language}>
        <div lang={language} className="factory-order-work">
          <nav aria-label={t('発注の移動', '订单导航')}>
            <Link href={shipping ? order : '/factory?view=orders'}>
              ← {shipping ? t('注文へ戻る', '返回订单详情') : t('発注一覧へ戻る', '返回订单列表')}
            </Link>
            <button type="button" lang={zh ? 'ja' : 'zh-CN'} onClick={() => setLanguage(zh ? 'ja' : 'zh-CN')}>
              {zh ? '日本語' : '简体中文'}
            </button>
          </nav>
          <h1 className="sr-only">{shipping ? t('工場発送', '工厂发货') : t('工場発注・製造・QC', '订单、生产与质检')}</h1>
          {children}
          <footer>
            {shipping
              ? <Link href="/factory?view=orders">{t('発注一覧へ戻る', '返回订单列表')}</Link>
              : <Link href={order + '/shipping'}>{t('中国物流拠点への発送を確認', '确认发往中国物流中心的货件')} →</Link>}
          </footer>
        </div>
      </PortalShell>
    </FactoryLanguageContext.Provider>
  )
}

export function FactoryText({ ja, zh }: {ja: string; zh: string}) {
  return useFactoryText()(ja, zh)
}

export function RetryFactoryRead() {
  const router = useRouter()
  const [pending, start] = useTransition()
  const t = useFactoryText()
  return <button type="button" className="ux-text-action min-h-11" disabled={pending}
    onClick={() => start(() => router.refresh())}>
    {pending ? t('読み込み中…', '正在加载…') : t('再読み込み', '重新加载')}
  </button>
}
