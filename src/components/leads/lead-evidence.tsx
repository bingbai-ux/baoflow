'use client'

import {useEffect,useMemo,useRef,useState,type FormEvent} from 'react'
import {WorkDialog} from '@/components/ui/work-dialog'
import {canLeaveWork} from '@/components/shell/staff-content'
import {readLeadEvidence,saveLeadEvidence} from '@/lib/actions/lead-evidence'
import {persistentRequestId,readPendingRequest,workflowRequestKey} from '@/lib/utils/request-key'
import {dateInJapan} from '@/lib/leads/lead'
import {
  confidence,consent,decisions,formEvidence,purposes,validateInput,
  type Entry,type EvidenceInput,type EvidenceScope,type EvidenceState,type Reference,
} from '@/lib/leads/evidence'
import {box,Choice,Field,hint,label,panel,primary,secondary} from './lead-fields'

function refName(rows:Reference[],id:string|null) {
  if(!id)return ''
  return rows.find(x=>x.id===id)?.name??'登録先を再確認'
}

function RecordDetails({entry,state}:{entry:Entry;state:EvidenceState}) {
  const d=entry.data
  const selected=state.contacts.find(c=>c.id===d.contact_id)
  const contact=d.contact_id&&selected?.tag!==d.contact_tag?'以前の担当者・再確認が必要':selected?.name
  const names=[contact,refName(state.brands,d.brand_id),refName(state.addresses,d.address_id)]
  return <div className="grid gap-1 text-[13px] [overflow-wrap:anywhere]">
    <p>{d.provider||'取得元未確認'} · {d.acquired_on||'取得日未確認'} · {confidence[d.confidence]}</p>
    <p className="whitespace-pre-wrap">{d.basis}</p>
    {names.some(Boolean)&&<p>{names.filter(Boolean).join(' ／ ')}</p>}
    <p>{consent[d.consent]} · {purposes[d.purpose]}{entry.stopped&&' · 連絡停止'}</p>
    {d.restriction&&<p>用途制限　{d.restriction}</p>}
    {d.resume_reason&&<p>解除理由　{d.resume_reason}</p>}
    <p className={hint}>{entry.actor} · {new Date(entry.at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})} · 第{entry.revision}版</p>
  </div>
}

function Selector({title,name,rows,value}:{title:string;name:string;rows:Reference[];value?:string|null}) {
  return <label className={label}>{title}
    <select name={name} defaultValue={value??''} className={box}>
      <option value="">指定なし</option>
      {value&&!rows.some(row=>row.id===value)&&<option value={value} disabled>再選択が必要です</option>}
      {rows.map(row=><option key={row.id} value={row.id}>{row.name} · {row.id.slice(0,8)}</option>)}
    </select>
  </label>
}

export function LeadEvidence({leadId,clientId,actorId}:EvidenceScope) {
  const scope=useMemo(()=>({leadId,clientId,actorId}),[leadId,clientId,actorId])
  return <EvidencePanel key={actorId+leadId+clientId} scope={scope}/>
}

