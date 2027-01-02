'use client'

import {useRef,useState,type FormEvent} from 'react'
import {WorkDialog} from '@/components/ui/work-dialog'
import {warehouseRoster,recordWarehouseAccess} from '@/lib/actions/warehouse-access'
import {liveWarehouseAccess,type WarehouseChange,type WarehouseRoster} from '@/lib/warehouse/access'

const control='mt-1 block rounded-input border px-3 min-h-11 w-full min-w-0 bg-white text-base'
const link='min-h-11 underline underline-offset-4 disabled:opacity-50 text-sm font-semibold'
const action='min-h-11 px-4 rounded-input text-sm font-bold bg-[var(--ink)] text-white disabled:opacity-50'

export function WarehouseAccess({partnerId}:{partnerId:string}) {
  const [open,setOpen]=useState(false)
  const [data,setData]=useState<WarehouseRoster|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [result,setResult]=useState('')
  const [operatorId,chooseOperator]=useState('')
  const [clientId,chooseClient]=useState('')
  const lock=useRef(false)

  async function load(change?:WarehouseChange) {
    if(lock.current)return
    lock.current=true
    setBusy(true)
    setOpen(true)
    setError('')
    setResult('')
    try {
      const response=change ? await recordWarehouseAccess(crypto.randomUUID(),change) : await warehouseRoster(partnerId)
      setData(response.roster)
      if(response.error)setError(response.error)
      else if(change)setResult(change.decision==='allow'?'担当範囲を保存しました。':'この顧客の担当を解除しました。')
    }catch{
      setData(null)
      setError(change?'保存結果を確認できませんでした。最新の担当範囲を読み直してください。':'担当範囲を取得できませんでした。')
    }finally{
      lock.current=false
      setBusy(false)
    }
  }
  const names=new Map<string,number>()
  for(const c of data?.clients||[])names.set(c.name,(names.get(c.name)||0)+1)
  const display=(c:{name:string;id:string})=>(names.get(c.name)||0)>1?c.name+' （'+c.id.slice(0,8)+'）':c.name
  const person=data?.people.find(x=>x.id===operatorId)
  const customer=data?.clients.find(x=>x.id===clientId)
  const previous=data?.latest.find(x=>x.operatorId===operatorId&&x.clientId===clientId)
  const active=data&&liveWarehouseAccess(previous,data)

  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if(!person||!customer||!data?.active||busy)return
    const values=new FormData(event.currentTarget)
    const revoke=values.get('decision')==='revoke'
    void load({
      partnerId,operatorId,clientId,operator:[person.name,person.email],partner:data.partner,client:customer.name,
      decision:revoke?'revoke':'allow',through:revoke?null:String(values.get('through')||''),
      previous:previous?.id||null,reason:String(values.get('reason')||'').trim(),confirmed:values.has('confirmed'),
    })
  }

  return <>
    <button type="button" onClick={()=>void load()} className={link}>倉庫の担当範囲を確認</button>
    {open&&<WorkDialog title="倉庫の担当範囲" busy={busy} close={()=>{
      if(lock.current)return
      setOpen(false);setData(null);chooseOperator('');chooseClient('')
    }}>
      <div className="space-y-3 text-sm break-words min-w-0 p-4">
        {busy&&<p role="status">{data?'保存した担当範囲を確認中…':'担当範囲を読み込み中…'}</p>}
        {error&&<div role="alert"><p>{error}</p>
          <button type="button" className={link} disabled={busy} onClick={()=>void load()}>最新の担当範囲を読み直す</button>
        </div>}
        {result&&<p role="status">{result}</p>}
        {data&&<>
          <p className="font-semibold">{data.partner}</p>
          {!data.active?<p>取引停止中です。再開後に担当範囲を設定してください。</p>:
           !data.people.length?<p>登録済みの倉庫担当者がいません。担当者が招待を受け取った後に設定してください。</p>:<>
            <label className="block">倉庫の担当者
              <select className={control} disabled={busy} value={operatorId} onChange={e=>{
                chooseOperator(e.currentTarget.value);chooseClient('');setResult('')
              }}>
                <option value="">担当者を選択</option>
                {data.people.map(p=><option key={p.id} value={p.id}>{p.name}（{p.email||'メール未登録'}）</option>)}
              </select>
            </label>
            {person&&<>
              <div>
                <p className="text-[var(--muted)]">現在担当している顧客</p>
                <div className="flex flex-wrap gap-x-3">{data.latest.filter(e=>e.operatorId===person.id&&liveWarehouseAccess(e,data)).map(e=>
                  <button type="button" key={e.id} className={link} disabled={busy} onClick={()=>{chooseClient(e.clientId);setResult('')}}>
                    {data.clients.find(c=>c.id===e.clientId)?.name} ・ {e.through}まで
                  </button>)}
                {!data.latest.some(e=>e.operatorId===person.id&&liveWarehouseAccess(e,data))&&<span>なし</span>}</div>
              </div>
              <label className="block">顧客
                <select className={control} value={clientId} disabled={busy} onChange={e=>{chooseClient(e.target.value);setResult('')}}>
                  <option value="">顧客を選択</option>
                  {data.clients.map(c=><option key={c.id} value={c.id}>{display(c)}</option>)}
                </select>
              </label>
            </>}
            {customer&&person&&<form key={[person.id,customer.id,previous?.id].join('/')} onSubmit={submit}>
              <fieldset disabled={busy} className="min-w-0 space-y-3">
                <p>{active?'有効 ・ '+previous?.through+'まで':previous?.decision==='allow'?'有効期限切れ':'現在の権限なし'}</p>
                {previous&&<details><summary className="py-2 cursor-pointer">前回の確認</summary>
                  <p>{previous.at.slice(0,10)}（UTC） ・ {previous.actor||'所属の変更'} ・ {previous.reason}</p>
                </details>}
                <AccessDecision active={!!active} today={data.today} previous={previous?.through} customer={display(customer)} email={person.email}/>
              </fieldset>
            </form>}
          </>}
        </>}
      </div>
    </WorkDialog>}
  </>
}

function AccessDecision({active,today,previous,customer,email}:{
  active:boolean;today:string;previous?:string|null;customer:string;email:string|null
}) {
  const [revoke,setRevoke]=useState(false)
  return <>
    {active&&<label className="block">変更する内容
      <select name="decision" className={control} onChange={e=>setRevoke(e.target.value==='revoke')}>
        <option value="allow">有効期限を変更</option>
        <option value="revoke">担当を解除</option>
      </select>
    </label>}
    <div className="space-y-3" key={String(revoke)}>
      {!revoke&&<label className="block">有効期限（日本時間・当日まで）
        <input required type="date" name="through" className={control} min={today} defaultValue={active?previous||'':''}/>
      </label>}
      <label className="block">確認した根拠
        <input required maxLength={300} className={control} name="reason" placeholder="保管委託書の参照番号など"/>
      </label>
      <label className="flex gap-2 leading-6">
        <input required type="checkbox" name="confirmed" className="shrink-0 w-5 h-5 mt-0.5"/>
        <span><bdi>{email}</bdi> の担当者について、<bdi>{customer}</bdi> の全期間の在庫と入出庫の閲覧・操作を{revoke?'停止します':'許可します'}。</span>
      </label>
      <button type="submit" className={action} disabled={!email&&!revoke}>{revoke?'担当を解除する':'担当範囲を保存する'}</button>
    </div>
  </>
}
