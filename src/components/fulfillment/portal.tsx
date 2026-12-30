'use client'

import { useRef, useState } from 'react'
import { registerFactoryQcUpload } from '@/lib/actions/factory-qc'
import { validQcBytes } from '@/lib/factory-workflow/qc-types'
import { createClient } from '@/lib/supabase/client'
import {
  eventNames, eventNamesZh, inspectionTotals, parseCount, segmentNames,
  type DeliveryPlan, type Order, type Task,
} from '@/lib/fulfillment/model'
import { Field, RecordForm, alert, button, field, note, row, section, stamp, summary, text, type Save } from './form'

// The label is a second, distinct packing photograph in the existing private QC
// bucket. The original photo never gets overwritten or turned into a label.
export function LabelUpload({ order, onComplete }: { order: Order; onComplete: () => void }) {
  const [working,setWorking]=useState(false)
  const [failure,setFailure]=useState('')
  const pending=useRef<{id:string;hash:string}|null>(null)
  const busy=useRef(false)
  return <details className={section} open={!order.plans.length}>
    <summary className={summary}>上传贴标照片（已保存 {order.labels?.length ?? 0} 张包装照片）</summary>
    <form className="grid gap-3" onSubmit={async e=>{
      e.preventDefault()
      if (busy.current) return
      const file=new FormData(e.currentTarget).get('photo')
      if (!(file instanceof File) || !['image/png','image/jpeg'].includes(file.type) || !file.size || file.size>52428800) {
        setFailure('请选择 PNG 或 JPEG 照片，文件不得超过 50 MiB。')
        return
      }
      busy.current=true
      setWorking(true)
      setFailure('')
      try {
        const bytes=await file.arrayBuffer()
        if (!validQcBytes(new Uint8Array(bytes),file.type)) throw Error('Invalid photo')
        const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('')
        if (pending.current?.hash!==hash) pending.current={id:crypto.randomUUID(),hash}
        const {id}=pending.current
        const path=`${order.id}/${id}.${file.type==='image/png'?'png':'jpg'}`
        // A retry may encounter the same file. Verify its bytes in the registration
        // action even when storage reports an existing path. No upsert or new id.
        const uploaded=await createClient().storage.from('factory-qc').upload(path,file,{
          upsert:false,cacheControl:'0',contentType:file.type,metadata:{sha256:hash},
        })
        if (uploaded.error && !['409','Duplicate'].includes(String(uploaded.error.statusCode ?? uploaded.error.name))) {
          throw Error('Upload failed')
        }
        const applied=await registerFactoryQcUpload(id,order.id,'packing_photo',path,hash)
        if (applied.error || !applied.result || !applied.snapshot) throw Error('Not verified')
        pending.current=null
        onComplete()
      } catch {
        setFailure('未确认保存结果。请核对订单及照片，使用同一张照片重试。')
      } finally {
        busy.current=false
        setWorking(false)
      }
    }}>
      <label>请另拍一张贴好标签的照片，不要重复上传原包装照片。
        <input name="photo" type="file" accept="image/png,image/jpeg" disabled={working} required className={field}/>
      </label>
      {failure && <p role="alert" className={alert}>{failure}</p>}
      <button type="submit" className={button} disabled={working}>{working?'正在核对…':'保存贴标照片'}</button>
    </form>
  </details>
}

