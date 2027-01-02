import React from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PackageSpec } from '../process/package-spec'
import { PARTY } from '../process/work'
import { readCaseShipment } from './shipment'
import { purchaseQualitySource, readPurchaseQuality, type CupQualitySource, type ReadQualityOriginals } from './quality'
import { readFilmOrderCheck } from './film-order'
import { readProductionCheck, type ProductionSelection } from './packing-check'

// Keep the selected order visible while separating inspection approval
// from the manufacturing and shipment decisions in the existing workflow.
export async function PurchaseSpec({quality,...props}: CheckProps & {
  quality?:{originals:ReadQualityOriginals;source:CupQualitySource}
}){
  const {db,selection}=props
  const review=props.template==='cup'?quality:undefined
  const [spec,q]=await Promise.all([
    Specification(props),readPurchaseQuality(db,selection,review?.originals,review?.source,
      props.template==='cup'?purchaseQualitySource:null),
  ])
  if(q.state==='held')return <>{spec}<p className="hub-note">{q.next}してください。</p></>
  const units=(n:number)=>n.toLocaleString('ja-JP')+q.unit
  const trace=q.factoryTrace
  return <>{spec}
    <details className="factory-history">
      <summary>検品と製造ロットを確認</summary>
      <p>検品承認 {units(q.inspection.approved)} ／ 発注 {units(q.quantity)}</p>
      <p>ロット登録 {units(q.lots.allocated)}{q.lots.recheck>0&&'（うち再確認 '+units(q.lots.recheck)+'）'}</p>
      {trace&&<>
        {trace.state==='reapproval_required'&&<p>新規発注の評価　{q.factory.newOrderReview}</p>}
        <p>この発注の工場技術審査　{trace.state==='linked'
          ?`全${trace.lots.length}ロット・${trace.shipments.length}便を照合済み`
          :trace.state==='reapproval_required'?'再審査待ち。工場全体の停止解除後も、発注ごとに再承認が必要です。'
          :trace.selection==='linked'?'設備・ロット・配送記録の照合待ち':'審査原本の確認待ち'}</p>
        <p className="hub-note">製造・出荷には別途許可が必要です。</p>
      </>}
      <p className="hub-note">営業担当　{q.next}してください。</p>
    </details>
    {q.inspection.productionRecorded&&q.lots.count>0&&<DeliveryRecord {...props}/>}
  </>
}

type CheckProps={
  db:SupabaseClient;selection:ProductionSelection;template:PackageSpec['template']|undefined
  filmCatalog?:Parameters<typeof readFilmOrderCheck>[2]
}
async function DeliveryRecord({db,selection}:CheckProps){
  const result=await readCaseShipment(db,{id:selection.id})
  if(result.state==='held')return <p className="hub-note">配送と検収の記録を照合できません。案件の配送状況を確認してください。</p>
  const order=result.orders.find(row=>row.orderId===selection.order)
  if(!order)return <p className="hub-note">この発注の配送記録を確認してください。</p>
  const {schedule}=result
  const status=schedule.acceptedOn?'全便の検収日　'+schedule.acceptedOn:
    schedule.partial?'一部検収済み・最終検収日は未確定':'最終検収日は未確定'
  const units=(value:number)=>value.toLocaleString('ja-JP')+order.unit
  return <details className="factory-history">
    <summary>配送と検収を確認</summary>
    {order.plans.map((p,i)=><p key={p.id}>
      この発注の便 {i+1}　検収済み {units(p.accepted)} ／ {units(p.quantity)}
      {p.held>0&&'　保留 '+units(p.held)}
      {p.uninspected>0&&'　未検収 '+units(p.uninspected)}
    </p>)}
    {order.warehouse.map(w=><p key={w.id}>
      倉庫への入庫　予定 {units(w.expected)}　実績 {w.received==null?'未確認':units(w.received)}
    </p>)}
    <p>案件全体　{status}</p>
    {!schedule.acceptedOn&&<p>合意日　{schedule.agreedOn??'未合意'}　到着見込み　{schedule.etaOn??'未確認'}</p>}
    <p className="hub-note">{PARTY[result.party]}　{result.next}</p>
  </details>
}

async function Specification({db,selection,template,filmCatalog}:CheckProps){
  if(template!=='film'&&template!=='cup')return null
  const held=<p className="hub-note">発注の規格と担当を確認してください。</p>
  if(template==='film'){
    const result=await readFilmOrderCheck(db,selection,filmCatalog)
    if(result.state==='held')return held
    if(result.state==='clarify')return <p className="hub-note">営業担当　{result.fields.join('・')}を工場に確認してください。</p>
    const {machine,print,roll}=result
    return <details className="factory-history">
      <summary>ロールフィルムの規格を確認</summary>
      <p>発注数量 {result.quantity.toLocaleString('ja-JP')} {result.unit}</p>
      <p>幅 {machine.widthMm} mm　紙管内径 {machine.coreMm} mm　外径 {machine.outerMm} mm　厚み {machine.thicknessMicrons} μm</p>
      <p>{print.side}　印刷ピッチ {print.pitchMm} mm　継ぎ目の上限 {roll.spliceLimit}か所</p>
      <p className="hub-note">営業担当　{machine.check}してください。図面と実機への適合は別途確認が必要です。</p>
    </details>
  }
  const {packing,proof}=await readProductionCheck(db,selection)
  if(packing.state==='held')return held
  if(packing.state!=='match')return <p className="hub-note">営業担当　1箱の入数を規格・工場回答・発注で照合してください。</p>
  const next=proof.state==='initial'?'入稿担当　発注に対応する校正版を確認してください。':
    proof.state==='returned'?'入稿担当　差し戻しの理由を確認してください。':
    proof.state==='review'?'校正を確認する方　最新の原稿を確認してください。':
    proof.state==='approved'?'営業担当　製造前に図面と利用範囲を確認してください。':
    proof.state==='started'?'製造を開始しています。':'営業担当　校正の最新版を確認してください。'
  return <details className="factory-history">
    <summary>紙カップの梱包・校正を確認</summary>
    <p>1箱 {packing.ordered}個　規格・工場回答・発注が一致</p>
    <p className="hub-note">{next}</p>
  </details>
}
