// Scripted states for one offline design exercise. They are not product
// records, payment instructions, stock entries, permissions or a new ledger.
import { PROCESS_STAGES } from '../../src/lib/process/stages'

export const people=['運営','顧客','工場','輸出業者','日本ロジ'] as const
export type Who=(typeof people)[number]
export type Scene={
  id:string; stage:number; owner:Who; title:string; action:string; done:string
  ref:string; due:string; note:string; check?:string
}
const series:Scene[]=[
  {id:'case',stage:1,owner:'運営',title:'紙カップの相談を受け付ける',action:'案件を作成して仕様へ',done:'相談から案件を作成',
    ref:'相談 C-07',due:'1月8日 10:00',note:'相談の内容と登録済みの規格から、仕様の下書きを用意しました。'},
  {id:'spec',stage:2,owner:'運営',title:'仕様をまとめて顧客に送る',action:'青葉珈琲に仕様を送る',done:'仕様と図面を共有',
    ref:'仕様 S-03',due:'1月8日 15:00',note:'青葉珈琲　／　1月31日 納品希望。寸法・印刷・梱包と図面をまとめて送ります。'},
  {id:'customerSpec',stage:3,owner:'顧客',title:'この仕様で見積を依頼しますか？',action:'この仕様で依頼する',done:'仕様を確認',
    ref:'仕様 S-03',due:'1月8日 17:00',note:'ここでは見積だけを依頼します。変更があればまとめてお知らせください。'},
  {id:'invite',stage:3,owner:'運営',title:'工場に見積を依頼する',action:'第一工場に見積を依頼する',done:'工場に見積を依頼',
    ref:'見積依頼 RF-08',due:'1月9日 9:00',note:'顧客が確認した仕様と図面をそのまま使います。依頼先は第一工場です。'},
  {id:'rfq',stage:3,owner:'工場',title:'梱包と納期を回答する',action:'20個入り × 5箱で回答する',done:'依頼どおりの梱包で回答',
    ref:'見積依頼 RF-08',due:'1月9日 12:00',note:'希望の梱包に対応できます。製造に必要な日数は20日です。'},
  {id:'quote',stage:4,owner:'運営',title:'見積を顧客に渡す',action:'見積を顧客に渡す',done:'見積を提示',
    ref:'見積 Q-02',due:'1月9日 17:00',note:'工場の回答は確認済みの仕様と一致しています。青葉珈琲に税込金額と支払条件を送ります。'},
  {id:'agree',stage:4,owner:'顧客',title:'見積と支払条件を確認',action:'この見積に同意する',done:'見積に同意',
    ref:'見積 Q-02',due:'1月10日 12:00',note:'前受分は1,394円、納品後の残額は1,393円です。',check:'金額、箱数、支払条件を確認しました'},
  {id:'invoice',stage:5,owner:'運営',title:'請求書と支払条件を確認する',action:'請求書を顧客に渡す',done:'請求書と支払条件を提示',
    ref:'請求 I-07',due:'1月10日 15:00',note:'見積 Q-02 と同じ商品・梱包で、前受分は1,394円、納品後は1,393円です。',check:'請求先、金額、支払条件を確認しました'},
  {id:'contract',stage:5,owner:'顧客',title:'注文内容を確かめる',action:'この内容で発注する',done:'注文内容に同意',
    ref:'請求 I-07',due:'1月11日 15:00',note:'発注後にログインし、見積 I-07-Q の金額と支払条件を最終確認します。1月31日は希望日です。',check:'送料と支払条件も確認しました'},
  {id:'report',stage:5,owner:'顧客',title:'前受分の振込を申告',action:'振込済みと申告する',done:'前受金を申告',
    ref:'請求 I-07',due:'1月12日 15:00',note:'今回の振込は1,394円です。見本ではログインと見積の承認操作を省いています。',check:'振込の控えで金額を確認しました'},
  {id:'bank',stage:5,owner:'運営',title:'申告と入金明細を照合',action:'着金の確認を記録する',done:'前受分の着金を確認',
    ref:'請求 I-07',due:'1月12日 17:00',note:'今回の申告は1,394円です。銀行明細 B-14 と金額・名義を照合してください。',check:'申告と銀行明細が一致しています'},
  {id:'purchase',stage:5,owner:'運営',title:'工場へ渡す発注内容を確認',action:'発注内容を工場に渡す',done:'発注内容を共有',
    ref:'合意 A-01',due:'1月13日 10:00',note:'発注の後に、顧客と工場が同じ校正版を確認します。製造はまだ開始できません。',check:'工場、仕様、梱包、前受条件を確認しました'},
  {id:'firstProof',stage:6,owner:'顧客',title:'初回の校正を確認する',action:'修正を依頼する',done:'ロゴの位置を差し戻し',
    ref:'校正 V1',due:'1月13日 15:00',note:'初稿ではロゴが正面からずれています。正面中央に移すよう修正を依頼します。'},
  {id:'revise',stage:6,owner:'運営',title:'修正版を確認に回す',action:'修正版を工場に渡す',done:'修正版を発行',
    ref:'校正 V2',due:'1月13日 17:00',note:'ロゴを正面中央に移しています。工場と顧客が同じ版を確認するまで、製造は保留です。'},
  {id:'proof',stage:6,owner:'工場',title:'修正版の印刷位置を確認',action:'校正 V2 を承認する',done:'校正 V2 を工場が承認',
    ref:'校正 V2',due:'1月14日 10:00',note:'旧版 V1 の指摘はロゴの位置です。発注書の印刷位置と修正版を照合してください。',check:'修正版の位置と刷色を確認しました'},
  {id:'sign',stage:6,owner:'顧客',title:'印刷する版を確認',action:'校正 V2 を承認する',done:'校正 V2 を顧客が承認',
    ref:'校正 V2',due:'1月14日 15:00',note:'工場が修正版を確認しました。顧客の承認はこの版だけに適用されます。',check:'修正版の位置と刷色を確認しました'},
  {id:'start',stage:7,owner:'工場',title:'製造を始める',action:'製造開始を記録する',done:'製造を開始',
    ref:'製造ロット L-12',due:'1月15日 9:00',note:'発注 PO-35 と両者が承認した校正 V2 を照合します。この例では着手条件は確認済みです。',check:'製造する版とロットを照合しました'},
  {id:'make',stage:7,owner:'工場',title:'製造数と検品資料を確認',action:'検品資料を提出する',done:'検品資料を提出',
    ref:'製造ロット L-12',due:'期限未設定',note:'校正 V2 は両者が承認済み。製造開始の記録と、製品・梱包の写真と動画の見本を照合します。',check:'100個と3点の資料を照合しました'},
  {id:'review',stage:7,owner:'運営',title:'工場からの検品資料を確認',action:'検品結果を承認する',done:'検品結果を承認',
    ref:'検品 QC-01',due:'期限未設定',note:'ロット L-12 の完工数量と証拠を確認します。輸出の許可は別途、担当者が記録します。',check:'数量と最新の検品資料を確認しました'},
  {id:'depart',stage:8,owner:'工場',title:'工場から出荷する',action:'工場出荷を記録する',done:'工場出荷を記録',
    ref:'出荷 D-02',due:'期限未設定',note:'直送3便のうち、第2便の担当に20個入り1箱を引き渡します。ほかの便は別の記録です。'},
  {id:'pickup',stage:8,owner:'輸出業者',title:'工場からの荷物を受け取る',action:'現地での受領を記録する',done:'第2便を現地で受領',
    ref:'第2便 D-02',due:'期限未設定',note:'荷札の便番号 D-02 と、20個入り1箱が一致することを確認してください。'},
  {id:'export',stage:8,owner:'輸出業者',title:'第2便の輸出許可を記録',action:'輸出許可を記録する',done:'第2便の輸出許可を記録',
    ref:'第2便 D-02',due:'期限未設定',note:'中国側で受領した便です。数量が同じ第1便と取り違えないよう、許可書の便名を確認します。',check:'第2便の許可書を照合しました'},
  {id:'handover',stage:8,owner:'運営',title:'第2便を国内配送に引き継ぐ',action:'第2便を引き継ぐ',done:'第2便を国内の配送担当に引き継ぎ',
    ref:'輸送記録 T-12',due:'期限未設定',note:'国内の配送担当に渡すのは、D-02 の1箱です。国際輸送、食品届出、輸入許可の記録を照合します。',check:'第2便の国内到着と輸入許可を確認しました'},
  {id:'direct',stage:9,owner:'顧客',title:'直送分の受領を確認',action:'直送60個の検収を記録する',done:'直送分60個を検収',
    ref:'直送 D-01〜03',due:'期限未設定',note:'国内配送から届いた3便を検収します。倉庫に向かう別便は含めません。',check:'3便それぞれの受取数量を確認しました'},
  {id:'inbound',stage:9,owner:'日本ロジ',title:'今回届いた1箱を入庫',action:'W-02 の20個を入庫する',done:'W-02 の20個を入庫',
    ref:'入庫 W-02',due:'期限未設定',note:'W-01 の20個は入庫済みです。今回は荷札 W-02 の箱だけを照合します。',check:'荷札 W-02 と現物20個を確認しました'},
  {id:'request',stage:9,owner:'顧客',title:'倉庫からの出荷を依頼',action:'10個の出荷を依頼する',done:'10個の出荷を依頼',
    ref:'依頼 R-10',due:'期限未設定',note:'店舗への出荷を10個まとめて依頼します。運営が確認すると在庫が確保されます。'},
  {id:'hold',stage:9,owner:'運営',title:'出荷の依頼を確認',action:'10個を確保する',done:'10個を確保',
    ref:'依頼 R-10',due:'期限未設定',note:'店舗への出荷分を確保し、依頼を日本ロジセンターに渡します。まだ出庫はしません。'},
  {id:'release',stage:9,owner:'日本ロジ',title:'確保済みの10個を出庫',action:'出庫を記録する',done:'10個を出庫',
    ref:'依頼 R-10',due:'期限未設定',note:'店舗向けの出庫を記録します。顧客による受け取りは別に確認します。',check:'依頼番号と現物10個を確認しました'},
  {id:'holdProof',stage:9,owner:'運営',title:'倉庫からの納品を照合',action:'確認方法を見る',done:'',
    ref:'依頼 R-10',due:'期限未設定',note:'出庫した10個と顧客が受け取った便を結ぶ記録がありません。倉庫の残り30個は未出庫です。'},
]
export const point=(id:string)=>{
  const index=series.findIndex(step=>step.id===id)
  if(index===-1)throw Error('見本の場面を確認できません')
  return index
}
export const stageNames=PROCESS_STAGES
export const jumps:readonly Scene[]=series
export const terminal=point('holdProof')
export type Exercise={index:number; viewer:Who; unknown:boolean; stale:boolean; unselected:boolean}
export function openScene(id:string):Exercise{
  const index=point(id)
  return {index,viewer:series[index].owner,unknown:false,stale:false,unselected:false}
}
export function stepAt(index:number){
  const step=series[index]
  if(!step)throw Error('見本の対象を確認できません')
  return step
}
// One object of work per screen. An operation on stock can take place while
// the case is in inspection. Neither advances the other in this exercise.
export const finalReview=(id:string)=>[
  'quote','agree','invoice','contract','report','bank','purchase','proof','sign','release',
].includes(id)
export function scopeOf(id:string){
  if(['depart','pickup','export'].includes(id))return {amount:20,what:'第2便',packing:'20個入り × 1箱',about:'第2便 D-02　／　中国側'}
  if(id==='handover')return {amount:20,what:'今回の直送',packing:'20個入り × 1箱',about:'第2便 D-02　／　国内配送'}
  if(id==='direct')return {amount:60,what:'今回の直送',packing:'直送3便　20個入り × 3箱',about:'第1便から第3便まで'}
  if(id==='inbound')return {amount:20,what:'今回の入庫',packing:'20個入り × 1箱',about:'荷札 W-02　／　倉庫分'}
  if(['request','hold','release','holdProof'].includes(id))return {
    amount:10,what:'今回の対象',packing:'店舗向け　／　依頼 R-10',about:'箱数は未確認',
  }
  // Unrecognised scene names must never silently show the whole order.
  if(point(id)>point('review'))throw Error('対象の便を確認してください')
  return {amount:100,what:'合計数量',packing:'20個入り × 5箱',about:'仕様 S-03　／　図面 D1'}
}
// Read-only examples of the same purchase at successive points. A reservation
// does not add to stock. Neither simulated leg may advance the other.
export const warehousePlan=[
  {label:'登録前',booked:0,received:0,unallocated:40},
  {label:'W-01 予定',booked:20,received:0,unallocated:20},
  {label:'W-01 入庫',booked:20,received:20,unallocated:20},
  {label:'W-02 予定',booked:40,received:20,unallocated:0},
  {label:'W-02 入庫',booked:40,received:40,unallocated:0},
] as const

