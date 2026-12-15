'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { updateClientRecord, deleteClientRecord, type ClientInput } from '@/lib/actions/clients'
import { WorkDialog } from '@/components/ui/work-dialog'
import { useUi } from '@/components/ui/ui-store'

type Section = 'company' | 'billing'
interface Field { key: keyof ClientInput; label: string; type?: 'email' | 'tel' | 'number' | 'date' | 'textarea' }
const fields: Record<Section, Field[]> = {
  company: [
    {key:'company_name',label:'会社名（必須）'}, {key:'short_name',label:'短い呼び名'},
    {key:'industry',label:'業種'}, {key:'since',label:'取引開始日',type:'date'},
    {key:'phone',label:'電話（会社）',type:'tel'}, {key:'contact_name',label:'代表窓口'},
    {key:'email',label:'代表メール',type:'email'}, {key:'contact_phone',label:'窓口の電話',type:'tel'},
    {key:'address',label:'住所',type:'textarea'}, {key:'default_delivery_address',label:'納品先',type:'textarea'},
    {key:'brand_name',label:'会社に登録したブランド名'}, {key:'notes',label:'備考',type:'textarea'},
  ],
  billing: [
    {key:'billing_to',label:'請求先'}, {key:'tax_id',label:'インボイス番号'},
    {key:'payment_terms',label:'支払条件'}, {key:'tax_rate',label:'税率（%）',type:'number'},
  ],
}

export function CompanySection({client, section}: {client: ClientInput & {id:string}; section:Section}) {
  const title = section === 'company' ? '基本情報' : '請求情報'
  const router = useRouter()
  const {toast} = useUi()
  const [editing,setEditing] = useState(false)
  const [pending,run] = useTransition()
  const [error,setError] = useState('')
  const save = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    // 開いている間に他の担当者が直した、手を付けていない欄を上書きしない。
    for (const {key} of fields[section]) {
      const saved = String(client[key] ?? '').replaceAll('\r\n','\n')
      if (String(form.get(key) ?? '').replaceAll('\r\n','\n') === saved) form.delete(key)
    }
    if (!Array.from(form.keys()).length) { setEditing(false); return }
    setError('')
    run(async () => {
      try {
        const r = await updateClientRecord(client.id,form,section)
        if (r.error) return setError(r.error)
        setEditing(false)
        toast(title + 'を保存しました')
        router.refresh()
      } catch { setError('保存結果を確認できません。再読み込みして内容を確認してください。') }
    })
  }
  return <section id={section} tabIndex={-1} aria-label={title} className="hub-section">
    <div className="hub-heading"><h2>{title}</h2><button className="ux-secondary" onClick={()=>{setError('');setEditing(true)}}>{title}を直す</button></div>
    <p className="hub-note">{section === 'company' ? '会社の代表窓口と登録ブランドです。案件で選ぶ担当者・ブランドは上で管理します。' : <>取引先の請求条件です。自社の振込先は<Link href="/settings/companies" className="underline">発行元の会社</Link>で管理します。</>}</p>
    <dl className="hub-values">
      {fields[section].map(({key,label}) => <div key={key}><dt>{label.replace('（必須）','')}</dt><dd>{client[key] ?? '未登録'}</dd></div>)}
    </dl>
    {editing && <WorkDialog title={title + 'を直す'} close={()=>setEditing(false)} busy={pending}>
      <form className="hub-form" onSubmit={save}>
        {fields[section].map(({key,label,type}) => <label key={key}>{label}
          {type === 'textarea' ? <textarea name={key} defaultValue={client[key] ?? ''} rows={2}/> :
            <input name={key} type={type || 'text'} step={type === 'number' ? 'any' : undefined} required={key==='company_name'} defaultValue={client[key] ?? ''} />}
        </label>)}
        {error && <p role="alert">{error}</p>}
        <div className="ux-actions">
          <button type="button" className="ux-secondary" disabled={pending} onClick={()=>setEditing(false)}>やめる</button>
          <button type="submit" className="ux-primary" disabled={pending}>{pending ? '保存中…' : 'この内容で保存する'}</button>
        </div>
      </form>
    </WorkDialog>}
  </section>
}

export function ClientManagement({id,name,count}:{id:string;name:string;count:number}) {
  const router = useRouter()
  const [ask,setAsk] = useState(false)
  const [error,setError] = useState('')
  const [pending,run] = useTransition()
  const remove = () => run(async () => {
    try {
      const r = await deleteClientRecord(id)
      if (!r.success) return setError(r.error || '削除できませんでした')
      router.replace('/clients')
      router.refresh()
    } catch { setError('削除結果を確認できません。取引先一覧で確認してください。') }
  })
  return <details className="hub-note"><summary>取引先の削除</summary>
    {count ? <p>案件が{count}件あるため削除できません。</p> : <button className="ux-danger" onClick={()=>{setError('');setAsk(true)}}>取引先を削除</button>}
    {ask && <WorkDialog title="取引先の削除" close={()=>setAsk(false)} busy={pending}>
      <div className="ux-prompt"><p>「{name}」を削除しますか？ この操作は取り消せません。</p>
        {error && <p role="alert">{error}</p>}
        <div className="ux-actions">
          <button disabled={pending} onClick={()=>setAsk(false)} className="ux-secondary">やめる</button>
          <button disabled={pending} onClick={remove} className="ux-danger">{pending ? '削除中…' : '削除する'}</button>
        </div>
      </div>
    </WorkDialog>}
  </details>
}
