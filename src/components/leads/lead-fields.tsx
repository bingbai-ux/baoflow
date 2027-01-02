'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { findLeadCompanies } from '@/lib/actions/leads'
import { channels, isPartner, sources, staffLabel, type Lead, type Staff } from '@/lib/leads/lead'

export const secondary = 'inline-flex min-h-11 items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-3 text-[13px] font-medium hover:bg-[#FBFAF6] disabled:opacity-50'
export const primary = secondary + ' bg-[#E9F056] text-[#666C14]'
export const hint = 'text-[12.5px] text-[var(--muted)]'
export const box = 'block w-full min-h-11 rounded-input border px-3 text-[15px] sm:text-[14px]'
export const label = 'grid min-w-0 gap-1 text-[13px] font-medium'
export const panel = 'rounded-card border border-[#E2E1DA] bg-white p-4'

export function Field({ name, title, required = false, value, length = 120, type = 'text', readOnly, max, inputMode }: {
  name: string; title: string; required?: boolean; value?: string | null; length?: number
  type?: 'text' | 'date'; readOnly?: boolean; max?: string; inputMode?: 'numeric'|'decimal'
}) {
  return <label className={label}>{title}
    <input className={box} name={name} type={type} required={required} readOnly={readOnly}
      defaultValue={value ?? ''} max={max} maxLength={length} inputMode={inputMode} />
  </label>
}

export function Choice({ name, title, choices, value }: {
  name: string; title: string; choices: Record<string,string>; value?: string
}) {
  return <label className={label}>{title}
    <select name={name} required className={box} defaultValue={value ?? ''}>
      <option value="" disabled>選んでください</option>
      {Object.entries(choices).map(([k,v])=><option value={k} key={k}>{v}</option>)}
    </select>
  </label>
}

export function NoteField({ title }: { title: string }) {
  return <label className={label}>{title}<textarea required name="note" rows={3} className={box+' py-2'} maxLength={1000} /></label>
}

export function FollowFields({ owners, actor, lead }: { owners: Staff[]; actor: string; lead?: Lead }) {
  const current = lead?.owner_id ?? actor
  return <>
    <Choice name="owner_id" title="次の社内担当" choices={Object.fromEntries(owners.map(s=>[s.id,staffLabel(s)]))}
      value={owners.some(s=>s.id===current) ? current : ''} />
    <Field name="next_action" title="次にすること" required length={200} value={lead?.next_action} />
    <Field name="due_on" title="対応期限" required type="date" value={lead?.due_on} />
  </>
}

type CompanyResults = Awaited<ReturnType<typeof findLeadCompanies>>
export function useCompanyChoices(name: string) {
  const query = name.trim()
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ query: string; attempt: number; rows: CompanyResults | null }>()
  useEffect(()=>{
    if (!query) return
    let cancelled = false
    const timer = setTimeout(()=>{
      findLeadCompanies(query).then(rows=>{
        if (!cancelled) setResult({ query,attempt,rows })
      }).catch(()=>{
        if (!cancelled) setResult({ query,attempt,rows:null })
      })
    },250)
    return ()=>{ cancelled=true; clearTimeout(timer) }
  },[query,attempt])
  const matches = result?.query===query && result.attempt===attempt ? result.rows : undefined
  return { matches, retry:()=>setAttempt(v=>v+1) }
}

function NewCompanyField() {
  const [name,setName]=useState('')
  const { matches,retry }=useCompanyChoices(name)
  return <div className="space-y-2">
    <label className={label}>会社名
      <input name="company_name" className={box} value={name} onChange={e=>setName(e.target.value)} required maxLength={160} />
    </label>
    {name.trim() && (matches===undefined ? <p role="status" className={hint}>同じ会社の記録を確認中…</p>
      : !matches ? <p role="alert">同じ会社の記録を確認できません。<button className={secondary} type="button" onClick={retry}>再試行</button></p>
      : <>
        {matches.similar.length>0 && <div className="rounded-input bg-[var(--alert)] p-3 text-[13px]">
          <p className="font-semibold">同じ会社名のリードがあります</p>
          {matches.similar.map(s=><Link key={s.id} href={`/leads/${s.id}`} prefetch={false}
            className="flex min-h-11 items-center underline">{[s.brand,s.title].filter(Boolean).join(' / ')}</Link>)}
          {matches.more && <span>ほかの相談は一覧で検索してください。</span>}
        </div>}
        {matches.companies.length>0 ? <label className={label}>登録済み取引先との関係
          <select className={box} key={name} name="client_id" defaultValue="">
            <option value="">案件作成時に確認する</option>
            {matches.companies.map(c=><option key={c.id} value={c.id}>{c.company_name} / {c.address || c.id.slice(0,8)}</option>)}
          </select>
          {matches.companyOverflow && <span className={hint}>同名の先頭20社を表示中です。住所を照合してください。</span>}
        </label> : <p className={hint}>取引先は案件作成時に登録できます。</p>}
      </>)}
  </div>
}