function EvidencePanel({scope}:{scope:EvidenceScope}) {
  const [state,setState]=useState<EvidenceState>()
  const [error,setError]=useState('')
  const [pending,setPending]=useState(false)
  const [editing,setEditing]=useState(false)
  const [loading,setLoading]=useState(true)
  const [retry,setRetry]=useState(0)
  const [result,setResult]=useState('')
  const key=workflowRequestKey(scope.actorId,'lead-evidence:'+scope.leadId)
  const refresh=()=>{setState(undefined);setLoading(true);setError('');setRetry(x=>x+1)}
  useEffect(()=>{
    let cancelled=false
    async function load() {
      try {
        const earlier=readPendingRequest(sessionStorage,key)
        const data=await readLeadEvidence(scope,null,earlier?.id)
        if(cancelled)return
        if(earlier && data.receipt!==null) {
          sessionStorage.removeItem(key)
          setResult('保存を履歴で確認しました')
        }
        setPending(!!earlier && data.receipt===null)
        setState(data)
      } catch {
        if(!cancelled)setError('履歴を確認できません。営業案内を保留し、読み直してください。')
      } finally {if(!cancelled)setLoading(false)}
    }
    void load()
    return ()=>{cancelled=true}
  },[key,scope,retry])
  const head=state?.history[0]
  const last=state?.history.at(-1)?.revision
  async function more() {
    if(!state || !last || loading)return
    setLoading(true)
    try {
      const data=await readLeadEvidence(scope,last)
      if(state.revision!==data.revision || state.leadVersion!==data.leadVersion || data.history[0]?.revision!==last-1)
        throw Error()
      setState({...data,history:[...state.history,...data.history]})
    } catch {setError('履歴が更新されたか取得に失敗しました。最新版を読み直してください。')}
    finally {setLoading(false)}
  }
  const decision=state&&!pending&&!error?state.decision:'unknown'
  return <details className={panel+' min-w-0'}>
    <summary className="min-h-11 cursor-pointer text-[14px] font-semibold">
      顧客情報の根拠と利用範囲
      <span role="status" className={'mt-1 block text-[13px] '+(decision==='stopped'?'text-[var(--red)]':'')}>
        {loading?'確認中…':decisions[decision]}
      </span>
    </summary>
    <div className="mt-3 grid min-w-0 gap-3">
      {error&&<p role="alert" className="text-[13px]">{error}</p>}
      {result&&<p role="status" className={hint}>{result}</p>}
      {state && (head?<RecordDetails entry={head} state={state}/>:<p className={hint}>根拠は未登録です。</p>)}
      {decision==='stopped'&&!head?.stopped&&<p className={hint}>別の記録で同じ会社または連絡先が停止中です。このリードでは解除できません。</p>}
      {pending&&<div className="grid gap-1">
        <p role="alert" className={hint}>前回の保存が未確認です。履歴を読み直してください。</p>
        <button type="button" className={secondary} onClick={()=>{
          if(window.confirm('保存済みの履歴にないことを確認しましたか？')) {
            sessionStorage.removeItem(key);refresh()
          }
        }}>履歴を確認済み・新しく入力</button>
      </div>}
      <div className="flex flex-wrap gap-2">
        {state&&!error&&!pending&&<button type="button" className={secondary} disabled={loading} onClick={()=>setEditing(true)}>
          {head?'根拠・利用範囲を更新':'取得情報を記録'}
        </button>}
        <button type="button" className={secondary} disabled={loading} onClick={refresh}>履歴を読み直す</button>
      </div>
      {state&&state.history.length>1&&<details>
        <summary className="min-h-11 cursor-pointer text-[13px]">以前の記録</summary>
        <ol className="divide-y divide-[var(--line)]">{state.history.slice(1).map(row=>
          <li key={row.revision} className="py-3"><RecordDetails entry={row} state={state}/></li>)}</ol>
        {last!=null&&last>1&&<button className={secondary} type="button" disabled={loading||!!error} onClick={more}>さらに表示</button>}
      </details>}
    </div>
    {editing&&state&&<EvidenceEditor scope={scope} state={state} storageKey={key}
      close={message=>{setEditing(false);setResult(message);refresh()}}/>}
  </details>
}

