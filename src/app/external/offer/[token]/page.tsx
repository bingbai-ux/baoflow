import { loadOffer } from '@/lib/actions/price-offer'
import { offerNumber, taxLabel } from '@/lib/process/offer-format'
import { OfferDecision, OfferDecisionResult } from '@/components/external/offer-decision'

// 再設計 工程4: 顧客がお見積を確認して「承認」か「変更を依頼」を選ぶページ（ログイン不要）。
// 開いただけでは何も記録しない。

export const dynamic = 'force-dynamic'
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' }) : ''
const warn = 'rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-4 text-[14px] text-[#B03616]'

export default async function OfferPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const o = await loadOffer(token)
  if (o.status === 'cancelled' || o.status === 'expired') {
    return <div className="space-y-3">
      <h1 className="text-[21px] font-extrabold">お見積のリンクは無効です</h1>
      {o.status === 'cancelled' && <p role="status" className={warn}>このお見積は取り消されました。新しいメールをご確認ください。</p>}
      {o.status === 'expired' && <p role="status" className={warn}>このお見積は有効期限が切れました。担当者へご連絡ください。</p>}
    </div>
  }
  if (o.status!=='sent' && o.status!=='approved' && o.status!=='returned' && o.status!=='missing') {
    return <p role="alert" className={warn}>回答状況を確認できません。ページを開き直してください。</p>
  }
  const s = o.snapshot
  return (
    <div>
      {!s || o.status === 'missing' ? (
        <div className="rounded-[16px] border border-[#E2E1DA] bg-white p-6"><h1 className="text-[21px] font-extrabold">ページが見つかりません</h1><p className="mt-2 text-[14px]">リンクが正しいかご確認ください。</p></div>
      ) : (
        <>
          <h1 className="text-[21px] font-extrabold">お見積書（第{s.round}回）</h1>
          <p className="mt-1 text-[14px]">{s.client_name} 様 ／ {s.deal_name}{s.brand ? `（${s.brand}）` : ''}</p>
          <p className="text-[12.5px] text-[#84787D] tabular-nums">番号 {offerNumber(s)} ・ 発行日 {day(o.createdAt)} ・ 有効期限 {day(o.expiresAt)} ・ 消費税 {taxLabel(s.tax_rate)}</p>
          {o.status === 'sent' ? <OfferDecision token={token} items={s.items} taxRate={s.tax_rate} /> : (
            <OfferDecisionResult items={s.items} taxRate={s.tax_rate} saved={o.choices}
              decision={o.status==='approved'?'approve':'return'}/>
          )}
        </>
      )}
    </div>
  )
}
