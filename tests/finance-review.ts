import assert from 'node:assert/strict'
import { compare, lead, type Known, type Paired } from './finance-forecast'
import { plan } from './fixtures/finance-warehouse'
import { windowDays, type Estimate } from './fixtures/finance-r3'

// A review request is not a new forecast. Neither prices nor order quantities
// nor delivery instructions leave this test. One series models one stock item
// and at most one fixed order. Do not infer order identity like this in live use.
export const questions={
  delay:'確定便の到着予定が遅くなりました。入荷日と現品を照合してください。',
  rise:'直近の販売増が続くか、現品とあわせて確認してください。',
  both:'入荷予定の遅れと販売増が重なりました。入荷日と現品を照合してください。',
}
export type Flag=keyof typeof questions|null
type Action=NonNullable<Estimate>['action']|null
export function additionalCheck(){
  let previous:{id:string;at:number;eta:string;quantity:number}|undefined
  return function check(known:Known,asOf:string,action:Action):Flag{
    const prior=previous
    previous=undefined
    if(!action||known.gate!=='ok'||known.input!=='pos')return null
    const {id,at,past,free}=known
    assert.equal(past.length,windowDays)
    const arrival=known.inbound?.confidence==='confirmed'?known.inbound:undefined
    if(arrival)previous={id,at,eta:arrival.eta,quantity:arrival.quantity}
    if(action==='review')return null

    // The confirmed order has moved later since the preceding opening. Would
    // current stock alone still cover the lead period and the existing buffer?
    const offset=(date:string)=>(Date.parse(date)-Date.parse(asOf))/86400000
    const delayed=arrival && prior && prior.id===id && prior.at===at-1 &&
      prior.quantity===arrival.quantity && prior.eta<arrival.eta && offset(prior.eta)<lead &&
      free<Math.ceil(past.reduce((a,b)=>a+b,0)*lead/windowDays)+plan.safetyUnits

    // A record high yesterday is not enough. Test coverage IF it persisted,
    // day by day, including confirmed supply only when it is due.
    const last=past[windowDays-1]
    let rise=false
    if(last>Math.max(...past.slice(0,-1))){
      let stock=free
      for(let n=0;n<lead;n++){
        if(arrival && offset(arrival.eta)===n)stock+=arrival.quantity
        stock-=last
        if(stock<plan.safetyUnits){rise=true;break}
      }
    }
    return delayed?(rise?'both':'delay'):rise?'rise':null
  }
}

export function reviewCounts(rows:Paired[],checks:Flag[]){
  assert.equal(rows.length,checks.length)
  const existing=rows.map(row=>({...row,warning:row.action==='unknown'?null:row.action==='review'}))
  const candidate=existing.map((row,i)=>{
    if(checks[i]===null)return row
    assert.equal(row.gate,'ok')
    assert.equal(row.warning,false)
    return {...row,warning:true}
  })
  const baseline=compare(existing),revised=compare(candidate)
  const grouped=Object.keys(questions).map(group=>{
    const extra=rows.filter((_,i)=>checks[i]===group)
    return [group,extra.length,extra.filter(r=>r.actual!==null).length]
  })
  const added=checks.filter(value=>value!==null).length
  const need=(trial:typeof baseline)=>trial.hit+trial.falseAlarm
  const dates=(trial:Paired[])=>new Set(trial.filter(r=>r.actual!==null && r.warning)
    .map(r=>r.id+'/'+(r.at+Number(r.actual)))).size
  assert.equal(added,need(revised)-need(baseline))
  assert.equal(revised.hold,baseline.hold)
  assert.equal(revised.heldShort,baseline.heldShort)
  return {n:rows.length,baseline,revised,added,grouped,reviewed:[need(baseline),need(revised)],
    firstShortDays:[dates(existing),dates(candidate)],
    changes:rows.flatMap((row,i)=>checks[i]===null?[]:[[row.id,row.at,checks[i],row.actual]])}
}
