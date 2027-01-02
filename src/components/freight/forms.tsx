'use client'

import { useState, type ReactNode } from 'react'
import { Field, Select, alert, button, field, ghost, note, row, section, summary, text } from '@/components/fulfillment/form'
import { readFields, type FreightLine, type FormFields, type Provider, type Kind } from '@/lib/freight/model'

type Properties={line:FreightLine;partners:Provider[];save:(kind:Kind,input:Record<string,unknown>)=>void}
function Choice({name,label,required,children,initial,onChange}:{
  name:string;label:string;required:boolean;children:ReactNode;initial?:string;onChange?:(next:string)=>void
}) {
  return <label className="grid min-w-0 gap-1 font-bold">{label}
    <select name={name} className={field} required={required} defaultValue={initial??''} onChange={e=>onChange?.(e.currentTarget.value)}>
      <option value="">{required?'選んでください':'未確認'}</option>
      {children}
    </select>
  </label>
}
function ProviderField({partners,required=true,prefix='',initial}:{
  partners:Provider[];required?:boolean;prefix?:string;initial?:string
}) {
  return <Choice name={prefix+'provider_id'} label="物流会社" required={required} initial={initial}>
    {partners.map(p=><option key={p.id} value={p.id}>{p.name}（{p.id.slice(0,6)}）</option>)}
  </Choice>
}
function CurrencyFields({prefix='',required,initial={},actual=false}:{
  prefix?:string;required:boolean;initial?:FormFields;actual?:boolean
}) {
  const [currency,setCurrency]=useState(initial.currency||'')
  return <>
    <div className={row}>
      <Choice name={prefix+'currency'} label={actual?'請求通貨':'原資料の通貨'} initial={initial.currency} required={required} onChange={setCurrency}>
        {['JPY','CNY','USD'].map(value=><option key={value} value={value}>{value}</option>)}
      </Choice>
      <Field name={prefix+'total'} label={actual?'請求総額（追加料金込み）':'対象数量の送料総額'} required={required||!!currency}
        inputMode="decimal" defaultValue={initial.total} maxLength={23}/>
    </div>
    {actual && <Field name={prefix+'extra'} label="うち追加料金（不明は空欄）" required={false} inputMode="decimal" defaultValue={initial.extra} maxLength={23}/>}
    {currency && currency!=='USD' && <div className={actual?row:'grid gap-2'}>
      {actual && <Field name={prefix+'usd'} label="確認済みのUSD換算総額" required={false} inputMode="decimal" defaultValue={initial.usd} maxLength={23}/>}
      <Field name={prefix+'conversion'} label="換算根拠（資料・レート・日付）" required={!actual&&required} defaultValue={initial.conversion} maxLength={500}/>
    </div>}
    {actual && currency && currency!=='USD' && <p className="hub-note">換算額と根拠がそろうまで両方を空欄にしてください。差額は未確認になります。</p>}
  </>
}
function Confirm({label,action,revision}:{label:string;action:string;revision:boolean}){
  return <>
    {revision && <Field name="reason" label="改訂理由" maxLength={500}/>}
    <label className="flex min-h-11 items-center gap-2">
      <input className="size-5 shrink-0 accent-[#351E28]" required type="checkbox" name="confirmed"/>{label}
    </label>
    <button className={button} type="submit">{action}</button>
  </>
}

