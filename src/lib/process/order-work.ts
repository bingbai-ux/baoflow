import type {SimpleStatus} from '../types'
import type {Party,Progress} from './work'
import type {FinanceEvidence} from '../deals/finance-next-action'

export type OrderFact={
  id:string;proposed:boolean;terms:boolean;funded:boolean;reported:boolean|null
  proof:'missing'|'returned'|'client'|'factory'|'approved'
  started:string|null;forecast:string|null;customerReady:boolean
}
export type OrderMatrix={orders:OrderFact[];active:boolean;finance:FinanceEvidence[]}
export function orderWork(status:SimpleStatus,expected:number,orders:OrderFact[],fallback:{label:string;reason:string;party:Party;step:number},facts:Progress){
  const task=(step:number,label:string,reason:string,party:Party='us')=>({step,label,reason,party})
  if(status==='delivered')return task(13,'納品書・再注文を確認','全便の検収と納品書の受付が記録されています。','none')
  if(status==='quote_confirmed')return task(9,'精算画面で支払条件を工程に反映','必要額と実着金を照合し、発注前の確認を確定します。')
  if(status==='shipped')return task(12,'便ごとの検収状況を確認','配達と顧客の受領数量を分けて確認します。','client')
  if(status==='in_production')return task(11,'検品と出荷条件を確認','発注ごとに検品・食品書類・出荷承認を確認します。')
  if(expected===0||orders.length!==expected)return task(9,'採用明細から工場に発注','発注先・単位・数量・工場単価を照合します。')
  if(orders.some(o=>!o.customerReady))return task(9,'顧客の入金と返金を照合','精算画面で預り金と必要額を確認します。')
  if(orders.some(o=>o.proof==='returned'))return task(9,'修正した校正版を登録','差し戻し理由を確認して別の版を登録します。')
  if(orders.some(o=>o.proposed&&!o.terms))return task(9,'工場の条件と銀行情報を照合','この発注の条件から支払額と口座を確認します。')
  if(orders.some(o=>o.terms&&!o.funded&&!o.reported))return task(9,'工場への振込記録を確認','実際に振り込んだ金額と日付を記録します。')
  if(orders.some(o=>o.proof==='missing'))return task(9,'印刷用の校正版を登録','同じファイルを顧客と工場が確認します。')
  if(orders.some(o=>o.proof==='client'))return task(9,'校正版の顧客確認待ち','顧客ポータルの「配送・受領確認」から校正版を確認できます。','client')
  if(orders.some(o=>o.proof==='factory'))return task(9,'校正版の工場確認待ち','工場が発注詳細で顧客と同じ校正版を確認します。','factory')
  if(orders.some(o=>!o.proposed))return task(9,'工場の条件提示待ち','工場が支払条件と製造日数を提示します。','factory')
  if(orders.some(o=>!o.funded))return task(9,'工場の着金確認待ち','工場の入金確認を待ちます。','factory')
  if(status==='paid')return task(9,'製造準備へ引き継ぐ','全発注の校正・支払条件を確認し、製造準備へ進めます。')
  if((facts.sampleRequired||facts.sample)&&facts.sample?.result!=='approved')return fallback
  if(orders.some(o=>!o.started))return task(10,'工場の製造開始報告待ち','工場ごとに実際の開始日と完成予定を確認します。','factory')
  return task(10,'製造開始を案件に反映','各工場の報告を照合して出荷準備へ進みます。')
}
