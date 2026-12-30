'use client'

import { useState } from 'react'
import {
  displayUnit, eventNames, eventNamesZh, inspectionTotals, isStaffOrder, planAction, priorityPlan,
  type Audience, type DeliveryPlan, type Order, type StaffOrder,
} from '@/lib/fulfillment/model'
import { DeliveryMail } from './delivery-mail'
import { AssignmentControls, Dispatch } from './preparation'
import { EventEntry, InspectionEntry } from './portal'
import { RecordForm, alert, ghost, note, section, stamp, summary, type Save } from './form'

function Documents({ plan, order, save, reload }: { plan: DeliveryPlan; order: Order; save: Save; reload?: (planId:string)=>void }) {
  const totals=inspectionTotals(plan)
  if (!totals) return null
  const doc=plan.document
  const staff=isStaffOrder(order)
  return <div className={section}>
    <h3 className="font-bold">検収済み {plan.accepted?.toLocaleString()} / {plan.quantity.toLocaleString()}{order.unit}</h3>
    {totals.held>0 && <p className={alert}>不良保留中 {totals.held.toLocaleString()}{order.unit}。再検収が必要です。</p>}
    {!!plan.inspections?.length && <details>
      <summary className={summary}>検収履歴</summary>
      {plan.inspections.map((i,index)=><div className="border-t border-[#E2E1DA] py-2" key={index}>
        <b>{i.received_on}・{i.recheck ? '再検収' : '検収'}</b>
        <p>良品 {i.accepted.toLocaleString()}{order.unit} ／ 不良 {i.defective.toLocaleString()}{order.unit}</p>
        <p>{i.evidence}</p>
      </div>)}
    </details>}
    {doc && <>
      <a className={ghost} href={`/api/delivery-notes/${doc.id}/pdf`} target="_blank" rel="noreferrer">納品書 {doc.number} を開く</a>
      {staff && <p className={doc.status==='unknown' ? alert : note}>
        {!doc.status ? '発行済み・未送信です。' : {
          reserved:'送付の受付結果を確認中です。', accepted:'送付受付済みです。顧客の既読は未確認です。',
          unknown:'送付結果が不明です。再送前に送付記録を照合してください。', rejected:'送付が受け付けられませんでした。送付先を確認してください。',
        }[doc.status]}
      </p>}
      {staff && !doc.status && reload && <DeliveryMail planId={plan.id} refresh={()=>reload(plan.id)}/>}
    </>}
    {staff && totals.complete && !doc && <RecordForm save={save} op="document" action="この便の納品書を発行" confirm="顧客が全数を検収しました。発行だけを行い、メールは送りません。"
      payload={()=>({plan_id:plan.id})}/>}
  </div>
}

function Progress({ order, plan, save }: { order: StaffOrder; plan: DeliveryPlan; save: Save }) {
  const allSent=order.plans.reduce((sum,p)=>sum+p.quantity,0)===order.quantity &&
    order.plans.every(p=>p.reports.some(r=>r.kind==='factory_dispatched'))
  const received=order.plans.every(p=>inspectionTotals(p)?.complete && p.document?.status==='accepted')
  const shipped=order.deal_status==='shipped'
  if (!allSent || (!shipped && order.deal_status!=='in_production') || (shipped && !received)) return null
  return <div className={section}>
    <RecordForm save={save} op={shipped?'advance_delivered':'advance_shipped'}
      confirm={shipped ? '他の発注も含む全便の検収・納品書の送付受付を確認しました。' : '他の発注も含む全便の実出荷を確認しました。'}
      action={shipped?'全便の検収を案件に反映':'全便の出荷を案件に反映'} payload={()=>({plan_id:plan.id})}/>
  </div>
}