export function RateForm({line,partners,save}:Properties) {
  const [kind,setKind]=useState('')
  const [error,setError]=useState('')
  const contract=kind==='contract'
  const revision=!!line.expected.head
  const initial=line.rate?.data??{}
  const term=(name:string,label:string,type:'date'|'decimal'|'text'='text')=>
    <Field name={name} label={label} defaultValue={initial[name]} maxLength={500} required={contract}
      inputMode={type==='decimal'?'decimal':undefined} type={type==='date'?'date':'text'}/>
  return <details>
    <summary className={summary}>{revision?'運賃の根拠を改訂する':'運賃の根拠を登録する'}</summary>
    <form className="space-y-3" onSubmit={e=>{
      e.preventDefault()
      const form=new FormData(e.currentTarget)
      setError('')
      try {save('rate',{...readFields(form,partners),confirmed:form.has('confirmed')})}
      catch (e) {setError(e instanceof Error?e.message:'内容を見直してください。')}
    }}>
      <p className="hub-note">社内で照合するための記録です。価格表、請求金額、顧客向けの見積書は変わりません。</p>
      <Select name="classification" label="確認区分" onChange={setKind}>
        <option value="reference">参考（原資料があり、未確定項目がある）</option>
        <option value="contract">契約（適用条件と保存送料を照合済み）</option>
        {revision && <option value="unconfirmed">根拠を取り下げて未確認に戻す</option>}
      </Select>
      {kind && kind!=='unconfirmed' && <>
        <Field name="source" label="原資料名・版・確認日" maxLength={500} defaultValue={initial.source}/>
        <p className="hub-note">{contract?'根拠がそろった場合に限り契約として記録できます。':'確認できた項目だけを入力してください。未確認は空欄にします。'}</p>
        <div className={row}>
          <ProviderField partners={partners} required={contract} initial={initial.provider_id}/>
          <Choice name="method" label="便種" required={contract} initial={initial.method}>
            <option value="sea">船便</option><option value="air">航空便</option>
          </Choice>
          {term('service','サービス・貨物区分')}{term('applies_on','運賃の適用対象日','date')}
          {term('origin','出発地')}{term('destination','到着地')}
          {term('valid_from','適用開始日','date')}{term('valid_to','適用終了日','date')}
        </div>
        <details>
          <summary className={summary}>過去の参考式との違いを確認</summary>
          <p>旧管理表では箱ごとに縦・横・高さ（cm）の積を5,000で割り、kg単位で切り上げます。箱数を掛け、実重量合計と比べて重い方を使います。</p>
          <p>海源の船便参考式は実重量、容積（m³）×167、21kgのうち最大の値を採用します。確認済み課金重量の切り上げはDQが送り状単位、船・航空DDPが箱単位です。</p>
          <p className="hub-note">現在の契約条件は個別の見積書で確認してください。この参考式は自動適用されません。</p>
        </details>
        {term('formula','料金式（単価・単位・最低料金など）')}
        <div className={row}>
          {term('chargeable_kg','課金重量（kg）','decimal')}{term('rounding','重量・金額の端数処理')}
          {term('included','含まれる費用・税の扱い')}{term('extras','別途加算・例外条件')}
        </div>
        <CurrencyFields required={contract} initial={initial}/>
      </>}
      {error && <p className={alert} role="alert">{error}</p>}
      {kind && <Confirm revision={revision} label={contract?'対象数量の保存送料と契約条件を原資料で照合しました。':'根拠と未確認の項目を確認しました。'}
        action={revision?'新しい版で記録':'運賃の根拠を記録'}/>}
    </form>
  </details>
}

function InvoiceLine({initial,prefix,partners}:{initial?:FormFields;prefix:string;partners:Provider[]}) {
  return <>
    <ProviderField partners={partners} prefix={prefix} initial={initial?.provider_id}/>
    <div className={row}>
      <Field name={prefix+'invoice'} label="請求書番号" maxLength={120} defaultValue={initial?.invoice}/>
      <Field name={prefix+'line'} label="明細番号・配賦番号" maxLength={120} defaultValue={initial?.line}/>
    </div>
    <CurrencyFields prefix={prefix} initial={initial} actual required/>
  </>
}

export function ActualForm({line,partners,save}:Properties) {
  const previous=line.actual?.data.entries??[]
  const [keys,setKeys]=useState(()=>Array.from({length:previous.length||1},(_,i)=>String(i)))
  const [error,setError]=useState('')
  return <details>
    <summary className={summary}>{line.actual?'実費の照合結果を訂正する':'納品済みの実費を照合する'}</summary>
    <p className={note}>この見積行の全便分をまとめて入力します。複数商品にまたがる請求は、配賦が確認できた明細だけを使ってください。追加料金は総額の内数です。</p>
    <form className="mt-3 space-y-3" onSubmit={e=>{
      e.preventDefault()
      const form=new FormData(e.currentTarget)
      setError('')
      try {
        const entries=keys.map(k=>readFields(form,partners,k+'/'))
        save('actual',{entries,reason:text(form,'reason'),confirmed:form.has('confirmed')})
      } catch(e) {setError(e instanceof Error?e.message:'請求明細を見直してください。')}
    }}>
      {keys.map((key,i)=><fieldset className={section} key={key}>
        <legend className="font-bold">明細 {i+1}</legend>
        <InvoiceLine prefix={key+'/'} initial={previous[Number(key)]} partners={partners}/>
        {keys.length>1 && <button type="button" className={ghost} onClick={()=>setKeys(keys.filter(k=>k!==key))}>明細 {i+1} を外す</button>}
      </fieldset>)}
      <button type="button" className={ghost} disabled={keys.length>=100} onClick={()=>setKeys([...keys,crypto.randomUUID()])}>明細を追加</button>
      {error && <p role="alert" className={alert}>{error}</p>}
      <Confirm revision={!!line.actual} label="全便の請求明細、通貨と費用範囲を確認しました。会計への転記は行いません。" action="照合結果を記録"/>
    </form>
  </details>
}
