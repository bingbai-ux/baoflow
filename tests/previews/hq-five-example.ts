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
  {id:'case',stage:1,owner:'運営',title:'相談を案件にまとめる',action:'仕様の確認へ進む',done:'相談を登録',
    ref:'相談 C-07',due:'1月8日 10:00',note:'温かい飲み物用の紙カップを100個。相談の会社と納品希望日を引き継ぎます。'},
  {id:'spec',stage:2,owner:'運営',title:'紙カップの仕様を確認',action:'仕様を工場に渡す',done:'仕様を共有',
    ref:'仕様 S-03',due:'1月8日 15:00',note:'口径90 mm、底径55 mm、高さ110 mm。片面PE、正面に単色印刷。図面は照合用の見本です。'},
  {id:'rfq',stage:3,owner:'工場',title:'1箱の入数を回答',action:'20個入りで回答する',done:'梱包の変更を回答',
    ref:'見積依頼 RF-08',due:'1月9日 12:00',note:'依頼の総数は100個。今回対応できる梱包を運営に伝えます。'},
  {id:'quote',stage:4,owner:'運営',title:'梱包の変更を確認',action:'見積を顧客に渡す',done:'見積を提示',
    ref:'見積 Q-02',due:'1月9日 17:00',note:'工場から入数の変更が届きました。顧客に渡す見積の箱数を確認してください。'},
  {id:'agree',stage:4,owner:'顧客',title:'見積と支払条件を確認',action:'この見積に同意する',done:'見積に同意',
    ref:'見積 Q-02',due:'1月10日 12:00',note:'商品は同じ100個。箱の数と支払いのタイミングを確認してください。',check:'金額、箱数、支払条件を確認しました'},
  {id:'report',stage:5,owner:'顧客',title:'前受分の振込を申告',action:'振込済みと申告する',done:'前受金を申告',
    ref:'請求 I-07',due:'1月12日 15:00',note:'申告後に運営が着金を確認します。結果はこの請求書から確認できます。',check:'振込の控えで金額を確認しました'},
  {id:'bank',stage:5,owner:'運営',title:'申告と入金明細を照合',action:'着金の確認を記録する',done:'前受分の着金を確認',
    ref:'請求 I-07',due:'1月12日 17:00',note:'顧客の申告は1,394円。見本の銀行明細 B-14 の金額と請求先を確認してください。',check:'申告と銀行明細が一致しています'},
  {id:'purchase',stage:5,owner:'運営',title:'工場へ渡す発注内容を確認',action:'発注内容を工場に渡す',done:'発注内容を共有',
    ref:'合意 A-01',due:'1月13日 10:00',note:'発注の後に、顧客と工場が同じ校正版を確認します。製造はまだ開始できません。',check:'工場、仕様、梱包、前受条件を確認しました'},
  {id:'proof',stage:6,owner:'工場',title:'修正版の印刷位置を確認',action:'校正 V2 を承認する',done:'校正 V2 を工場が承認',
    ref:'校正 V2',due:'1月14日 10:00',note:'旧版 V1 の指摘はロゴの位置です。発注書の印刷位置と修正版を照合してください。',check:'修正版の位置と刷色を確認しました'},
  {id:'sign',stage:6,owner:'顧客',title:'印刷する版を確認',action:'校正 V2 を承認する',done:'校正 V2 を顧客が承認',
    ref:'校正 V2',due:'1月14日 15:00',note:'工場が修正版を確認しました。顧客の承認はこの版だけに適用されます。',check:'修正版の位置と刷色を確認しました'},
  {id:'make',stage:7,owner:'工場',title:'製造数と検品資料を確認',action:'検品資料を提出する',done:'検品資料を提出',
    ref:'製造ロット L-12',due:'1月17日 12:00',note:'校正 V2 は両者が承認済み。製造開始の記録と、製品・梱包の写真と動画の見本を照合します。',check:'100個と3点の資料を照合しました'},
  {id:'review',stage:7,owner:'運営',title:'工場からの検品資料を確認',action:'検品結果を承認する',done:'検品結果を承認',
    ref:'検品 QC-01',due:'1月17日 17:00',note:'ロット L-12 の完工数量と証拠を確認します。輸出の許可は別途、担当者が記録します。',check:'数量と最新の検品資料を確認しました'},
  {id:'export',stage:8,owner:'輸出業者',title:'第2便の輸出許可を記録',action:'輸出許可を記録する',done:'第2便の輸出許可を記録',
    ref:'第2便 D-02',due:'1月18日 12:00',note:'中国側で受領した便です。数量が同じ第1便と取り違えないよう、許可書の便名を確認します。',check:'第2便の許可書を照合しました'},
  {id:'handover',stage:8,owner:'運営',title:'国内への引き継ぎを確認',action:'国内の担当に引き継ぐ',done:'国内の担当に引き継ぎ',
    ref:'輸送記録 T-12',due:'1月23日 15:00',note:'国際輸送、食品届出、輸入許可の別々の記録例を確認します。輸出許可だけでは進めません。',check:'国内到着と輸入許可を別々に確認しました'},
  {id:'direct',stage:9,owner:'顧客',title:'直送分の受領を確認',action:'直送60個の検収を記録する',done:'直送分60個を検収',
    ref:'直送 D-01〜03',due:'1月24日 12:00',note:'20個ずつ3便、計60個を確認。倉庫へ向かう40個は含めません。',check:'3便それぞれの受取数量を確認しました'},
  {id:'inbound',stage:9,owner:'日本ロジ',title:'予定と入庫数を照合',action:'入庫した数量を記録する',done:'倉庫に40個を入庫',
    ref:'入庫 W-01・02',due:'1月24日 14:00',note:'入庫予定は2件、それぞれ20個入り1箱。予定と実際に届いた箱を照合します。',check:'2件それぞれ20個、合計2箱を確認しました'},
  {id:'request',stage:9,owner:'顧客',title:'倉庫からの出荷を依頼',action:'10個の出荷を依頼する',done:'10個の出荷を依頼',
    ref:'依頼 R-10',due:'1月25日 10:00',note:'店舗用4個と催事用6個をまとめて依頼します。運営が確認すると10個が確保されます。'},
  {id:'hold',stage:9,owner:'運営',title:'出荷の依頼を確認',action:'10個を確保する',done:'10個を確保',
    ref:'依頼 R-10',due:'1月25日 12:00',note:'内訳は4個と6個。同じ依頼の合計10個を確保して、倉庫担当に渡します。'},
  {id:'release',stage:9,owner:'日本ロジ',title:'確保済みの10個を出庫',action:'出庫を記録する',done:'10個を出庫',
    ref:'依頼 R-10',due:'1月25日 15:00',note:'店舗用4個、催事用6個。同じ依頼番号で、今回の出庫を記録します。',check:'依頼番号と現物10個を確認しました'},
  {id:'holdProof',stage:9,owner:'運営',title:'倉庫からの納品を照合',action:'確認方法を見る',done:'',
    ref:'依頼 R-10',due:'期限未設定',note:'出庫した10個と顧客が受け取った便を結ぶ記録がありません。倉庫の残り30個は未出庫です。'},
]
export const point=(id:string)=>{
  const index=series.findIndex(step=>step.id===id)
  if(index===-1)throw Error('見本の場面を確認できません')
  return index
}
export const stageNames=PROCESS_STAGES
export const jumps=['case','quote','proof','export','inbound','request','release','holdProof'].map(id=>series[point(id)])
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
    (buyer&&['quote','bank','proof','hold','release'].includes(event.id))||
    (viewer==='工場'&&['purchase','sign','review'].includes(event.id))||
    (viewer==='日本ロジ'&&['hold'].includes(event.id))
  // While the acknowledgement is missing nobody sees an inferred ledger result.
  const known=s.unknown?point('release'):index
  const receipts=series.slice(0,known).filter(visible).reverse()
  const selected=!s.unknown&&step.owner===viewer
  const stock=isStock&&known>=point('request')&&(privateOffer||viewer==='日本ロジ')?
    known===terminal?[30,0,30]:known===point('release')?[40,10,30]:[40,0,40]:null
  return {step,selected,receipts,stock,privateOffer,operator,buyer,
    showPrice:privateOffer&&!before('quote')&&before('proof'),
    showPo:!before('proof')&&(operator||viewer==='工場'),canStart:selected&&!s.unknown&&!s.stale&&!s.unselected&&index<terminal,
    next:index<terminal?stepAt(index+1):null}
}