// One order already has 3 direct shipments and a warehouse booking.
// The extra report changes the decision on future allocations only.
export function cartonShortage(){
  const direct=scopeOf('direct').amount,booked=warehousePlan[1].booked
  const box=scopeOf('inbound').amount,approved=92
  const available=approved-direct-booked
  return {direct,booked,box,approved,available,open:warehousePlan[1].unallocated,short:box-available}
}

// These are alternative states of the same order. No view action grants
// clearance, records an inspection or changes the main walk-through.
export type HandoffScene='short'|'pending'|'report'|'interrupted'|'desk'|'result'|'returned'|'released'
export function handoffView(scene:HandoffScene,matched:boolean){
  const review=scene==='short'||scene==='pending'||scene==='report'
  const actor:Who=review||scene==='desk'||scene==='result'?'運営':'輸出業者'
  const shortage=cartonShortage()
  const next=(
    title:string,detail:string,action:string,destination:HandoffScene|null,
  )=>({title,detail,action,destination,actor,review,shortage})
  switch(scene){
    case 'short':return next('次の1箱に、あと'+shortage.short+'個の承認が必要です',
      '直送'+shortage.direct+'個と倉庫予定'+shortage.booked+'個を手配済み。次の1箱は、検品の承認数がそろうまで保留です。',
      '工場が再報告した場面へ','pending')
    case 'pending':return next('最新の検品報告を確認してください',
      '工場から100個分の報告が届きました。確認が終わるまで、次の箱の手配を止めています。',
      '最新の検品報告を見る','report')
    case 'report':return next('工場が100個を報告しました',
      '製品写真、梱包写真、検品動画の3点を照合します。報告数はまだ承認されていません。',
      '配送中の第2便を見る','interrupted')
    case 'interrupted':return next('受領を記録中に通信が切れました',
      '運営の配送担当の確認待ちです。結果が分かるまで、受領を入力し直さないでください。',
      '運営の画面を見る','desk')
    case 'desk':return next('第2便の受領結果を確認',
      '輸出担当の入力が届いたか確認します。同じ数量の第1便は別の受付です。',
      '第2便の元の受付を照合','result')
    case 'result':return matched?next('元の受付と一致しました',
      '本人・発注・便・担当区間と内容の一致を確認。入力は保留のままです。',
      '輸出担当が再び開いた画面へ','returned'):next('受領結果はまだ不明です',
      '元の受付を特定できません。運営の配送担当が確認を続けます。',
      '輸出担当が再び開いた画面へ','returned')
    case 'returned':return matched?next('受領は記録済みです',
      '再入力は不要です。次の作業は保留の解除をお待ちください。',
      '別途、保留が解除された場面へ','released'):next('運営の確認待ちです',
      '受領の入力は保留中です。運営の確認が終わるまで、この便の作業は進められません。',
      '一致した場合の見本を見る','result')
    case 'released':
      if(!matched)throw Error('未確認の便は再開できません')
      return next('次は輸出許可書の照合です',
        '運営が受領を確認し、この便の保留が別途解除された例です。受領の入力は済んでいます。',
        '見本を閉じる',null)
  }
}

