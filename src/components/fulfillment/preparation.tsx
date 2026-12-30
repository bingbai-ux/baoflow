'use client'

import { useState } from 'react'
import Link from 'next/link'
import {
  legAssignment, parseCount, readiness, segmentNames, segments, type DeliveryPlan, type StaffOrder,
} from '@/lib/fulfillment/model'
import { Assignment, Field, RecordForm, Select, alert, ghost, note, row, section, stamp, summary, text, type Save } from './form'

type Props = { order: StaffOrder; save: Save }
export function FoodCheck({ order: o, save }: Props) {
  const [decision, setDecision] = useState('')
  const last = o.food
  const selection = <><option value="yes">必要</option><option value="no">不要と確認済み</option></>
  return <div className={section}>
    <h3 className="font-bold">出荷前の食品適合</h3>
    {last && <details>
      <summary className={summary}>第{last.revision}版・{last.approved ? '確認済み' : '保留'}（{stamp(last.created_at)}）</summary>
      <p>{last.evidence}</p>
      {last.approved && <>
        <p>{last.examiner} ／ {last.manufacturer} ／ {last.material_scope}</p>
        <p>検査{last.inspection_required ? 'あり' : 'なし'}・届出{last.filing_required ? 'あり' : 'なし'} ／ {last.certificate}</p>
      </>}
    </details>}
    <p>対象はこの発注の仕様版です。事前確認、正式な届出、輸入許可は別々に記録します。</p>
    <RecordForm save={save} op="food" action={last ? '新しい確認結果を記録' : '確認結果を記録'}
      confirm="担当者の判断と証拠を照合しました。変更後、未出荷の便は再承認が必要です。"
      payload={d=>({
        expected_revision:last?.revision ?? 0, approved:decision==='clear', evidence:text(d,'evidence'),
        ...(decision==='clear' ? {
          inspection_required:text(d,'inspection')==='yes', filing_required:text(d,'filing')==='yes',
          examiner:text(d,'examiner'), certificate:text(d,'certificate'), manufacturer:text(d,'manufacturer'),
          material_scope:text(d,'material_scope'),
        } : {}),
      })}>
      <Select name="decision" label="確認結果" onChange={setDecision}>
        <option value="clear">有資格者の確認済み</option><option value="hold">出荷を保留</option>
      </Select>
      {decision==='clear' && <>
        <div className={row}>
          <Field name="examiner" label="確認者と所属"/>
          <Field name="manufacturer" label="製造所"/>
          <Field name="material_scope" label="対象素材・色・使用条件"/>
          <Field name="certificate" label="証明書の管理番号・版"/>
          <Select name="inspection" label="食品検査">{o.inspection_required===false ? selection : <option value="yes">必要</option>}</Select>
          <Select name="filing" label="正式な食品届出">{selection}</Select>
        </div>
        {o.inspection_required!==false && <p className={note}>発注で「検査不要」が確定していません。検査結果の確認が必要です。</p>}
      </>}
      <Field name="evidence" label={decision==='hold' ? '保留の理由・解消条件' : '検査結果または不要の根拠と届出判断の記録'}/>
    </RecordForm>
  </div>
}

function ProductionLink({ order }: { order: StaffOrder }) {
  return <Link prefetch={false} className={ghost} href={`/deals/${order.deal_id}/production?order=${order.id}`}>
    製造と検品を確認
  </Link>
}

export function LotEntry({ order: o, save }: Props) {
  const state=readiness(o)
  return <div className={section}>
    <h3 className="font-bold">検品した製造ロット</h3>
    <p>承認済み {o.approved.toLocaleString()}{o.unit} ／ ロット登録済み {state.allocated.toLocaleString()}{o.unit}</p>
    {o.lots.map(l=><details key={l.id}>
      <summary className={summary}>{l.code}・{l.quantity.toLocaleString()}{o.unit}（未割当 {l.remaining.toLocaleString()}{o.unit}）</summary>
      <p>{l.physical_check}</p>
    </details>)}
    {!o.qc_current || !state.unallocated ? <>
      <p className={note}>{o.qc_current ? '今の承認分はすべてのロットに割り当て済みです。' : '最新の検品結果、製品写真・梱包写真・動画を確認してください。'}</p>
      <ProductionLink order={o}/>
    </> : <RecordForm op="lot" save={save} action="ロットを登録" confirm={`第${o.qc_version}版の検品結果、現物、数量と梱包を照合しました。`}
      payload={d=>({lot_code:text(d,'lot_code'),quantity:parseCount(text(d,'quantity')),expected_allocated:state.allocated,
        submission_id:o.submission_id,evidence:text(d,'evidence')})}>
      <div className={row}>
        <Field name="lot_code" label="工場のロット番号" maxLength={80}/>
        <Field name="quantity" label={`今回の登録数（${o.unit}）`} type="number" inputMode="numeric" min={1} max={state.unallocated}/>
      </div>
      <Field name="evidence" label="現物検査の記録・判定根拠と検査者"/>
    </RecordForm>}
  </div>
}

