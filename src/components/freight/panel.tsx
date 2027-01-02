'use client'

import { useRef, useState } from 'react'
import { alert, button, field, ghost, note, section } from '@/components/fulfillment/form'
import { readFreight, saveFreight } from '@/lib/actions/freight'
import {
  amount, canEdit, classNames, prompts, readable, type Command, type Freight,
  type FreightLine, type Kind,
} from '@/lib/freight/model'
import { ActualForm, RateForm } from './forms'

function RateDetails({line}:{line:FreightLine}) {
  const t=line.rate?.data
  const b=line.expected.basis
  return <details>
    <summary className="min-h-11 cursor-pointer py-3 font-bold">送料の内訳と適用条件</summary>
    <p>価格表と同じ3欄の合計です。1個あたりの金額ではありません。</p>
    <p>送料 {amount(b.freight,'USD')} ／ 中国国内 {amount(b.domestic,'USD')} ／ 工場算出 {amount(b.factory,'USD')}</p>
    {t?.source ? <dl className="mt-2 grid gap-2 sm:grid-cols-2">
      {[
        ['確認資料',t.source],['物流会社',t.provider_name],
        ['便種',t.method==='sea'?'船便':t.method==='air'?'航空便':null],['サービス・貨物区分',t.service],
        ['出発地',t.origin],['到着地',t.destination],['適用期間',`${t.valid_from||'未確認'} 〜 ${t.valid_to||'未確認'}`],
        ['対象日',t.applies_on],['料金式',t.formula],['課金重量',amount(t.chargeable_kg,'kg')],
        ['端数処理',t.rounding],['原資料の総額',amount(t.total,t.currency)],
        ['含まれる費用・税',t.included],['別途加算・例外',t.extras],
        ...(t.conversion?[['換算根拠',t.conversion]]:[]),
      ].map(([label,value])=><div key={label}><dt className="hub-note">{label}</dt><dd>{value||'未確認'}</dd></div>)}
    </dl> : <p className="hub-note">未確認の金額を契約運賃として扱いません。</p>}
  </details>
}

function Comparison({line}:{line:FreightLine}) {
  const {actual,expected}=line
  if (!expected.plans) return null
  return <>
    <p>検収済み {expected.plans.length}便 ／ {expected.plans.map(p=>p.number+' '+p.quantity.toLocaleString('ja-JP')+expected.basis.unit).join('、')}</p>
    {actual && <div className={section}>
      <h4 className="font-bold">実費照合 v{actual.version} ／ {amount(actual.totals.actual_usd,'USD')}</h4>
      <p>{line.classification==='contract'?'差額':'参考差額'}（実費 − 保存送料） {amount(actual.totals.variance_usd,'USD')}</p>
      {!actual.totals.actual_usd && <p className="hub-note">換算根拠のない明細があるため、異なる通貨を合算していません。</p>}
      {line.classification==='unconfirmed' && <p className="hub-note">提示時の運賃根拠が未確認のため、差額を確定できません。</p>}
      <details>
        <summary className="min-h-11 cursor-pointer py-3">照合した請求明細</summary>
        {actual.data.entries.map((e,index)=><div key={index} className="border-t border-[#E2E1DA] py-2">
          <strong>{e.provider_name} ／ {e.invoice}・{e.line}</strong>
          <p>総額 {amount(e.total,e.currency)} ／ うち追加分 {amount(e.extra,e.currency)}</p>
          {e.currency!=='USD' && <p>換算 {amount(e.usd,'USD')} ／ {e.conversion||'根拠未確認'}</p>}
        </div>)}
      </details>
    </div>}
  </>
}

export function FreightSummary({line,archived}:{line:FreightLine;archived:boolean}) {
  const {basis,state}=line.expected
  return <>
    <div className={note}>
      <strong>{line.round ? `提示 第${line.round}回` : '保存送料'} ／ {amount(basis.saved_usd,'USD')}</strong>
      <p>{classNames[line.classification]}{line.rate && ' v'+line.rate.version}
        {line.rate?.data.provider_name && ' ・ '+line.rate.data.provider_name}</p>
      {line.classification==='expired' && <p>期限内の資料を再確認してください。</p>}
      {line.expected.head && !line.rate && <p>この価格版に対応する運賃の根拠がありません。</p>}
    </div>
    {archived ? <p>アーカイブ済みのため、記録の閲覧のみです。</p>
      : <p>{state==='actual' && line.actual?'照合済みです。訂正する場合は根拠と理由を残してください。':prompts[state]}</p>}
    <RateDetails line={line}/>
    <Comparison line={line}/>
    {line.history.length>0 && <details>
      <summary className="min-h-11 cursor-pointer py-3 font-bold">記録の履歴（直近10件）</summary>
      {line.history.map(h=><div key={h.kind+h.revision} className="border-t border-[#E2E1DA] py-2">
        <p>{new Date(h.at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})} JST ／ {h.by}</p>
        <p>{h.classification?classNames[h.classification]:'実費照合'} v{h.revision} ・
          {amount(h.kind==='rate'?h.saved_usd:h.actual_usd,'USD')} {h.reference}</p>
        {h.note && <p>改訂理由　{h.note}</p>}
      </div>)}
    </details>}
  </>
}