export function PlanView({ order:o, actor, save, initialId, reload }: {
  order: Order; actor: Audience; save: Save; initialId?: string; reload?: (planId:string)=>void
}) {
  const [selected,setSelected]=useState(initialId)
  const p=o.plans.find(item=>item.id===selected) ?? priorityPlan(actor,o.plans)
  const cn=actor==='factory'
  if (!p) return <p className={note}>{cn ? '等待 BAO 确认发货条件。' : 'この発注に出荷承認済みの便はありません。'}</p>
  const unit=displayUnit(o.unit,cn)
  const mine=p.actions.filter(a=>a.mine)
  const notSent=!p.reports.some(r=>r.kind==='factory_dispatched')
  const t=(ja:string,zh:string)=>cn?zh:ja
  return <div className="min-w-0 space-y-3">
    {o.plans.length>1 && <label className="grid gap-1 text-sm font-bold">{t('便を選択','选择批次')}
      <select value={p.id} className="min-h-11 w-full min-w-0 rounded-input bg-[#EFEFEA] px-3 text-base" onChange={e=>setSelected(e.target.value)}>
        {o.plans.map(plan=><option key={plan.id} value={plan.id}>{plan.shipping_ref} ／ {plan.quantity.toLocaleString()}{unit} ／ {planAction(actor,plan)}</option>)}
      </select>
    </label>}
    <div key={p.id} className="min-w-0 space-y-3">
      <div className={section}>
        <h3 className="font-bold">{p.shipping_ref}・{p.quantity.toLocaleString()}{unit}・{p.cartons.toLocaleString()}箱 ／ {p.method==='air'?t('航空便','空运'):t('船便','海运')}</h3>
        <p className={note}>{planAction(actor,p)}</p>
        {p.lot_code && <p>{t('ロット','生产批号')} {p.lot_code} ／ {t('出荷承認','发货许可')} v{p.revision}</p>}
        {p.pickup_on && <p>{t('集荷予定日（中国現地日）','预计提货日期')}　{p.pickup_on}</p>}
        {p.china_address && <p>{t('中国の引渡し先','中国交货地址')}　{p.china_address}</p>}
        {p.destination_address && <p>納品先　{p.destination_address} ／ {p.recipient} ／ {p.phone}</p>}
        {p.instruction_ref && <p>配送指示書　{p.instruction_ref}</p>}
        {p.food && <details>
          <summary className={summary}>食品届出{p.food.filing_required ? 'が必要' : '不要を確認'}・証明書</summary>
          <p>{p.food.manufacturer} ／ {p.food.material_scope} ／ {p.food.certificate}</p>
        </details>}
      </div>
      {mine.map(task=><EventEntry key={task.kind} task={task} plan={p} chinese={cn} save={save}/>)}
      {actor==='client' && <InspectionEntry plan={p} unit={unit} save={save}/>}
      {isStaffOrder(o) && <>
        {p.legs.some(l=>!l.live) && <p className={alert}>担当者の権限・期限を確認し、必要な区間を再設定してください。</p>}
        <AssignmentControls order={o} plan={p} save={save}/>
        {notSent && <details open={!p.dispatch_ready && p.legs.every(l=>l.live)}>
          <summary className={summary}>出荷承認を再確認する</summary>
          <p className="mb-2">前回の確認　{p.evidence}</p>
          <Dispatch order={o} plan={p} save={save}/>
        </details>}
      </>}
      {(actor==='staff'||actor==='client') && p.reports.some(r=>r.kind==='carrier_delivered') && <Documents order={o} plan={p} save={save} reload={reload}/>}
      {isStaffOrder(o) && <Progress order={o} plan={p} save={save}/>}
      <details>
        <summary className={summary}>{t('確認した実績','已确认的实际进展')}（{p.reports.length}）</summary>
        <p>{t('追跡情報は担当者の報告です。自動追跡はしていません。日時は日本時間です。','进展基于负责人报告，不是自动追踪。时间为日本时间。')}</p>
        <ol className="divide-y divide-[#E2E1DA]">
          {p.reports.map(e=><li key={e.kind} className="py-2">
            <p className="font-bold">{stamp(e.occurred_at)} ／ {cn ? eventNamesZh[e.kind] : eventNames[e.kind]}</p>
            {e.reference && <p>{e.reference}</p>}
            {e.source && <p>{e.source} ／ {e.evidence}</p>}
          </li>)}
        </ol>
      </details>
    </div>
  </div>
}
