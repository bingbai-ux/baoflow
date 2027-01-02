'use client'

import {useEffect,useState,useTransition} from 'react'
import {useRouter} from 'next/navigation'
import {useFactoryText} from '@/lib/hooks/use-factory-text'
import {proofState,type Proof,type DocumentScope,type Drawing} from '@/lib/process/artwork'
import {readProofs,reviewProof} from '@/lib/actions/artwork'

const endpoint='/external/packaging-file'
const labelClass='block text-[13px] font-semibold'
const inputClass='block w-full min-w-0 rounded-[10px] border border-[#E2E1DA] bg-white px-3 py-2.5 text-base font-normal'
const action='ux-secondary min-h-11 max-w-full whitespace-normal'
const box='my-3 min-w-0 space-y-2 rounded-card border border-[#E2E1DA] bg-white p-3 text-[13px] break-words [overflow-wrap:anywhere]'

export function ReadOriginal({drawing,token,label,onRead}:{drawing:Drawing;token?:string;label?:string;onRead?:()=>void}){
  const t=useFactoryText()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  async function download(){
    if(busy)return
    setBusy(true);setError('')
    try{
      const res=await fetch(endpoint,{method:'POST',headers:{'X-BAO-File':'read','Content-Type':'application/json'},
        referrerPolicy:'no-referrer',cache:'no-store',body:JSON.stringify({id:drawing.id,token})})
      if(!res.ok){setError((await res.json()).error);return}
      const file=await res.blob()
      if(!file.size||res.headers.get('X-BAO-Digest')!==drawing.sha256)throw new Error('integrity')
      const hash=await crypto.subtle.digest('SHA-256',await file.arrayBuffer())
      if(Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('')!==drawing.sha256)throw new Error('integrity')
      const link=document.createElement('a')
      const ext=file.type==='image/png'?'png':file.type==='image/jpeg'?'jpg':'pdf'
      link.download='BAO-'+drawing.id+'.'+ext
      link.href=URL.createObjectURL(file);link.click()
      setTimeout(()=>URL.revokeObjectURL(link.href),30000)
      onRead?.()
    }catch{setError(t('原本を確認できません。再試行してください。','无法核对原件，请重试。'))}
    finally{setBusy(false)}
  }
  return <span className="block">
    <button type="button" className="ux-text-action min-h-11" disabled={busy} onClick={download}>{busy?t('原本を照合中…','正在核对…'):(label||t('図面をダウンロード','下载图纸'))+' · '+drawing.version}</button>
    {error&&<span className="block" role="alert">{error}</span>}
  </span>
}

export function DocumentUpload({scope,version,refresh}:{scope:DocumentScope;version?:string;refresh?:()=>void}){
  const t=useFactoryText()
  const router=useRouter()
  const [key,setKey]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [saved,setSaved]=useState<Drawing|null>(null)
  const proof=!!scope.orderId
  async function submit(form:HTMLFormElement){
    if(busy)return
    const payload=new FormData(form)
    const requestId=key||crypto.randomUUID()
    setKey(requestId);setBusy(true);setError('')
    for(const [k,v] of Object.entries(scope))if(v)payload.set(k,v)
    payload.set('requestId',requestId)
    if(version)payload.set('version',version)
    try{
      const res=await fetch(endpoint,{method:'POST',headers:{'X-BAO-File':'upload'},referrerPolicy:'no-referrer',body:payload})
      const data=await res.json()
      if(!res.ok){
        if(res.status===409)setKey('') // definite rejection, never reuse its discarded object id
        setError(data.error);return
      }
      setSaved(data)
      if(refresh)refresh()
      else router.refresh()
    }catch{setError(t('登録結果が不明です。同じ内容で再試行してください。','无法确认上传结果，请使用相同文件重试。'))}
    finally{setBusy(false)}
  }
  if(saved)return <div role="status">{t('登録しました。','已上传。')}<ReadOriginal drawing={saved} label={proof?t('校正をダウンロード','下载校样'):undefined}/></div>
  return <form className="space-y-2" onSubmit={e=>{e.preventDefault();void submit(e.currentTarget)}}>
    {!version&&<label className={labelClass}>{t('校正版番号','校样版本号')}
      <input className={inputClass} name="version" required disabled={busy} maxLength={80} placeholder="V1"/></label>}
    <label className={labelClass}>{proof?t('校正ファイル','校样文件'):t('図面ファイル','图纸文件')+' · '+version}
      <input name="file" type="file" className="block min-h-11 w-full min-w-0 max-w-full py-2 text-[13px]" disabled={busy} accept="image/jpeg,image/png,application/pdf" required/></label>
    <p className="hub-note">PDF / PNG / JPEG · {t('4MB以内。顧客と工場が閲覧します。社内資料や価格表は含めないでください。','不超过4MB。客户和工厂均可查看，请勿附上内部资料或价格表。')}</p>
    {error&&<p role="alert">{error}</p>}
    <button type="submit" className={action} disabled={busy}>{busy?t('登録中…','正在上传…'):proof?t('校正版を登録','上传校样'):t('図面を登録','上传图纸')}</button>
  </form>
}

