'use client'

import { useState, useEffect } from 'react'
import { useSearchParams } from 'next/navigation'
import { createPortal } from 'react-dom'
import dynamic from 'next/dynamic'

const Panel=dynamic(()=>import('./work-log').then(m=>m.LedgerPanel),{
  loading:()=><p className="fixed top-4 left-4 bg-white p-3 shadow-lg" role="status">社内記録を読み込んでいます…</p>,
})

export function WorkLog({deal,code}:{deal:string;code:string}) {
  const params=useSearchParams()
  const [open,show]=useState(false)
  const source=params.get('worklog')==='reply'?params.get('source'):null
  useEffect(()=>{if(source)show(true)},[source])
  return <>
    <button type="button" className="ux-text-action min-h-11" onClick={()=>show(true)}>作業時間・応答・原価を記録</button>
    {open&&createPortal(<Panel key={deal} deal={deal} code={code} source={source} close={()=>show(false)} />,document.body)}
  </>
}
