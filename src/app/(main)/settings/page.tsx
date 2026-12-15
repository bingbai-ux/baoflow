import { createClient } from '@/lib/supabase/server'
import Link from 'next/link'
import { Building2, Package, Sparkles, ChevronRight } from 'lucide-react'
import { redirect } from 'next/navigation'
import { getSettings } from '@/lib/actions/settings'
import { listExternalForms } from '@/lib/actions/external-forms'
import { SettingsForm } from '@/components/settings/settings-form'
import { InviteLinksSection } from '@/components/settings/invite-links-section'

export default async function SettingsPage() {
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const [{ data: profile }, settings, { forms: inviteForms }] = await Promise.all([
    supabase
      .from('profiles')
      .select('display_name, email, role')
      .eq('id', user.id)
      .single(),
    getSettings(),
    listExternalForms(),
  ])

  if (!settings) throw new Error('基本設定を読み込めません。再読込してください。')
  const initial = {
    default_exchange_rate: settings.default_exchange_rate,
    default_tax_rate: settings.default_tax_rate,
    default_cost_ratio: settings.default_cost_ratio,
    default_china_freight_rate_yuan_per_kg:
      settings.default_china_freight_rate_yuan_per_kg,
    default_yuan_to_usd_rate: settings.default_yuan_to_usd_rate,
    default_pantone_color_fee_yuan:
      settings.default_pantone_color_fee_yuan,
    company_info_phase1: settings?.company_info_phase1 || null,
    bank_accounts_phase1: settings?.bank_accounts_phase1 || null,
    default_shipping_address: settings?.default_shipping_address || null,
    // Sprint 9: 帳票定型文
    quote_default_text: settings?.quote_default_text || '',
    invoice_default_text: settings?.invoice_default_text || '',
    delivery_note_default_text: settings?.delivery_note_default_text || '',
    rfq_default_text: settings?.rfq_default_text || '',
  }

  return (
    <>
      <div className="py-[18px]">
        <h1 className="font-display text-[24px] font-semibold text-[#351E28]">設定</h1>
        <p className="text-[12px] text-[#84787D] font-body mt-1">
          見積の初期値とプロフィールを変更できます。請求書の振込先は「発行元の会社」で設定します。
        </p>
      </div>

      <div className="setup-links">
        <Link href="/settings/companies"><Building2/><span>発行元の会社<small>請求書の名義・口座・印影</small></span><ChevronRight/></Link>
        <Link href="/settings/product-master"><Package/><span>商品マスター<small>選択肢・カタログ取込</small></span><ChevronRight/></Link>
        <Link href="/settings/ai"><Sparkles/><span>AIの使い分け<small>返信の下書き・読み取り</small></span><ChevronRight/></Link>
      </div>

      <SettingsForm
        initial={initial}
        profile={{
          display_name: profile?.display_name || null,
          email: profile?.email || user.email || null,
          role: profile?.role || null,
        }}
      />
      <details className="mt-5 rounded-[16px] border border-[#E2E1DA] bg-white"><summary className="min-h-[44px] flex items-center px-4 text-[13px] font-bold cursor-pointer">取引先の登録リンクを管理</summary><div className="p-4"><InviteLinksSection forms={inviteForms} /></div></details>
    </>
  )
}