export function Dispatch({ order: o, save, plan }: Props & { plan?: DeliveryPlan }) {
  const state = readiness(o)
  const [lotId, setLotId] = useState('')
  const [labelId, setLabelId] = useState('')
  const lot=o.lots.find(l=>l.id===lotId)
  const options=o.lots.filter(l=>l.remaining>0)
  const needs=plan ? [
    ...(!o.food?.approved ? ['最新の食品確認'] : []),
    ...(!o.qc_current || !o.ship_ready ? ['最新の検品・着金条件'] : []),
    ...(!o.valid_labels.length ? ['ラベル貼付写真'] : []),
  ] : state.needs
  if (needs.length) return <div className={section}>
    <h3 className="font-bold">出荷承認の前に</h3>
    <ul className="list-inside list-disc space-y-2">{needs.map(item=><li key={item}>{item}</li>)}</ul>
    <ProductionLink order={o}/>
  </div>
  return <div className={section}>
    <h3 className="font-bold">{plan ? `${plan.shipping_ref} の出荷を再承認` : '出荷する便を決める'}</h3>
    <p className={note}>検品 第{o.qc_version}版・食品確認 第{o.food?.revision}版。{plan ? '元の数量と配送先を維持します。' : `倉庫分を除いた出荷可能数 ${state.available.toLocaleString()}${o.unit}。分便は1便ずつ承認します。`}</p>
    <RecordForm save={save} op={plan ? 'reconfirm' : 'release'} action={plan ? '出荷を再承認' : 'この便の出荷を承認'}
      confirm="仕様版、数量、食品書類、梱包・ラベルの写真と届け先を照合しました。実際の出荷は工場が報告します。"
      payload={d=>{
        const common={food_id:o.food?.id,submission_id:o.submission_id,label_id:labelId,
          expected_revision:plan?.revision ?? 0,evidence:text(d,'evidence')}
        if (plan) return {...common,plan_id:plan.id}
        if (!lot) throw new Error('ロットを選択してください。')
        return {...common,lot_id:lot.id,expected_remaining:lot.remaining,quantity:parseCount(text(d,'quantity')),
          shipping_ref:text(d,'shipping_ref'),pickup_on:text(d,'pickup_on'),cartons:parseCount(text(d,'cartons')),method:text(d,'method'),
          china_address:text(d,'china_address'),destination_address:text(d,'destination_address'),recipient:text(d,'recipient'),
          phone:text(d,'phone'),instruction_ref:text(d,'instruction_ref'),
          legs:Object.fromEntries(segments.map(s=>[s,legAssignment(d,o.actors,s)]))}
      }}>
      {!plan && <>
        <div className={row}>
          <Select name="lot_id" label="ロットを選択" onChange={setLotId}>
            {options.map(l=><option key={l.id} value={l.id}>{l.code}・残り {l.remaining.toLocaleString()}{o.unit}</option>)}
          </Select>
          <Field name="quantity" label={`今回の出荷数（${o.unit}）`} type="number" inputMode="numeric" min={1}
            max={Math.min(lot?.remaining ?? state.available,state.available)}/>
          <Field name="shipping_ref" label="共通の便番号（顧客・工場に表示）" maxLength={80}/>
          <Field name="cartons" label="箱数" type="number" min={1} max={99999} inputMode="numeric"/>
          <Select name="method" label="輸送方法"><option value="air">航空便</option><option value="sea">船便</option></Select>
          <Field name="instruction_ref" label="配送指示書の番号・版"/>
          <Field name="pickup_on" label="集荷予定日（中国現地日）" type="date"/>
          <Field name="china_address" label="中国の引渡し先"/>
          <Field name="destination_address" label="納品先" defaultValue={o.destination?.destination_address ?? ''}/>
          <Field name="recipient" label="受取人" maxLength={160} defaultValue={o.destination?.recipient ?? ''}/>
          <Field name="phone" label="連絡先" type="tel" maxLength={48} defaultValue={o.destination?.phone ?? ''}/>
        </div>
        <p className="text-sm">各区間の担当者に、担当区間の記録だけを共有します。国内配送先は国内担当のみ参照できます。</p>
        {segments.map(s=><fieldset key={s} className="min-w-0 rounded-input border border-[#E2E1DA] p-3">
          <legend className="px-2 font-bold">{segmentNames[s]}</legend>
          <Assignment actors={o.actors} prefix={s}/>
        </fieldset>)}
      </>}
      <Select name="label_id" label="ラベル貼付写真" onChange={setLabelId}>
        {o.labels?.filter(l=>o.valid_labels.includes(l.id)).map(l=><option key={l.id} value={l.id}>{stamp(l.created_at)} ／ {l.id.slice(0,8)}</option>)}
      </Select>
      {labelId && <a href={`/api/factory-qc-assets/${labelId}`} target="_blank" rel="noreferrer" className={ghost}>選択した写真を開く</a>}
      <Field name="evidence" label="梱包・ラベルの照合結果と出荷承認の根拠"/>
    </RecordForm>
  </div>
}

export function AssignmentControls({ order, plan, save }: Props & { plan: DeliveryPlan }) {
  return <details>
    <summary className={summary}>区間別の担当・期限・引継ぎ</summary>
    {plan.legs.map(leg=><details key={leg.id} className="border-t border-[#E2E1DA]">
      <summary className={summary}>{segmentNames[leg.segment]} ／ {leg.actor} ／ {leg.live ? leg.due_on : leg.revoked ? '解除済み' : '再設定が必要'}</summary>
      <p className={leg.live ? note : alert}>閲覧・記録期限 {stamp(leg.expires_at)}（日本時間）</p>
      <RecordForm op="assign" save={save} action="担当者を設定" confirm="前の担当者の閲覧・記録を終了し、新しい担当者に引き継ぎます。"
        payload={d=>({plan_id:plan.id,leg_id:leg.id,...legAssignment(d,order.actors),evidence:text(d,'evidence')})}>
        <Assignment actors={order.actors}/>
        <Field name="evidence" label="引継ぎの理由"/>
      </RecordForm>
      {!leg.revoked && <details>
        <summary className={summary}>今の担当を解除</summary>
        <RecordForm op="revoke" save={save} action="この担当を解除" confirm="この区間の閲覧・記録を終了します。"
          payload={d=>({plan_id:plan.id,leg_id:leg.id,evidence:text(d,'evidence')})}>
          <Field name="evidence" label="解除の理由"/>
        </RecordForm>
      </details>}
    </details>)}
  </details>
}