function EvidenceEditor({scope,state,storageKey,close}:{
  scope:EvidenceScope;state:EvidenceState;storageKey:string;close:(message:string)=>void
}) {
  const old=state.history[0], d=old?.data
  const [dirty,setDirty]=useState(false)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [hold,setHold]=useState(!!old?.stopped)
  const [contact,setContact]=useState(d?.contact_id??'')
  const [frozen,setFrozen]=useState<EvidenceInput>()
  const running=useRef(false)
  const changed=!!d && (contact!==(d.contact_id??'') || state.contacts.find(row=>row.id===contact)?.tag!==(d.contact_tag??undefined))
  function update(event:FormEvent<HTMLFormElement>) {
    setDirty(true);setError('')
    const f=new FormData(event.currentTarget)
    setContact(String(f.get('contact_id')??''))
    setHold(f.has('stopped')||f.get('consent')==='denied'||f.get('purpose')==='none')
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if(running.current)return
    running.current=true
    setError('');setBusy(true)
    try {
      const input=frozen??{...scope,revision:state.revision,leadVersion:state.leadVersion,
        data:formEvidence(new FormData(event.currentTarget),state)}
      validateInput(input)
      const id=await persistentRequestId(sessionStorage,storageKey,input)
      const answer=await saveLeadEvidence(id,input).catch(()=>null)
      if(!answer || (!answer.saved&&answer.uncertain)) {
        setFrozen(input);setError('保存結果が未確認です。同じ内容で再試行するか、閉じて履歴を確認してください。')
        return
      }
      sessionStorage.removeItem(storageKey)
      setFrozen(undefined)
      if(answer.saved)close('第'+answer.revision+'版を記録しました')
      else setError(answer.error)
    } catch(e){setError(e instanceof Error?e.message:'記録内容を確認してください')}
    finally {running.current=false;setBusy(false)}
  }
  return <WorkDialog title="顧客情報と連絡の可否" side busy={busy}
    close={()=>{if(!running.current && (!dirty || !!frozen || canLeaveWork()))close('')}}>
    <form data-case-unsaved={dirty} onSubmit={submit} onChange={update} aria-busy={busy}>
      <fieldset className="grid min-w-0 gap-3 p-4" disabled={busy||!!frozen}>
        <label className="flex min-h-11 items-center gap-2 text-sm font-semibold">
          <input name="stopped" type="checkbox" defaultChecked={!!old?.stopped}/>
          連絡を停止する
        </label>
        <p className={hint}>同じ会社と同じ連絡先への営業案内を止めます。同意の拒否や利用不可も停止として残ります。</p>
        <Field name="provider" title="取得元・提供者" value={d?.provider} length={160}/>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Field name="acquired_on" title="取得日" type="date" value={d?.acquired_on} max={dateInJapan()}/>
          <Choice name="confidence" title="情報の確度" choices={confidence} value={d?.confidence??'unknown'}/>
        </div>
        <label className={label}>取得・確認の根拠
          <textarea required name="basis" maxLength={600} rows={2} className={box+' py-2'} defaultValue={d?.basis}/>
        </label>
        {scope.clientId?<div className="grid min-w-0 gap-3">
          <Selector title="取引先の担当者" name="contact_id" rows={state.contacts} value={d?.contact_id}/>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <Selector title="対象ブランド" name="brand_id" rows={state.brands} value={d?.brand_id}/>
            <Selector title="納品先・拠点" name="address_id" rows={state.addresses} value={d?.address_id}/>
          </div>
        </div>:<p className={hint}>取引先と関連付けるまで営業案内は保留です。連絡停止は先に記録できます。</p>}
        {changed&&<p className={hint}>担当者の選択または連絡先が変わりました。同意を再確認してください。</p>}
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Choice key={contact} name="consent" title="本人の同意" choices={consent}
            value={changed||(old?.stopped&&d?.consent==='granted')?'unknown':d?.consent??'unknown'}/>
          <Choice name="purpose" title="利用できる範囲" choices={purposes} value={d?.purpose??'unknown'}/>
        </div>
        <Field name="restriction" title="用途制限（あれば記入）" length={300} value={d?.restriction}/>
        <p className={hint}>制限の記載がある場合、営業案内は保留します。ここから連絡は送りません。</p>
        {old?.stopped&&!hold&&<Field name="resume_reason" title="停止解除の根拠" required length={300}/>}
      </fieldset>
      <div className="sticky bottom-0 grid gap-2 border-t bg-white p-4">
        {error&&<p role="alert" className="text-[13px]">{error}</p>}
        <button type="submit" className={primary} disabled={busy}>
          {busy?'保存中…':frozen?'同じ内容で再試行':old?.stopped&&!hold?'解除理由を記録して停止を解除':'利用範囲を記録'}
        </button>
      </div>
    </form>
  </WorkDialog>
}
