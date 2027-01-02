// Synthetic review set, authored after the forecasting code was frozen.
// All quantities are pieces of the same cup. Day 0 starts 2027-03-08 UTC.
// requested[] includes unmet demand. past[] is fulfilled POS use, except
// for dispatch scenarios where it is warehouse issues, never POS history.
export const reviewBase='6beb03532e17240adb1d6d2797323ca6cef9fc52'
export const starts=[0,1,2,3] as const
export const windowDays=7
export type Gate='ok'|'missing'|'scope'|'old'|'revoked'|'expired'|'transfer'|'return'|'incomplete'
type Episode={
  id:string; free:number; requested:readonly number[]
  input:{kind:'pos';past:readonly number[]}|{kind:'declare';monthly:number}|
    {kind:'dispatch';past:readonly number[];nextIssues:readonly number[]}
  gates?:readonly Gate[]
  inbound?:{units:number;confidence:'confirmed'|'tentative';knownEta:readonly number[];received:number}
}
export const episodes:readonly Episode[]=[
  {id:'steady',free:82,input:{kind:'pos',past:[6,7,7,5,6,8,8]},
    requested:[7,6,5,8,6,6,7,9,6,8]},
  {id:'delay',free:66,input:{kind:'pos',past:[9,8,9,8,11,11,9]},
    inbound:{units:63,confidence:'confirmed',knownEta:[4,4,9,9],received:9},
    requested:[11,9,12,11,9,10,11,11,8,13]},
  {id:'tentative',free:52,input:{kind:'pos',past:[8,11,10,9,7,9,10]},
    inbound:{units:57,confidence:'tentative',knownEta:[4,4,4,4],received:4},
    requested:[9,10,10,8,12,9,11,10,9,7]},
  {id:'surge',free:115,input:{kind:'pos',past:[7,6,8,4,7,6,8]},
    requested:[6,8,26,29,28,32,29,27,30,22]},
  {id:'slowdown',free:96,input:{kind:'pos',past:[19,18,16,21,17,18,19]},
    requested:[3,8,4,5,7,5,4,6,3,8]},
  {id:'monthly',free:113,input:{kind:'declare',monthly:427},
    requested:[14,11,15,13,16,11,14,12,16,17]},
  {id:'issues',free:91,input:{kind:'dispatch',past:[15,18,20,17,16,18,19],nextIssues:[7,9,8]},
    requested:[7,9,8,7,10,11,8,6,9,10]},
  {id:'missing',free:64,input:{kind:'pos',past:[12,7,13,10,12,8,9]},
    gates:['missing','missing','ok','ok'],requested:[12,9,9,10,8,9,13,11,10,8]},
  {id:'scope',free:74,input:{kind:'declare',monthly:339},
    gates:['scope','old','revoked','expired'],requested:[9,9,9,12,12,8,10,14,8,9]},
  {id:'incomplete',free:48,input:{kind:'dispatch',past:[6,7,6,7,8,7,7],nextIssues:[5,7,9]},
    gates:['transfer','return','incomplete','ok'],requested:[5,7,9,8,9,8,10,7,9,6]},
  {id:'regrant',free:83,input:{kind:'declare',monthly:312},
    gates:['ok','revoked','revoked','ok'],requested:[12,11,12,15,11,13,8,14,10,12]},
]

export type Estimate={action:'review'|'watch'|'propose';quantity7:number;shortOffset:number|null}|null
export type Outcome=ReturnType<typeof measure>
const total=(numbers:readonly number[])=>numbers.reduce((sum,n)=>sum+n,0)

// Day offsets for both the forecast and the actual shortage are zero-based.
// Supply arrives before use. Unmet demand is lost, never counted as use later.
export function measure(episode:Episode,at:number,opening:number,estimate:Estimate) {
  const requested=episode.requested.slice(at,at+windowDays)
  if(requested.length!==windowDays)throw Error('採点窓が不完全です')
  let free=opening,actual:number|null=null
  for(const [n,demand] of requested.entries()){
    if(episode.inbound?.received===at+n)free+=episode.inbound.units
    if(demand>free&&actual===null)actual=n
    free=Math.max(0,free-demand)
  }
  const predicted=estimate?.shortOffset
  const hit=predicted!=null&&predicted>=0&&predicted<windowDays
  const result=!estimate?'hold':hit?(actual===null?'false':'hit'):(actual===null?'clear':'miss')
  return {id:episode.id,at,result,actual,action:estimate?.action??'unknown',
    absoluteError:estimate?Math.abs(estimate.quantity7-total(requested)):null,
    dayError:hit&&actual!==null?Math.abs(predicted-actual):null}
}

export function metrics(rows:readonly Outcome[]){
  const count=(value:string)=>rows.filter(r=>r.result===value).length
  const mean=(values:(number|null)[])=>{
    const present=values.filter(n=>n!==null)
    return present.length?Number((total(present)/present.length).toFixed(3)):null
  }
  return {n:rows.length,evaluated:rows.length-count('hold'),miss:count('miss'),falseAlarm:count('false'),
    hit:count('hit'),clear:count('clear'),hold:count('hold'),
    heldShort:rows.filter(r=>r.result==='hold'&&r.actual!==null).length,
    review:rows.filter(r=>r.action==='review').length,mae:mean(rows.map(r=>r.absoluteError)),
    dayMaeWhenBoth:mean(rows.map(r=>r.dayError))}
}
