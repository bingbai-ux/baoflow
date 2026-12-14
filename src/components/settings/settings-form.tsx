'use client'

import { useState, useTransition } from 'react'
import { RefreshCw, Plus, Trash2 } from 'lucide-react'
import { updateSettings, fetchAndUpdateExchangeRate } from '@/lib/actions/settings'
import type { CompanyInfoPhase1, BankAccountPhase1 } from '@/lib/types'

interface SettingsFormProps {
  initial: {
    default_exchange_rate: number | null
    default_tax_rate: number | null
    default_cost_ratio: number | null
    default_china_freight_rate_yuan_per_kg: number | null
    default_yuan_to_usd_rate: number | null
    default_pantone_color_fee_yuan: number | null
    company_info_phase1: CompanyInfoPhase1 | null
    bank_accounts_phase1: BankAccountPhase1[] | null
    default_shipping_address: string | null
    // Sprint 9: 帳票定型文
    quote_default_text: string
    invoice_default_text: string
    delivery_note_default_text: string
    rfq_default_text: string
  }
  profile: {
    display_name: string | null
    email: string | null
    role: string | null
  }
}

export function SettingsForm({ initial, profile }: SettingsFormProps) {
  const [isPending, startTransition] = useTransition()
  const [isFetching, startFetch] = useTransition()
  const [pane, setPane] = useState(0)
  const [changed, setChanged] = useState<number[]>([])
  const markChanged = () => setChanged(list => list.includes(pane) ? list : [...list, pane])
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const [exchangeRate, setExchangeRate] = useState(String(initial.default_exchange_rate ?? ''))
  const [taxRate, setTaxRate] = useState(String(initial.default_tax_rate ?? ''))
  const [costRatio, setCostRatio] = useState(String(initial.default_cost_ratio ?? ''))
  const [yuanRate, setYuanRate] = useState(String(initial.default_yuan_to_usd_rate ?? ''))
  const [freightRate, setFreightRate] = useState(String(initial.default_china_freight_rate_yuan_per_kg ?? ''))
  const [pantoneFee, setPantoneFee] = useState(String(initial.default_pantone_color_fee_yuan ?? ''))

  const [company, setCompany] = useState<CompanyInfoPhase1>(
    initial.company_info_phase1 || {}
  )
  const [banks, setBanks] = useState<BankAccountPhase1[]>(
    initial.bank_accounts_phase1 || []
  )
  const [shippingAddress, setShippingAddress] = useState(
    initial.default_shipping_address || ''
  )
  // Sprint 9: 帳票定型文 (4 種)
  const [quoteText, setQuoteText] = useState(initial.quote_default_text || '')
  const [invoiceText, setInvoiceText] = useState(initial.invoice_default_text || '')
  const [deliveryText, setDeliveryText] = useState(initial.delivery_note_default_text || '')
  const [rfqText, setRfqText] = useState(initial.rfq_default_text || '')

  const handleSave = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setMessage(null)
    if (pane === 4) return
    if (pane === 0) {
      const values = [exchangeRate, taxRate, costRatio, yuanRate, freightRate, pantoneFee]
      if (values.some(v => !v.trim() || !Number.isFinite(Number(v)))) {
        return setMessage({type:'error', text:'未入力または数値でない項目があります。費用がない場合は0を入力してください。'})
      }
      if (Number(exchangeRate) <= 0 || Number(yuanRate) <= 0) return setMessage({type:'error',text:'為替レートは0より大きい数値で入力してください。'})
      if (Number(costRatio) <= 0 || Number(costRatio) > 1) return setMessage({type:'error',text:'掛け率は0より大きく1以下で入力してください。'})
      if ([taxRate,freightRate,pantoneFee].some(v => Number(v) < 0)) return setMessage({type:'error',text:'税率と費用は0以上で入力してください。'})
    }
    if (pane === 1 && banks.some(b => !b.bank_name?.trim())) {
      return setMessage({type:'error',text:'銀行名を入力してください。使わない口座は削除してください。'})
    }
    // 非表示の項目に古い設定や未登録の初期値を書き戻さない。
    const input = pane === 0 ? {
      default_exchange_rate:Number(exchangeRate), default_tax_rate:Number(taxRate), default_cost_ratio:Number(costRatio),
      default_yuan_to_usd_rate:Number(yuanRate), default_china_freight_rate_yuan_per_kg:Number(freightRate),
      default_pantone_color_fee_yuan:Number(pantoneFee),
    } : pane === 1 ? {
      company_info_phase1:company, bank_accounts_phase1:banks,
    } : pane === 2 ? {
      default_shipping_address:shippingAddress.trim() || null,
    } : {
      quote_default_text:quoteText.trim() || null, invoice_default_text:invoiceText.trim() || null,
      delivery_note_default_text:deliveryText.trim() || null, rfq_default_text:rfqText.trim() || null,
    }
    startTransition(async () => {
      const result = await updateSettings(input)
      if (result.error) setMessage({ type: 'error', text: result.error })
      else {
        setMessage({ type: 'success', text: '保存しました' })
        setChanged(list => list.filter(i => i !== pane))
      }
    })
  }

  const handleFetchRate = () => {
    setMessage(null)
    startFetch(async () => {
      const r = await fetchAndUpdateExchangeRate()
      if (!r.updated) {
        setMessage({ type: 'error', text: r.error || '為替レート取得に失敗しました' })
        return
      }
      setExchangeRate(String(r.result.rate))
      setMessage({
        type: 'success',
        text: `日次参考レートを ${r.result.rate.toFixed(2)} JPY/USD に更新しました。基準日時 ${r.result.timestamp} (${r.result.source})`,
      })
    })
  }

  return (
    <form onSubmit={handleSave} className="setup-form" onChange={markChanged}
      data-case-unsaved={changed.length > 0 || undefined}>
      <div className="case-views" role="group" aria-label="基本設定の分類">
        {['見積計算','従来の帳票','配送先','定型文','プロフィール'].map((label,i) =>
          <button key={label} type="button" aria-pressed={pane === i} disabled={isPending || isFetching} onClick={() => {setPane(i);setMessage(null)}}>
            {label}{changed.includes(i) && <small>未保存</small>}
          </button>)}
      </div>
      {message && (
        <div
          role={message.type === 'error' ? 'alert' : 'status'}
          className={`rounded-[12px] px-3 py-2 text-[12px] font-body ${
            message.type === 'success'
              ? 'bg-[#D7EFFF] border border-[#E2E1DA] text-[#33566F]'
              : 'bg-[#FFD8C2] border border-[#FF5C34] text-[#B03616]'
          }`}
        >
          {message.text}
        </div>
      )}

      {/* 計算デフォルト */}
      <fieldset disabled={isPending || isFetching || pane !== 0} hidden={pane !== 0} className="bg-white rounded-[16px] border p-5 space-y-4">
        <div>
          <h2 className="text-[14px] font-body font-semibold text-[#351E28]">見積計算のデフォルト</h2>
          <p className="text-[11px] text-[#84787D] font-body mt-0.5">
            新規見積でフォームの初期値として使われます。各見積で個別に上書き可能です。
          </p>
        </div>

        <Field label="参考為替レート (JPY/USD・1USDあたりの円)" hint="見積の初期値。銀行の実決済レートではありません">
          <div className="flex gap-2">
            <input
              type="number"
              step="0.01"
              min="0"
              value={exchangeRate}
              onChange={(e) => setExchangeRate(e.target.value)}
              className={inputClass}
            />
            <button
              type="button"
              onClick={handleFetchRate}
              disabled={isFetching || isPending}
              className="bg-white text-[#351E28] border border-[#E2E1DA] rounded-[12px] px-3 text-[12px] font-body whitespace-nowrap inline-flex items-center gap-1 disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${isFetching ? 'animate-spin' : ''}`} />
              {isFetching ? '取得中...' : '日次参考値を取得'}
            </button>
          </div>
        </Field>
        <a href="https://www.exchangerate-api.com" target="_blank" rel="noreferrer" className="underline text-xs">Rates By Exchange Rate API</a>

        <div className="grid grid-cols-2 gap-3">
          <Field label="消費税率 (%)">
            <input
              type="number"
              step="0.1"
              min="0"
              value={taxRate}
              onChange={(e) => setTaxRate(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="デフォルト掛け率" hint="原価/販売価格 (例: 0.55)">
            <input
              type="number"
              step="0.01"
              min="0.01"
              max="1"
              value={costRatio}
              onChange={(e) => setCostRatio(e.target.value)}
              className={inputClass}
            />
          </Field>
        </div>

        <div className="grid grid-cols-3 gap-3 pt-3 border-t border-[#EFEFEA]">
          <Field label="元/USD レート" hint="例: 7.2">
            <input
              type="number"
              step="0.01"
              min="0"
              value={yuanRate}
              onChange={(e) => setYuanRate(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="中国運賃 (元/kg)" hint="例: 7.0">
            <input
              type="number"
              step="0.1"
              min="0"
              value={freightRate}
              onChange={(e) => setFreightRate(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="パントン指定料 (元/color)" hint="例: 11775">
            <input
              type="number"
              step="1"
              min="0"
              value={pantoneFee}
              onChange={(e) => setPantoneFee(e.target.value)}
              className={inputClass}
            />
          </Field>
        </div>
      </fieldset>

      {/* 会社情報 */}
      <fieldset disabled={isPending || pane !== 1} hidden={pane !== 1} className="bg-white rounded-[16px] border p-5 space-y-4">
        <div>
          <h2 className="text-[14px] font-body font-semibold text-[#351E28]">会社情報 (帳票発行用)</h2>
          <p className="text-[11px] text-[#84787D] font-body mt-0.5">
            従来の帳票用です。新しい請求書の名義・口座は「発行元の会社」で設定します。
          </p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="会社名">
            <input value={company.name || ''} onChange={(e) => setCompany({ ...company, name: e.target.value })} className={inputClass} />
          </Field>
          <Field label="会社名 (英語)">
            <input value={company.name_en || ''} onChange={(e) => setCompany({ ...company, name_en: e.target.value })} className={inputClass} />
          </Field>
        </div>
        <Field label="住所">
          <textarea value={company.address || ''} onChange={(e) => setCompany({ ...company, address: e.target.value })} rows={2} className={`${inputClass} resize-y`} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="電話">
            <input value={company.phone || ''} onChange={(e) => setCompany({ ...company, phone: e.target.value })} className={inputClass} />
          </Field>
          <Field label="メール">
            <input type="email" value={company.email || ''} onChange={(e) => setCompany({ ...company, email: e.target.value })} className={inputClass} />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="インボイス登録番号">
            <input value={company.registration_number || ''} onChange={(e) => setCompany({ ...company, registration_number: e.target.value })} className={inputClass} placeholder="T1234..." />
          </Field>
          <Field label="代表者">
            <input value={company.representative || ''} onChange={(e) => setCompany({ ...company, representative: e.target.value })} className={inputClass} />
          </Field>
        </div>
      </fieldset>

      {/* 振込先 */}
      <fieldset disabled={isPending || pane !== 1} hidden={pane !== 1} className="bg-white rounded-[16px] border p-5 space-y-3">
        <div className="flex items-baseline justify-between">
          <div>
            <h2 className="text-[14px] font-body font-semibold text-[#351E28]">振込先銀行口座</h2>
            <p className="text-[11px] text-[#84787D] font-body mt-0.5">従来の請求書に表示されます。</p>
          </div>
          <button
            type="button"
            onClick={() => { markChanged(); setBanks([...banks, { bank_name: '' }]) }}
            className="text-[12px] font-body text-[#666C14] hover:underline inline-flex items-center gap-1"
          >
            <Plus className="w-3 h-3" /> 追加
          </button>
        </div>
        {banks.length === 0 && (
          <p className="text-[12px] text-[#84787D] font-body">銀行口座が登録されていません。</p>
        )}
        {banks.map((bank, i) => (
          <div key={i} className="border border-[#E2E1DA] rounded-[12px] p-3 space-y-2">
            <div className="flex items-baseline justify-between">
              <span className="text-[11px] text-[#84787D]">口座 {i + 1}</span>
              <button
                type="button"
                onClick={() => { markChanged(); setBanks(banks.filter((_, j) => j !== i)) }}
                className="text-[#B03616] hover:underline text-[11px] inline-flex items-center gap-1"
              >
                <Trash2 className="w-3 h-3" /> 削除
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input placeholder="銀行名" value={bank.bank_name} onChange={(e) => updateBank(i, { bank_name: e.target.value })} className={inputClass} />
              <input placeholder="支店名" value={bank.branch_name || ''} onChange={(e) => updateBank(i, { branch_name: e.target.value })} className={inputClass} />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input placeholder="種別 (普通/当座)" value={bank.account_type || ''} onChange={(e) => updateBank(i, { account_type: e.target.value })} className={inputClass} />
              <input placeholder="口座番号" value={bank.account_number || ''} onChange={(e) => updateBank(i, { account_number: e.target.value })} className={inputClass} />
              <input placeholder="名義人" value={bank.account_holder || ''} onChange={(e) => updateBank(i, { account_holder: e.target.value })} className={inputClass} />
            </div>
            <input placeholder="SWIFT code (海外送金時, 任意)" value={bank.swift_code || ''} onChange={(e) => updateBank(i, { swift_code: e.target.value })} className={inputClass} />
          </div>
        ))}
      </fieldset>

      {/* 配送先 */}
      <fieldset disabled={isPending || pane !== 2} hidden={pane !== 2} className="bg-white rounded-[16px] border p-5 space-y-3">
        <div>
          <h2 className="text-[14px] font-body font-semibold text-[#351E28]">デフォルト配送先 (納品書用)</h2>
          <p className="text-[11px] text-[#84787D] font-body mt-0.5">
            納品書発行時に初期値として使われます。各納品書で個別に上書き可能。
          </p>
        </div>
        <textarea aria-label="納品書の配送先" value={shippingAddress} onChange={(e) => setShippingAddress(e.target.value)} rows={3} placeholder="例: サンキューコーポレーション八王子ロジスティックスセンター&#10;〒192-0375 東京都八王子市鑓水２丁目１７５−１" className={`${inputClass} resize-y`} />
      </fieldset>

      {/* Sprint 9: 帳票定型文 */}
      <fieldset disabled={isPending || pane !== 3} hidden={pane !== 3} className="bg-white rounded-[16px] border p-5 space-y-4">
        <div>
          <h2 className="text-[14px] font-body font-semibold text-[#351E28]">帳票の定型文</h2>
          <p className="text-[11px] text-[#84787D] font-body mt-0.5">
            帳票発行時に「備考」欄に自動投入される定型文。発行画面で個別に編集可能です。
          </p>
        </div>
        <Field label="見積書の定型文">
          <textarea
            value={quoteText}
            onChange={(e) => setQuoteText(e.target.value)}
            rows={4}
            placeholder="※リードタイムは…&#10;※価格は…"
            className={`${inputClass} resize-y`}
          />
        </Field>
        <Field label="請求書の定型文">
          <textarea
            value={invoiceText}
            onChange={(e) => setInvoiceText(e.target.value)}
            rows={3}
            placeholder="※お支払い期限は…"
            className={`${inputClass} resize-y`}
          />
        </Field>
        <Field label="納品書の定型文">
          <textarea
            value={deliveryText}
            onChange={(e) => setDeliveryText(e.target.value)}
            rows={3}
            placeholder="※商品の数量・状態をご確認の上…"
            className={`${inputClass} resize-y`}
          />
        </Field>
        <Field label="RFQ (見積依頼) の定型文 (EN+CN 推奨)">
          <textarea
            value={rfqText}
            onChange={(e) => setRfqText(e.target.value)}
            rows={6}
            placeholder="Please provide your quotation including:&#10;..."
            className={`${inputClass} resize-y`}
          />
        </Field>
      </fieldset>

      {/* プロフィール (読み取り専用) */}
      <div hidden={pane !== 4} className="bg-white rounded-[16px] border p-5">
        <h2 className="text-[14px] font-body font-semibold text-[#351E28] mb-3">プロフィール</h2>
        <dl className="space-y-2 text-[13px] font-body">
          <Row label="表示名" value={profile.display_name || '(未設定)'} />
          <Row label="メール" value={profile.email || '-'} />
          <Row label="役割" value={profile.role || '-'} />
        </dl>
      </div>

      <div hidden={pane === 4}>
        <button
          type="submit"
          disabled={isPending || isFetching}
          className="min-h-[44px] bg-[#E9F056] text-[#666C14] rounded-full px-6 py-2.5 text-[13px] font-medium font-body disabled:opacity-50 shadow"
        >
          {isPending ? '保存中...' : 'この項目を保存'}
        </button>
      </div>
    </form>
  )

  function updateBank(idx: number, patch: Partial<BankAccountPhase1>) {
    setBanks(banks.map((b, i) => (i === idx ? { ...b, ...patch } : b)))
  }
}

const inputClass =
  'w-full px-3 py-2 text-[13px] font-body bg-white border border-[#E2E1DA] rounded-[12px] focus:outline-none focus:border-[#351E28]'

function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <label className="block">
      <span className="flex items-baseline justify-between text-[12px] font-body text-[#351E28] mb-1">
        <span>{label}</span>
        {hint && <span className="text-[11px] text-[#84787D]">{hint}</span>}
      </span>
      {children}
    </label>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-3 py-1">
      <dt className="text-[11px] text-[#84787D] w-24 flex-shrink-0">{label}</dt>
      <dd className="text-[13px] text-[#351E28]">{value}</dd>
    </div>
  )
}
