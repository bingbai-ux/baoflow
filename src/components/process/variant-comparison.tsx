'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { Copy, Pencil } from 'lucide-react'
import type { PackageSpec } from '@/lib/process/package-spec'
import { compareSpecifications, specAttributes } from '@/lib/process/variant-comparison'
import styles from './variant-comparison.module.css'

export function SpecificationList({spec}:{spec:PackageSpec}){
  const rows=specAttributes(spec)
  return rows.length?<dl className={styles.attributes}>{rows.map(row=>
    <div key={row.id}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>:<p>登録された仕様項目はありません。</p>
}

type Column={
  id:string; name:string; specification?:PackageSpec|null; summary:string; notes:string; quantities:string
}

function MissingFields({value,common,name}:{value:string;common:boolean;name:string}){
  const fields=value.split('\n')
  return <details className={styles.missing}>
    <summary><span className={common?'':'sr-only'}>{common?'全案共通':name}　</span>{fields.length}項目</summary>
    <ul>{fields.map((field,i)=><li key={i}>{field}</li>)}</ul>
  </details>
}

type Props={
  columns:Column[];product:string;edit?:(index:number)=>void;copy?:(index:number)=>void
}

export function VariantComparison(props:Props){
  const [show,setShow]=useState(false)
  return <details className={styles.panel} onToggle={event=>setShow(event.currentTarget.open)}>
    <summary>仕様案 {props.columns.length}件を比較</summary>
    {show&&<Matrix {...props}/>}
  </details>
}

function Matrix({columns,product,edit,copy}:Props){
  const id=useId()
  const box=useRef<HTMLDivElement>(null)
  const [overflow,showHint]=useState(false)
  useEffect(()=>{
    const element=box.current
    if(!element)return
    const observer=new ResizeObserver(()=>showHint(element.clientWidth<element.scrollWidth-1))
    observer.observe(element)
    return ()=>observer.disconnect()
  },[columns.length])
  const rows=compareSpecifications(columns)
  const [expanded,expand]=useState(false)
  const changed=rows.filter(r=>r.different&&r.id!=='issues').length
  const priority=(key:string)=>['quantity','issues','revision','notes'].includes(key)
  const canLimit=rows.length>6&&changed>0&&rows.some(row=>!row.different&&!priority(row.id))
  const visible=canLimit&&!expanded?rows.filter(row=>row.different||priority(row.id)):rows
  return <>
    <p>全案がお客様の確認対象です。工場ごとに依頼する案を選べます。</p>
    <div className={styles.tools}>
      <strong>{changed?'異なる項目 '+changed+'件':'登録内容に差はありません'}</strong>
      {canLimit&&<label><input type="checkbox" checked={expanded} onChange={event=>expand(event.currentTarget.checked)}
        aria-controls={id}/>共通の項目も表示</label>}
    </div>
    {overflow&&<p className="mb-2 text-xs">左右にスクロールして他の案も確認できます。</p>}
    <div className={styles.scroll} ref={box} role="region" aria-label={product+'の比較表'} tabIndex={0}>
      <table id={id} aria-label="仕様と見積数量の比較" style={{minWidth:84+columns.length*108}}>
        <colgroup><col className={styles.label}/>{columns.map(c=><col key={c.id}/>)}</colgroup>
        <thead><tr><th scope="col">比較項目</th>{columns.map((c,i)=><th key={c.id} scope="col">
          <b id={id+'-'+i}>{c.name}<span className="sr-only">（顧客確認の対象）</span></b>
          {(copy||edit)&&<div className={styles.buttons}>
            {edit&&<button type="button" onClick={()=>edit(i)} aria-label="この案を編集" aria-describedby={id+'-'+i}>
              <Pencil size={13} aria-hidden/>編集
            </button>}
            {copy&&<button type="button" onClick={()=>copy(i)} aria-label="この仕様を複製" aria-describedby={id+'-'+i}>
              <Copy size={13} aria-hidden/>複製
            </button>}
          </div>}
        </th>)}</tr></thead>
        <tbody>{visible.map(row=><tr key={row.id}>
          <th scope="row" className={row.different?styles.changed:''}>
            {row.label}{row.different&&<span className="sr-only">（案による違いあり）</span>}
          </th>
          {row.id==='issues'&&!row.different&&row.values[0]?
            <td colSpan={columns.length} className={styles.filling}>
              <MissingFields value={row.values[0]} common name=""/>
            </td>:row.values.map((value,i)=><td key={columns[i].id}
              className={value===null?styles.empty:row.id==='issues'?styles.filling:row.id==='revision'?styles.attention:row.id==='quantity'?styles.strong:''}>
              {row.id==='issues'&&value?<MissingFields value={value} common={false} name={columns[i].name}/>:
                value??(row.id==='issues'&&columns[i].specification?'指摘なし':'未記録')}
            </td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </>
}
