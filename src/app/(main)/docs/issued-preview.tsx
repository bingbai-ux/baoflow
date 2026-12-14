'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { WorkDialog } from '@/components/ui/work-dialog'
import { readIssuedCopy, type IssuedType } from './issued-copy'

const labels: Record<string,string> = {
  sent:'返答未確認', approved:'承認済み', agreed:'契約成立', returned:'差し戻し', cancelled:'取消済み',
}

export function IssuedPreview({kind,id,deal,href}:{kind:IssuedType; id:string; deal:string; href:string}) {
  const [open,setOpen] = useState(false)
  return <>
    <button type="button" className="copy-open" onClick={()=>setOpen(true)}>発行時の内容</button>
    {open && <WorkDialog side title={kind==='invoice'?'請求書の控え':'見積書の控え'} close={()=>setOpen(false)}>
      <Copy kind={kind} id={id} deal={deal} href={href}/>
    </WorkDialog>}
  </>
}

function Copy({kind,id,deal,href}:{kind:IssuedType; id:string; deal:string; href:string}) {
  const [copy,setCopy] = useState<Awaited<ReturnType<typeof readIssuedCopy>>>()
  const [failed,setFailed] = useState(false)
  useEffect(()=>{
    let active = true
    readIssuedCopy(kind,id,deal).then(value=>{if (active) setCopy(value)}).catch(()=>{if (active) setFailed(true)})
    return () => {active=false}
  },[kind,id,deal])
  return <div className="issued-copy">
    {failed ? <p role="alert">この版の明細を確認できませんでした。案件の記録をご確認ください。</p>
      : !copy ? <p role="status">発行した内容を読み込み中…</p>
        : <>
          <strong>{copy.name}　{labels[copy.status] || '状態未確認'}</strong>
          <p>{copy.client}　{copy.deal}</p>
          <dl>{copy.lines.map((l,i)=><div key={i}><dt>{l.name}</dt>
            {l.values.map((v,k)=><dd key={k}>{v}</dd>)}</div>)}</dl>
          {copy.note && <p>{copy.note}</p>}
        </>}
    <Link className="work-primary" href={href}>現在の案件を開く →</Link>
  </div>
}