export const shipmentWork=(id:string)=>({
  inbound:'入庫',request:'出荷依頼',hold:'在庫確保',release:'出庫',
} as Record<string,string>)[id]

export function move(s:Exercise,seen:string,checked:boolean,lost:boolean):Exercise{
  const step=stepAt(s.index)
  if(step.owner!==s.viewer||seen!==step.id||s.index===terminal||s.unknown||s.stale||s.unselected||
    (step.check&&!checked))throw Error('この見本で進められる作業を確認してください')
  return {...s,index:s.index+1,unknown:step.id==='release'&&lost}
}
export function display(s:Exercise){
  const {index,viewer}=s
  const step=stepAt(index)
  const before=(id:string)=>index<point(id)
  const isStock=index>=point('request')
  const operator=viewer==='運営'
  const buyer=viewer==='顧客'
  const privateOffer=operator||buyer
  const visible=(event:Scene)=>operator||event.owner===viewer||
    (buyer&&['spec','quote','invoice','bank','revise','proof','hold','release'].includes(event.id))||
    (viewer==='工場'&&['invite','purchase','revise','sign','review'].includes(event.id))||
    (viewer==='輸出業者'&&event.id==='depart')||
    (viewer==='日本ロジ'&&['hold'].includes(event.id))
  // While the acknowledgement is missing nobody sees an inferred ledger result.
  const known=s.unknown?point('release'):index
  const receipts=series.slice(0,known).filter(visible).reverse()
  const selected=!s.unknown&&step.owner===viewer
  const stock=isStock&&known>=point('request')&&(privateOffer||viewer==='日本ロジ')?
    known===terminal?[30,0,30]:known===point('release')?[40,10,30]:[40,0,40]:null
  return {step,selected,receipts,stock,privateOffer,operator,buyer,
    showPrice:privateOffer&&!before('quote')&&before('firstProof'),
    showPo:!before('firstProof')&&(operator||viewer==='工場'),canStart:selected&&!s.unknown&&!s.stale&&!s.unselected&&index<terminal,
    next:index<terminal?stepAt(index+1):null}
}
