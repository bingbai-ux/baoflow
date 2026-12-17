import { headers } from 'next/headers'
import { FactoryOrderFrame } from '@/components/external/factory-language'

export default async function FactoryOrderLayout({ children, params }: {
  children: React.ReactNode
  params: Promise<{id: string}>
}) {
  const { id } = await params
  const zh = /^zh(?:[-,;]|$)/i.test((await headers()).get('accept-language') || '')
  return (
    <FactoryOrderFrame key={id} initialLanguage={zh ? 'zh-CN' : 'ja'} orderId={id}>
      {children}
    </FactoryOrderFrame>
  )
}