type Props = { plan: DeliveryPlan; save: Save }
export function EventEntry({ plan, task, save, chinese }: Props & { task: Task; chinese: boolean }) {
  const t=(ja:string,zh:string)=>chinese?zh:ja
  const leg=plan.legs.find(l=>l.segment===task.segment)
  const title=t(eventNames[task.kind],eventNamesZh[task.kind] ?? '')
  if (task.kind==='factory_dispatched' && !plan.dispatch_ready) {
    return <p className={alert}>{t('BAOによる出荷条件の再確認が必要です。','发货前需要 BAO 重新确认出货条件。')}</p>
  }
  return <div className={section}>
    <h3 className="font-bold">{title}</h3>
    {leg && <p>{segmentNames[leg.segment]} ／ 回答期限 {leg.due_on} ／ 記録期限 {stamp(leg.expires_at)}（日本時間）</p>}
    <RecordForm op="report" save={save} action={t(`${title}を記録`,'提交发货记录')} chinese={chinese}
      confirm={t('予定ではなく、担当する便の実績を証拠と照合しました。','我已核对此批货物的实际发货记录和凭证。')}
      payload={d=>{
        const occurred=new Date(text(d,'occurred_at'))
        if (!Number.isFinite(occurred.getTime()) || occurred.getTime()>Date.now()) throw new Error('実際の日時を入力してください。')
        return {plan_id:plan.id,kind:task.kind,occurred_at:occurred.toISOString(),
          ...(leg ? {leg_id:leg.id} : {clearance_id:plan.clearance_id}),
          source:text(d,'source'),reference:text(d,'reference'),evidence:text(d,'evidence')}
      }}>
      <Field name="occurred_at" label={t('実際の日時（この端末の現地時間）','实际发货时间（设备当地时间）')} type="datetime-local" step="1"/>
      <Field name="reference" label={t('追跡番号・便名・許可番号など','运单号')} maxLength={160}/>
      <Field name="source" label={t('情報源・書類名','信息来源或凭证名称')} maxLength={160}/>
      <Field name="evidence" label={t('確認した内容・証拠の管理番号','核对内容、凭证编号')}/>
    </RecordForm>
  </div>
}

export function InspectionEntry({ plan, unit, save }: Props & { unit: string }) {
  const totals=inspectionTotals(plan)
  if (!plan.reports.some(r=>r.kind==='carrier_delivered') || !totals || totals.complete) return null
  const snapshot={plan_id:plan.id,expected_accepted:plan.accepted,expected_defective:totals.held}
  return <div className={section}>
    {totals.remaining>0 && <>
      <h3 className="font-bold">受け取った商品の確認</h3>
      <p>未確認 {totals.remaining.toLocaleString()}{unit}。今回確認した分だけ入力してください。不良品は合格数に含めません。</p>
      <RecordForm op="inspect" save={save} action="確認した数量を記録" confirm="今回の受領日、良品数と不良数を照合しました。"
        payload={d=>{
          const accepted=parseCount(text(d,'accepted'),true)
          const defective=parseCount(text(d,'defective'),true)
          if (accepted+defective<1 || accepted+defective>totals.remaining) throw new Error('良品と不良の合計を未確認の範囲で入力してください。')
          return {...snapshot,accepted,defective,evidence:text(d,'evidence'),received_on:text(d,'received_on')}
        }}>
        <Field name="received_on" label="実際の受領日" type="date"/>
        <div className={row}>
          <Field name="accepted" label={`良品（${unit}）`} type="number" inputMode="numeric" min={0} max={totals.remaining}/>
          <Field name="defective" label={`不良（${unit}）`} type="number" inputMode="numeric" min={0} max={totals.remaining}/>
        </div>
        <Field name="evidence" label="確認した内容・不良の詳細"/>
      </RecordForm>
    </>}
    {plan.open?.map(item=><div key={item.id}>
      <p className={alert}>{item.received_on}・不良保留 {item.defective.toLocaleString()}{unit} ／ {item.evidence}</p>
      <details>
        <summary className={summary}>交換・修正分の再検収</summary>
        <RecordForm op="inspect" save={save} action="再検収を記録" confirm={`該当の${item.defective.toLocaleString()}${unit}すべての解消を確認しました。`}
          payload={d=>({...snapshot,resolves:item.id,accepted:item.defective,defective:0,received_on:text(d,'received_on'),evidence:text(d,'evidence')})}>
          <Field name="received_on" label="再検収日" type="date" min={item.received_on}/>
          <Field name="evidence" label="交換・修正の確認内容"/>
        </RecordForm>
      </details>
    </div>)}
    {totals.held>0 && <p className={note}>解消前の不良分は、納品書の発行対象に入りません。</p>}
  </div>
}
