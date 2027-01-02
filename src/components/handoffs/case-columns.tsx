'use client'

import { useState } from 'react'
import { WorkDialog } from '@/components/ui/work-dialog'
import { allColumns, columnLabels, defaultColumns, moveColumn, required, type Column } from '@/lib/handoffs/workspace'

export function CaseColumns({ columns, pinned, pinSecond, wide, close, apply, defaults=defaultColumns }: {
  defaults?: Column[]; columns: Column[]; pinned: boolean; pinSecond: boolean; wide: boolean; close: () => void
  apply: (query: Record<string,string>) => void
}) {
  const [keys,setKeys] = useState(columns)
  const [pin,setPin] = useState(pinned)
  const [second,setSecond] = useState(pinSecond)
  const [horizontal,setHorizontal] = useState(wide)
  const selected = [...keys,...allColumns.filter(key=>!keys.includes(key))]
  return <WorkDialog title="表示する列と順番" close={close}>
    <section className="case-customize">
      <p>案件名と概要は両端に残ります。上下のボタンで列の位置を調整できます。</p>
      <label><input type="checkbox" checked={pin} onChange={e=>setPin(e.currentTarget.checked)}/>横に動かしても案件名と概要を固定</label>
      <label><input type="checkbox" disabled={!pin} checked={pin && second} onChange={e=>setSecond(e.currentTarget.checked)}/>
        広い画面で2列目（{columnLabels[keys[0]]}）も固定</label>
      <label><input type="checkbox" checked={horizontal} onChange={e=>setHorizontal(e.currentTarget.checked)}/>狭い画面でも横表で表示</label>
      <ol aria-label="列の並び順">
        {selected.map((key,i)=><li key={key}>
          <label><input type="checkbox" disabled={required.includes(key)} checked={keys.includes(key)}
            onChange={e=>setKeys(e.target.checked ? [...keys,key] : keys.filter(k=>k!==key))} />{columnLabels[key]}</label>
          {keys.includes(key) && <>
            <button type="button" aria-label={columnLabels[key]+'を前の列へ'} disabled={i===0}
              onClick={()=>setKeys(moveColumn(keys,key,-1))}>↑</button>
            <button type="button" aria-label={columnLabels[key]+'を次の列へ'} disabled={i===keys.length-1}
              onClick={()=>setKeys(moveColumn(keys,key,1))}>↓</button>
          </>}
        </li>)}
      </ol>
      <footer>
        <button type="button" onClick={()=>{ setKeys(defaults); setPin(true); setSecond(false); setHorizontal(false) }}>初期表示に戻す</button>
        <button type="button" className="work-primary" onClick={()=>apply({
          cols:keys.join('.')===defaults.join('.') ? '' : keys.join('.'), pin:!pin ? 'off' : second ? 'two' : '', wide:horizontal ? '1' : '',
        })}>一覧に反映</button>
      </footer>
    </section>
  </WorkDialog>
}
