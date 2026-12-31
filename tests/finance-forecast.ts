import type { Arrival } from '../src/lib/finance/warehouse'
import { plan } from './fixtures/finance-warehouse'
import { episodes, windowDays, type Gate, type Outcome } from './fixtures/finance-r3'

// Only information available at the start of the day. In particular neither
// future demand nor actual receipt dates are fields of this type.
export type Known={id:string;at:number;free:number;gate:Gate;input:'pos'|'dispatch'|'declare';past:number[];
  monthly?:number;inbound?:Pick<Arrival,'eta'|'confidence'|'quantity'>}
export const lead=Object.values(plan.leadDays).reduce((n,d)=>n+d,0)

// A single reorder point, not a guessed date of first shortage. The current
// forecast checks the day-by-day sequence of incoming stock and consumption.
export function reorderPoint({gate,input,free,past,monthly,inbound}:Known,asOf:string){
  if(gate!=='ok')return null
  const declared=input==='declare'
  const total=declared?monthly:past.reduce((n,q)=>n+q,0)
  if(total===undefined || (!declared && past.length!==windowDays))throw Error('基準の使用量が不足しています')
  const threshold=plan.safetyUnits+Math.ceil(total*lead/(declared?30:windowDays))
  const eta=inbound && Date.parse(inbound.eta)-Date.parse(asOf)
  const received=inbound?.confidence==='confirmed' && eta!==undefined && eta>=0 && eta<lead*86400000
    ? inbound.quantity:0
  return free+received<=threshold
}

// Staff prompts only. Never put the withdrawn amount or a fabricated
// purchasing recommendation in a handoff.
export const followUp={
  missing:'在庫担当が販売記録と実棚を照合する',
  scope:'許諾担当が全拠点分の利用範囲を確認する',
  old:'許諾担当が申告の最新版と同意の版を照合する',
  revoked:'許諾担当が利用停止を確認し、本人の再同意と再申告を待つ',
  expired:'許諾担当が失効を確認し、新たな同意と申告を待つ',
  transfer:'倉庫担当が拠点間移動を除いて照合する',
  return:'倉庫担当が返品を除いて照合する',
  incomplete:'倉庫担当が対象期間の出庫記録をそろえる',
} satisfies Record<Exclude<Gate,'ok'>,string>

export type Paired=Outcome & {warning:boolean|null;gate:Gate}
export function compare(rows:readonly Paired[]){
  const count=(warn:boolean|null,short:boolean)=>rows.filter(r=>r.warning===warn && (r.actual!==null)===short).length
  const hold=rows.filter(r=>r.warning===null)
  return {miss:count(false,true),falseAlarm:count(true,false),hit:count(true,true),clear:count(false,false),
    hold:hold.length,heldShort:count(null,true)}
}

// Separate synthetic sequences. Day 0 is 2027-07-12 UTC. One seven-day
// window per morning, thirteen demand observations per sequence.
export const mornings=[0,1,2,3,4,5,6] as const
export const unused:typeof episodes=[
  {id:'july-steady',free:150,input:{kind:'pos',past:[11,9,10,10,11,12,9]},
    requested:[9,11,9,12,11,10,8,9,11,10,11,11,9]},
  {id:'july-surge',free:164,input:{kind:'pos',past:[8,8,11,9,11,10,9]},
    requested:[9,10,8,32,34,25,28,24,20,15,12,11,11]},
  {id:'july-slowdown',free:91,input:{kind:'pos',past:[17,16,17,15,14,15,14]},
    requested:[16,13,4,5,4,7,5,6,4,5,4,4,5]},
  {id:'july-delay',free:62,input:{kind:'pos',past:[10,9,12,11,12,10,12]},
    inbound:{units:80,confidence:'confirmed',knownEta:[3,3,5,5,9,9,9],received:9},
    requested:[10,10,11,10,9,11,12,12,12,9,10,10,11]},
  {id:'july-gap',free:36,input:{kind:'pos',past:[8,11,12,11,9,8,9]},
    inbound:{units:96,confidence:'confirmed',knownEta:[6,6,6,6,6,6,6],received:6},
    requested:[10,11,8,10,10,12,11,12,8,10,11,9,9]},
  {id:'july-tentative',free:75,input:{kind:'pos',past:[10,11,12,11,11,9,10]},
    inbound:{units:61,confidence:'tentative',knownEta:[6,6,6,6,6,6,6],received:6},
    requested:[11,11,9,10,9,10,12,12,11,10,12,9,11]},
  {id:'july-missing',free:92,input:{kind:'pos',past:[13,15,15,13,16,14,11]},
    gates:['missing','missing','ok','ok','ok','ok','ok'],requested:[13,15,14,14,11,12,13,15,13,13,12,14,11]},
  {id:'july-monthly',free:130,input:{kind:'declare',monthly:498},
    gates:['scope','old','ok','ok','ok','ok','expired'],requested:[18,16,15,19,16,15,14,12,14,12,15,11,12]},
  {id:'july-issues',free:98,input:{kind:'dispatch',past:[13,10,18,13,19,13,18],nextIssues:[7,10,8,10,8,6]},
    gates:['transfer','return','incomplete','ok','ok','ok','ok'],requested:[7,8,9,8,10,7,8,10,11,8,6,10,9]},
  {id:'july-regrant',free:80,input:{kind:'declare',monthly:270},
    gates:['ok','revoked','revoked','ok','ok','ok','ok'],requested:[9,9,10,10,11,10,9,12,9,10,9,9,11]},
]
