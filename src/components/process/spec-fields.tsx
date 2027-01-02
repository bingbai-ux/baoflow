'use client'

import { useState } from 'react'
import {
  displayedFields, emptySpec, SPEC_TEMPLATES, specIssues,
  type PackageSpec, type SpecKind,
} from '@/lib/process/package-spec'

const button='ux-secondary'
export function SpecFields({value,change,locked,film}:{
  value:PackageSpec|null;change:(value:PackageSpec|null)=>void;locked:boolean;film:boolean
}) {
  const [warning,setWarning]=useState('')
  const choose=(kind:SpecKind)=>{
    if (value?.template===kind) return
    if(value&&(Object.keys(value.fields).length||value.extra.length||value.drawing)){
      setWarning('入力済みの項目を残すには、別の仕様案で追加してください。')
      return
    }
    setWarning('')
    change(emptySpec(kind))
  }
  const issues=value?specIssues(value):[]
  return <div className="spec-sheet" tabIndex={-1} id="spec-sheet">
    <div className="spec-tabs" role="group" aria-label="仕様テンプレート">
      {(Object.keys(SPEC_TEMPLATES) as SpecKind[]).map(k=><button key={k} type="button"
        aria-pressed={value?.template===k} className={button} onClick={()=>choose(k)}
        disabled={locked&&value?.template!==k||film&&k!=='film'}>{SPEC_TEMPLATES[k]}</button>)}
    </div>
    {warning&&<p role="alert">{warning}</p>}
    {value&&<>
      {value.template!=='film'&&<div className="spec-fields">
        {displayedFields(value).map(f=>{
          const selected=value.fields[f.id]??''
          const update=(next:string)=>{
            const fields={...value.fields,[f.id]:next}
            if (f.id==='coating'&&next!=='その他') delete fields.coatingDetail
            change({...value,fields})
          }
          return <label key={f.id}>{f.label}{f.unit&&'（'+f.unit+'）'}
            {f.type==='choice'?<select value={selected} onChange={e=>update(e.target.value)}>
              <option value="">未確認</option>
              {f.options?.map(opt=><option key={opt}>{opt}</option>)}
            </select>:<input inputMode={f.type==='decimal'?'decimal':f.type==='integer'?'numeric':'text'} maxLength={1000}
              placeholder="未確認" value={selected} onChange={e=>update(e.target.value)}/>}
          </label>
        })}
      </div>}
      {value.template!=='film'&&issues.length>0&&<p className="spec-caption">製造までに確認　{issues.join('・')}</p>}
      <details open={value.drawing!==null||value.template==='film'||value.template==='box'}>
        <summary>図面の参照先</summary>
        <p className="spec-caption">記号と版を入力し、保存後にこの版のファイルを添付します。</p>
        <div className="spec-fields">
          {([['number','図面番号'],['version','図面の版'],['position','参照位置・基準面']] as const).map(([key,label])=>
            <label key={key}>{label}<input maxLength={120} value={value.drawing?.[key]??''} onChange={e=>change({...value,drawing:{number:'',version:'',position:'',...value.drawing,[key]:e.target.value}})}/></label>
          )}
        </div>
      </details>
      {value.extra.map((x,i)=><div key={i} className="spec-extra">
        {([['label','項目名'],['value','内容'],['unit','単位（任意）']] as const).map(([key,label])=>
          <label key={key}>{label}<input value={x[key]} maxLength={key==='label'?64:key==='unit'?16:500} onChange={e=>change({...value,extra:value.extra.map((item,j)=>i===j?{...item,[key]:e.target.value}:item)})}/></label>)}
        <button type="button" className="ux-text-action" aria-label={String(i+1)+'番目の追加項目を削除'} onClick={()=>change({...value,extra:value.extra.filter((_,j)=>j!==i)})}>外す</button>
      </div>)}
      <button className="ux-text-action" type="button" disabled={value.extra.length>=20}
        onClick={()=>change({...value,extra:[...value.extra,{label:'',value:'',unit:''}]})}>＋ 個別の仕様を追加</button>
      <p className="spec-caption">顧客と工場に共有する仕様です。顧客名・価格や社内向けメモは入力しないでください。</p>
    </>}
  </div>
}
