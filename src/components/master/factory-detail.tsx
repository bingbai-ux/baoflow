'use client'

import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Trash2, Edit2, Save, X, Star } from 'lucide-react'
import { updateFactoryRecord, completeFactoryBasicInfo, deleteFactoryRecord } from '@/lib/actions/factories'
import type { FactoryRollup } from '@/lib/actions/master-types'
import type { Factory } from '@/lib/types'
import { formatDate } from '@/lib/utils/format'
import { FactoryReview } from './factory-review'
import { AccountInviteButton } from './account-invite-button'

interface Props {
  factory: Factory
  rollup: FactoryRollup
}

export function FactoryDetail({ factory, rollup }: Props) {
  const router = useRouter()
  const [editing, setEditing] = useState(false)
  const [pending, startSave] = useTransition()
  const [deleting, startDelete] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const saving = useRef(false)
  const [reviewed, setReviewed] = useState(false)

  const handleSave = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (saving.current) return
    const complete = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'complete_basic_info'
    if (complete && !reviewed) return
    saving.current = true
    setError(null)
    const fd = new FormData(e.currentTarget)
    startSave(async () => {
      try {
        const r = await (complete ? completeFactoryBasicInfo : updateFactoryRecord)(factory.id, fd, factory.updated_at)
        if (r.error) setError(r.error)
        else { setEditing(false); router.refresh() }
      } catch { setError('保存できませんでした。再読み込みして確認してください') }
      finally { saving.current = false }
    })
  }

  const handleDelete = () => {
    if (!confirm(`「${factory.factory_name}」を削除しますか？`)) return
    setError(null)
    startDelete(async () => {
      const r = await deleteFactoryRecord(factory.id)
      if (!r.success) setError(r.error || '削除に失敗しました')
      else {
        router.push('/master?tab=factories')
        router.refresh()
      }
    })
  }

  if (editing) {
    return (
      <form onSubmit={handleSave} onChange={(e) => { if ((e.target as HTMLElement).getAttribute('name') !== 'basic_info_reviewed') setReviewed(false) }} className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-[18px] font-semibold">工場編集</h2>
          <div className="flex gap-2">
            <button type="button" disabled={pending} onClick={() => setEditing(false)} className="text-[12px] text-[#351E28] border border-[#E2E1DA] rounded-[8px] px-3 py-1 inline-flex items-center gap-1">
              <X className="w-3 h-3" />キャンセル
            </button>
            <button type="submit" disabled={pending} className="text-[12px] text-[#C9A2B8] bg-[#351E28] rounded-[8px] px-3 py-1 inline-flex items-center gap-1 disabled:opacity-50">
              <Save className="w-3 h-3" />{pending ? '保存中...' : '保存'}
            </button>
          </div>
        </div>
        {error && <ErrorBanner message={error} />}
        <fieldset disabled={pending} className="space-y-4"><FactoryFormFields initial={factory} /></fieldset>
        <Section title="RFQ用基本情報の確認">
          <p className="text-[11px]">工場名と連絡先メールを確認して登録を完了します。未確認の住所・電話・銀行情報は空欄で保存できます。</p>
          <label className="flex items-center gap-2 text-[12px] py-2">
            <input type="checkbox" name="basic_info_reviewed" checked={reviewed} disabled={pending} onChange={(e) => setReviewed(e.target.checked)} />工場名と連絡先メールを確認しました
          </label>
          <button type="submit" name="complete_basic_info" disabled={pending || !reviewed} className="min-h-11 rounded-full bg-[#E9F056] px-4 text-[12px] disabled:opacity-40">基本情報を保存して登録完了</button>
        </Section>
      </form>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-[18px] font-semibold text-[#351E28] leading-tight">
            {factory.factory_name}
          </h2>
          {factory.name_cn && (
            <p className="text-[11px] text-[#351E28] font-body mt-0.5">{factory.name_cn}</p>
          )}
          <p className="text-[10px] text-[#84787D] mt-0.5">
            {factory.lead_time_range && <span>リードタイム {factory.lead_time_range}</span>}
            {factory.since && <span> · 取引開始 {formatDate(factory.since)}</span>}
          </p>
        </div>
        <div className="flex gap-1 flex-shrink-0 items-center">
          <AccountInviteButton
            portalRole="factory"
            factoryId={factory.id}
            orgLabel={factory.factory_name}
          />
          <button onClick={() => { setReviewed(false); setEditing(true) }} className="text-[11px] text-[#351E28] border border-[#E2E1DA] rounded-[8px] px-2 py-1 inline-flex items-center gap-1 hover:bg-[#FBFAF6]">
            <Edit2 className="w-3 h-3" />編集
          </button>
          <button onClick={handleDelete} disabled={deleting} className="text-[11px] text-[#B03616] border border-[#FFD8C2] rounded-[8px] px-2 py-1 inline-flex items-center gap-1 hover:bg-[#FFD8C2] disabled:opacity-50">
            <Trash2 className="w-3 h-3" />{deleting ? '削除中...' : '削除'}
          </button>
        </div>
      </div>

      {error && <ErrorBanner message={error} />}
      <p className="text-[12px]">RFQ用基本情報: {factory.basic_info_completed ? '登録完了' : '未完了 — 編集画面で工場名と連絡先メールを確認してください'}</p>

      <FactoryReview key={factory.id} id={factory.id} name={factory.factory_name} />

      {/* 評価 */}
      <div className="grid grid-cols-3 gap-2">
        <StarStat label="品質" value={factory.quality_stars} />
        <StarStat label="納期" value={factory.delivery_stars} />
        <StarStat label="価格" value={factory.price_stars} />
      </div>

      {/* 取引実績 */}
      <div className="grid grid-cols-2 gap-2">
        <Stat label="見積実績" value={`${rollup.quote_count}`} unit="件" />
        <Stat label="採用済" value={`${rollup.approved_quote_count}`} unit="件" accent />
      </div>

      {/* 得意分野 */}
      {factory.specialties && factory.specialties.length > 0 && (
        <Section title="得意分野">
          <div className="flex flex-wrap gap-1">
            {factory.specialties.map((s) => (
              <span key={s} className="inline-flex items-center text-[10px] bg-[#EFEFEA] text-[#351E28] px-2 py-0.5 rounded-full">
                {s}
              </span>
            ))}
          </div>
        </Section>
      )}

      <Section title="連絡先">
        <Row label="担当者" value={factory.contact_name} />
        <Row label="電話" value={factory.contact_phone} />
        <Row label="メール" value={factory.contact_email} />
        <Row label="WeChat ID" value={factory.wechat} />
        <Row label="住所" value={factory.address} multiline />
      </Section>

      <Section title="取引条件">
        <Row label="支払条件" value={factory.payment_terms || factory.default_payment_terms} />
        <Row label="Incoterm" value={factory.incoterm} />
        <Row label="リードタイム" value={factory.lead_time_range} />
      </Section>

      {factory.notes && (
        <Section title="メモ">
          <p className="text-[11px] text-[#351E28] whitespace-pre-line">{factory.notes}</p>
        </Section>
      )}
    </div>
  )
}

function FactoryFormFields({ initial }: { initial: Partial<Factory> }) {
  return (
    <>
      <Section title="基本情報">
        <Field label="工場名" required>
          <input name="factory_name" required defaultValue={initial.factory_name || ''} className={inputClass} />
        </Field>
        <Field label="中国語社名">
          <input name="name_cn" defaultValue={initial.name_cn || ''} className={inputClass} placeholder="蘇州..." />
        </Field>
        <Field label="担当者"><input name="contact_name" defaultValue={initial.contact_name || ''} className={inputClass} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="電話"><input name="contact_phone" defaultValue={initial.contact_phone || ''} className={inputClass} /></Field>
          <Field label="メール"><input type="email" name="contact_email" defaultValue={initial.contact_email || ''} className={inputClass} /></Field>
        </div>
        <Field label="WeChat ID"><input name="wechat" defaultValue={initial.wechat || ''} className={inputClass} /></Field>
        <Field label="住所"><textarea name="address" defaultValue={initial.address || ''} rows={2} className={`${inputClass} resize-y`} /></Field>
      </Section>

      <Section title="評価 (1-5)">
        <div className="grid grid-cols-3 gap-2">
          <Field label="品質"><input type="number" min="1" max="5" name="quality_stars" defaultValue={initial.quality_stars?.toString() || ''} className={inputClass} /></Field>
          <Field label="納期"><input type="number" min="1" max="5" name="delivery_stars" defaultValue={initial.delivery_stars?.toString() || ''} className={inputClass} /></Field>
          <Field label="価格"><input type="number" min="1" max="5" name="price_stars" defaultValue={initial.price_stars?.toString() || ''} className={inputClass} /></Field>
        </div>
      </Section>

      <Section title="得意分野">
        <Field label="カンマまたは改行区切り">
          <textarea name="specialties" defaultValue={(initial.specialties || []).join('\n')} rows={3} placeholder="紙袋&#10;不織布バッグ&#10;箔押し" className={`${inputClass} resize-y`} />
        </Field>
      </Section>

      <Section title="取引条件">
        <Field label="支払条件"><input name="payment_terms" defaultValue={initial.payment_terms || ''} className={inputClass} placeholder="T/T 30% deposit, 70% before shipment" /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Incoterm"><input name="incoterm" defaultValue={initial.incoterm || ''} className={inputClass} placeholder="FOB Shanghai" /></Field>
          <Field label="リードタイム範囲"><input name="lead_time_range" defaultValue={initial.lead_time_range || ''} className={inputClass} placeholder="25-30日" /></Field>
        </div>
        <Field label="取引開始日"><input type="date" name="since" defaultValue={initial.since || ''} className={inputClass} /></Field>
      </Section>

      <Section title="メモ"><textarea name="notes" defaultValue={initial.notes || ''} rows={3} className={`${inputClass} resize-y`} /></Section>
    </>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-[9px] uppercase tracking-[0.08em] text-[#AEB8A0] font-body mb-1.5">{title}</p>
      <div className="space-y-1">{children}</div>
    </div>
  )
}

function Row({ label, value, multiline }: { label: string; value: string | null | undefined; multiline?: boolean }) {
  return (
    <div className="grid grid-cols-[90px_1fr] gap-2 text-[11px] py-1 border-b border-[rgba(53,30,40,0.03)]">
      <span className="text-[10px] text-[#84787D]">{label}</span>
      <span className={`text-[#351E28] ${multiline ? 'whitespace-pre-line' : 'truncate'}`}>
        {value || <span className="text-[#AEB8A0]">-</span>}
      </span>
    </div>
  )
}

function Stat({ label, value, unit, accent }: { label: string; value: string; unit?: string; accent?: boolean }) {
  return (
    <div className="bg-[#FBFAF6] rounded-[12px] p-2.5">
      <p className="text-[9px] uppercase tracking-[0.06em] text-[#84787D]">{label}</p>
      <p className={`font-display tabular-nums leading-none mt-1 ${accent ? 'text-[#666C14] text-[18px]' : 'text-[#351E28] text-[18px]'}`}>
        {value}{unit && <span className="text-[10px] text-[#84787D] ml-0.5">{unit}</span>}
      </p>
    </div>
  )
}

function StarStat({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="bg-[#FBFAF6] rounded-[12px] p-2.5">
      <p className="text-[9px] uppercase tracking-[0.06em] text-[#84787D]">{label}</p>
      <div className="flex items-center gap-0.5 mt-1">
        {[1, 2, 3, 4, 5].map((n) => (
          <Star
            key={n}
            className={`w-3 h-3 ${value && n <= value ? 'text-[#B03616] fill-[#FF5C34]' : 'text-[#E2E1DA]'}`}
          />
        ))}
      </div>
    </div>
  )
}

function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-[10px] text-[#351E28] mb-0.5">{label}{required && <span className="text-[#B03616] ml-1">*</span>}</span>
      {children}
    </label>
  )
}

function ErrorBanner({ message }: { message: string }) {
  return <div className="bg-[#FFD8C2] border border-[#FF5C34] rounded-[8px] px-2 py-1 text-[11px] text-[#B03616]">{message}</div>
}

const inputClass =
  'w-full px-2 py-1.5 text-[12px] font-body bg-white border border-[#E2E1DA] rounded-[8px] focus:outline-none focus:border-[#351E28]'
