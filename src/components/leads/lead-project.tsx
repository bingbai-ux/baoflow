'use client'

import { useEffect, useState } from 'react'
import { NewClientForm } from '@/components/process/new-project-flow'
import { leadProjectOptions } from '@/lib/actions/leads'
import { normalizedCompany, type Lead, type Lookup } from '@/lib/leads/lead'
import { box, ChannelField, Field, hint, label, secondary, useCompanyChoices } from './lead-fields'

export function CompanySelection({ lead, choose, allowNew }: { lead: Lead; choose:(id:string)=>void; allowNew:boolean }) {
  const { matches, retry } = useCompanyChoices(lead.company_name)
  const [creating,setCreating] = useState(false)
  const [error,setError] = useState('')
  return <div className="space-y-4 p-4">
    <p className="text-sm font-semibold">{lead.company_name} の取引先を確認</p>
    {matches===undefined ? <p className={hint} role="status">同じ名前の取引先を検索中…</p>
      : !matches ? <p role="alert">候補を確認できません。<button type="button" className={secondary} onClick={retry}>再試行</button></p>
      : <>
        {matches.companies.length>0 ? matches.companies.map(c=>
          <button type="button" key={c.id} className={secondary+' flex w-full flex-col py-3'} onClick={()=>choose(c.id)}>
            {c.company_name}<span className={hint}>{c.address || '住所未登録'} / {c.id.slice(0,8)}</span>
          </button>)
          : <p className={hint}>同じ名前の取引先がありません。会社名の違いは先に「相談内容を更新」で直してください。</p>}
        {matches.companyOverflow && <p role="alert">同名の取引先が20社を超えています。別の会社を選ばず、登録状況をご確認ください。</p>}
        {allowNew && (creating ?
          <NewClientForm onBack={()=>setCreating(false)} onCreated={c=>{
            setCreating(false)
            if (normalizedCompany(c.name)!==normalizedCompany(lead.company_name)) {
              setError('取引先を登録しましたが、会社名が一致しないため関連付けていません。会社名を確認してください。')
              retry()
            } else choose(c.id)
          }} /> :
          <button className={secondary} type="button" onClick={()=>setCreating(true)}>新しい取引先を登録</button>)}
        {error && <p role="alert">{error}</p>}
      </>}
  </div>
}

export function ProjectFields({ lead, clientId, isLink, onReady }: {
  lead: Lead; clientId: string; isLink: boolean; onReady:(ready:boolean)=>void
}) {
  const [choices,setChoices]=useState<Lookup|null>()
  const [attempt,retry]=useState(0)
  useEffect(()=>{
    let cancelled=false
    leadProjectOptions(lead.id,clientId).then(rows=>{
      if (!cancelled) {
        setChoices(rows)
        onReady(!isLink || rows.deals.length>0)
      }
    }).catch(()=>{ if (!cancelled) setChoices(null) })
    return ()=>{cancelled=true}
  },[lead.id,clientId,attempt,isLink,onReady])
  if (choices===undefined) return <p role="status">取引先の登録を確認中…</p>
  if (!choices) return <p role="alert">取引先の登録を確認できません。<button type="button" className={secondary}
    onClick={()=>{ setChoices(undefined);retry(n=>n+1) }}>もう一度確認</button></p>
  if (isLink && !choices.deals.length) return <p role="status">この会社に関連付けられる案件がありません。新しく案件を作成してください。</p>
  return <>
    <input type="hidden" name="client_id" value={clientId} />
    <p className={hint}>{lead.company_name} / 登録先 {clientId.slice(0,8)}</p>
    {isLink ? <label className={label}>関連付ける案件
      <select name="deal_id" className={box} required defaultValue="">
        <option value="" disabled>案件を選択</option>
        {choices.deals.map(d=><option value={d.id} key={d.id}>{d.deal_code} {d.deal_name}</option>)}
      </select>
    </label> : <>
      <Field name="deal_name" title="案件名" required value={lead.title} length={160} />
      <label className={label}>案件の連絡先
        <select name="contact_id" className={box} defaultValue="">
          <option value="">未選択</option>
          {choices.contacts.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label className={label}>案件のブランド
        <select name="brand_id" className={box} defaultValue="">
          <option value="">未選択</option>
          {choices.brands.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}
        </select>
      </label>
      <Field name="desired_delivery_date" title="希望納期（任意）" type="date" />
    </>}
    <ChannelField />
    <p className={hint}>紹介元とは別に受注経路を記録します。案件の記録と紹介報酬の確認は別々に行います。</p>
  </>
}
