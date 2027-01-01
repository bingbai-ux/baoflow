import type { SupabaseClient } from '@supabase/supabase-js'
import type { PackageSpec } from '../process/package-spec'
import { readPurchaseQuality } from './quality'
import { readFilmOrderCheck } from './film-order'
import { readProductionCheck, type ProductionSelection } from './packing-check'

// Keep the selected order visible while separating inspection approval
// from the manufacturing and shipment decisions in the existing workflow.
export async function PurchaseSpec(props: CheckProps){
  const {db,selection}=props
  const [spec,q]=await Promise.all([Specification(props),readPurchaseQuality(db,selection)])
  if(q.state==='held')return <>{spec}<p className="hub-note">{q.next}してください。</p></>
  const units=(n:number)=>n.toLocaleString('ja-JP')+q.unit
  return <>{spec}
    <details className="factory-history">
      <summary>検品と製造ロットを確認</summary>
      <p>検品承認 {units(q.inspection.approved)} ／ 発注 {units(q.quantity)}</p>
      <p>ロット登録 {units(q.lots.allocated)}{q.lots.recheck>0&&'（うち再確認 '+units(q.lots.recheck)+'）'}</p>
      <p className="hub-note">営業担当　{q.next}してください。</p>
    </details>
  </>
}

type CheckProps={db:SupabaseClient;selection:ProductionSelection;template:PackageSpec['template']|undefined}
async function Specification({db,selection,template}:CheckProps){
  if(template!=='film'&&template!=='cup')return null
  const held=<p className="hub-note">発注の規格と担当を確認してください。</p>
  if(template==='film'){
    const result=await readFilmOrderCheck(db,selection)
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