export function ProfileFields({ lead, today }: { lead?: Lead; today: string }) {
  const [source,setSource]=useState<string>(lead?.source ?? '')
  const frozen=!!lead && (lead.last_term>0 || lead.case_count>0)
  return <>
    {lead ? <Field name="company_name" title="会社名" readOnly={!!lead.client_id} required value={lead.company_name} length={160} />
      : <NewCompanyField />}
    <Field name="title" title="相談名" required value={lead?.title} />
    <label className={label}>流入元
      {frozen && <input type="hidden" name="source" value={source} />}
      <select className={box} name="source" required value={source} disabled={frozen} onChange={e=>setSource(e.target.value)}>
        <option value="" disabled>選んでください</option>
        {Object.entries(sources).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select>
    </label>
    {isPartner(source) && <>
      <Field name="partner" title={source==='agency' ? '営業代行会社' : '紹介元'} length={160} required readOnly={frozen} value={lead?.partner} />
      <Field name="introduced_on" title="紹介・受付日" type="date" required readOnly={frozen} max={today} value={lead?.introduced_on} />
    </>}
    <details open={!!lead}>
      <summary className="flex min-h-11 cursor-pointer items-center text-sm font-semibold">＋ 相談の詳細・購買見込み（任意）</summary>
      <div className="grid gap-4 pt-2">
        <Field name="brand" title="ブランド" value={lead?.brand} />
        <Field name="contact_name" title="先方の担当者" value={lead?.contact_name} />
        <Field name="industry" title="業界" value={lead?.industry} />
        <label className={label}>購買の課題<textarea name="challenge" className={box+' py-2'} rows={2} maxLength={1000} defaultValue={lead?.challenge ?? ''} /></label>
        <Field name="potential_yen" title="年間購買の見込み（円）" inputMode="numeric" length={12}
          value={lead?.potential_sen==null ? '' : String(lead.potential_sen/100)} />
        <Field name="acquisition_yen" title="獲得費（円）" inputMode="numeric" length={12}
          value={lead?.acquisition_sen==null ? '' : String(lead.acquisition_sen/100)} />
        <p className={hint}>未確認は空欄にします。見込みを受注実績に加えることはありません。</p>
      </div>
    </details>
  </>
}

export function TermFields() {
  return <>
    <p className={hint}>契約書と照らし合わせて入力します。記録済みの案件・金額は変わりません。</p>
    <Choice name="coverage" title="対象受注" choices={{first:'初回のみ',including_repeats:'継続受注を含む'}} />
    <Field name="starts_on" title="適用開始日" type="date" required />
    <Field name="ends_on" title="適用終了日" type="date" required />
    <Field name="rate" title="報酬率（%・小数2桁まで）" inputMode="decimal" required length={6} />
    <Choice name="tax_basis" title="消費税" choices={{excluding:'税抜',including:'税込'}} />
    <Choice name="freight_basis" title="送料" choices={{excluding:'含まない',including:'含む'}} />
    <Field name="exclusions" title="対象外の費目（なければ「なし」）" required length={500} />
    <Field name="earned_when" title="報酬の発生条件" required length={500} />
    <Field name="cancelled_when" title="取消・返金時の扱い" required length={500} />
    <Field name="payment_terms" title="支払条件" required length={500} />
    <Field name="evidence" title="契約書の番号・版など確認できる根拠" required length={500} />
  </>
}

export function ChannelField() {
  return <Choice name="channel" title="受注経路" choices={channels} />
}