function Panel({dealId}:{dealId:string}) {
  const [data,setData]=useState<Freight>()
  const [selected,setSelected]=useState('')
  const [busy,setBusy]=useState<'read'|'write'|null>(null)
  const [error,setError]=useState('')
  const [message,setMessage]=useState('')
  const [pending,setPending]=useState<Command>()
  const writing=useRef(false)
  const status=useRef<HTMLDivElement>(null)
  const current=data?.rows.find(r=>r.id===selected)

  async function load(id:string,success='') {
    setBusy('read')
    setData(undefined)
    setError('')
    setMessage(success)
    setPending(undefined)
    try {
      const result=await readFreight(dealId)
      if (!result.data) {setError(result.error);return}
      const rows=result.data.rows
      const next=id ? rows.find(r=>r.id===id) :
        rows.find(r=>r.expected.state==='actual'&&!r.actual) ?? rows.find(r=>r.expected.state==='rate'&&!r.rate) ?? rows[0]
      setData(result.data)
      setSelected(next?.id??'')
      if (id && !next) setError('選択中の見積行が見つかりません。対象を選び直してください。')
    } catch {
      setError('運賃を取得できません。読み直してください。')
    } finally {setBusy(null)}
  }
  async function send(command:Command) {
    if (writing.current) return
    writing.current=true
    setError('')
    setMessage('')
    setBusy('write')
    try {
      const response=await saveFreight(command)
      if (response.state==='saved') await load(command.quoteId,'記録しました。')
      else {
        setError(response.error)
        setPending(response.state==='unknown'?command:undefined)
      }
    } catch {
      setPending(command)
      setError('保存結果が未確認です。同じ内容で再確認してください。')
    } finally {
      writing.current=false
      setBusy(null)
      status.current?.focus()
    }
  }
  const save=(kind:Kind,input:Record<string,unknown>)=>{
    if (!current || busy || pending) return
    void send({kind,dealId,input,quoteId:current.id,expected:current.expected,id:crypto.randomUUID()})
  }
  const edit=data && current && canEdit(current,data.archived)
  return <details className={section+' my-3 text-sm leading-relaxed text-[#351E28] [overflow-wrap:anywhere]'}
    onToggle={e=>{if(e.target===e.currentTarget && e.currentTarget.open && !busy && !pending) void load(selected)}}>
    <summary className="min-h-11 cursor-pointer py-3 font-bold">運賃の根拠・実費照合（社内専用）</summary>
    <div ref={status} tabIndex={-1} className="scroll-mt-24 focus:outline-none">
      {message && <p role="status">{message}</p>}
      {busy && <p role="status">{busy==='read'?'運賃を読込中…':'記録中…'}</p>}
      {error && <p className={alert} role="alert">{error}</p>}
      {!busy && <div className="mt-2 flex flex-wrap gap-2">
        {pending && <button type="button" className={button} onClick={()=>void send(pending)}>同じ内容で再確認</button>}
        <button type="button" className={ghost} onClick={()=>void load(selected)}>{error?'読み直す':'最新に更新'}</button>
      </div>}
    </div>
    {data && !data.rows.length && <p>見積数量が未登録です。商品と数量を先に保存してください。</p>}
    {data && data.rows.length>0 && <fieldset disabled={!!busy||!!pending} className="min-w-0 space-y-3">
      <label className="grid min-w-0 gap-1 font-bold">商品・数量別の見積
        <select className={field} value={selected} onChange={e=>{setSelected(e.target.value);setMessage('');setError('')}}>
          {!current && <option value="">対象を選んでください</option>}
          {data.rows.map(r=>{
            const b=r.expected.basis
            return <option key={r.id} value={r.id}>
              {r.product} {r.variant} ／ {readable(String(b.quantity))}{b.unit||'（単位未確認）'} ／ {r.factory||'工場未登録'} v{r.version} ／ {classNames[r.classification]}
            </option>
          })}
        </select>
      </label>
      {current && <div key={current.id} className="space-y-3">
        <FreightSummary line={current} archived={data.archived}/>
        {edit==='rate' && <RateForm partners={data.partners} line={current} save={save}/>}
        {edit==='actual' && <ActualForm partners={data.partners} line={current} save={save}/>}
      </div>}
    </fieldset>}
  </details>
}

export function FreightPanel({dealId}:{dealId:string}) {
  return <Panel key={dealId} dealId={dealId}/>
}