function Review({row,refresh,readOnly}:{row:Proof;refresh:()=>void;readOnly:boolean}){
  const t=useFactoryText()
  const {latest,waiting,returned,complete,canReview,canUpload}=proofState(row)
  const [opened,setOpened]=useState('')
  const [choice,setChoice]=useState<'approve'|'return'|null>(null)
  const [basis,setBasis]=useState('')
  const [error,setError]=useState('')
  const [busy,begin]=useTransition()
  const role=(v:string)=>v==='client'?t('顧客','客户'):t('工場','工厂')
  const detail=(item:Proof['history'][number],current:boolean)=><div key={item.id} className="border-t border-[#E2E1DA] py-2">
    <ReadOriginal drawing={{id:item.id,version:item.version,sha256:item.digest}} label={t('校正をダウンロード','下载校样')} onRead={current?()=>setOpened(item.id):undefined}/>
    <p className="hub-note">{new Date(item.at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})} JST · {t('照合番号','核对编号')} {item.digest.slice(0,12)}</p>
    {item.decisions.map(d=><p className="mt-1" key={d.party}><b>{role(d.party)} · {d.verdict==='approve'?t('承認','已批准'):t('差し戻し','需修改')}</b>　{d.basis} <span className="hub-note">{new Date(d.at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})} JST</span></p>)}
  </div>
  return <section className={box} aria-label={t('入稿・校正','印刷校样')}>
    <h3 className="font-bold text-[15px]">{t('入稿・校正','印刷校样')} · {row.label}</h3>
    <p className="font-semibold">{complete?t('同じ校正版を顧客と工場が承認済みです。','客户与工厂已批准同一版校样。'):returned?t('差し戻し済み。修正版を登録してください。','已退回，请上传修正版。'):latest?waiting.map(role).join('・')+t('の確認待ち','待确认'):t('顧客・工場で確認する校正版を登録してください。','请上传需要客户和工厂确认的校样。')}</p>
    {row.diagram&&<ReadOriginal drawing={row.diagram}/>}
    {latest&&detail(latest,true)}
    {!readOnly&&canUpload&&<DocumentUpload scope={{dealId:row.dealId,variantId:row.variantId,revision:row.revision,orderId:row.orderId}} refresh={refresh}/>}
    {!readOnly&&canReview&&(opened!==latest.id?<p className="hub-note">{t('ファイルを取得して印刷内容を確認すると回答できます。','请先下载并核对印刷内容，再提交回复。')}</p>:
      <div className="space-y-2">
        <div className="flex flex-wrap gap-2">
          {(['approve','return'] as const).map(c=><button type="button" key={c} disabled={busy} aria-pressed={choice===c} onClick={()=>setChoice(c)} className={action+' aria-pressed:ring-2'}>{c==='approve'?t('この版を承認','批准此版'):t('修正を依頼','要求修改')}</button>)}
        </div>
        {choice&&<form className="space-y-2" onSubmit={e=>{
          e.preventDefault()
          begin(async()=>{
            const problem=await reviewProof(latest.id,latest.digest,choice,basis)
            if(problem){setError(problem);return}
            setChoice(null);refresh()
          })
        }}>
          <label className={labelClass}>{choice==='approve'?t('確認した点','已核对项目'):t('修正する箇所','修改要求')}
            <textarea className={inputClass} value={basis} required disabled={busy} maxLength={500} onChange={e=>setBasis(e.target.value)}/></label>
          <p className="hub-note">{t('回答は顧客と工場に共有され、確定後は取り消せません。','答复将与客户及工厂共享，提交后无法撤回。')}</p>
          <button type="submit" className="ux-primary min-h-11" disabled={busy||!basis.trim()}>{busy?t('記録中…','正在保存…'):latest.version+' · '+(choice==='approve'?t('承認を確定','确认批准'):t('差し戻しを確定','确认退回'))}</button>
        </form>}
        {error&&<p role="alert">{error}</p>}
      </div>)}
    {row.history.length>1&&<details><summary className="cursor-pointer py-3">{t('前の版と回答','历史版本与答复')} · {row.history.length-1}</summary>{row.history.slice(1).map(x=>detail(x,false))}</details>}
  </section>
}
export function ProofPanel({dealId,orderId,audience,readOnly=false}:{dealId?:string;orderId?:string;audience:Proof['role'];readOnly?:boolean}){
  const t=useFactoryText()
  const [version,reload]=useState(0)
  const [data,set]=useState<{key:string;rows:Proof[];error:string|null}>()
  const key=[dealId,orderId,audience,version].join('/')
  const router=useRouter()
  const refresh=()=>{reload(v=>v+1);router.refresh()}
  useEffect(()=>{
    let active=true
    readProofs(dealId??null,orderId??null).then(r=>{if(active)set({key,...r})}).catch(()=>{if(active)set({key,error:'unavailable',rows:[]})})
    return ()=>{active=false}
  },[dealId,orderId,key])
  if(data?.key!==key)return <p role="status" className="py-2 text-sm">{t('校正を確認中…','正在核对校样…')}</p>
  if(data.error||!data.rows.length||data.rows.some(r=>r.role!==audience))return <div className={box} role="alert">{t('校正履歴が確認できません。対象の発注と権限をご確認ください。','无法读取校样，请确认订单和权限。')} <button type="button" className={action} onClick={refresh}>{t('再試行','重试')}</button></div>
  return <>{data.rows.map(row=><Review key={row.orderId} row={row} refresh={refresh} readOnly={readOnly}/>)}</>
}
