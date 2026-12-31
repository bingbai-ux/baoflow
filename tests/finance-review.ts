import assert from 'node:assert/strict'
import { compare, lead, type Known, type Paired } from './finance-forecast'
import { plan } from './fixtures/finance-warehouse'
import { windowDays, type Estimate } from './fixtures/finance-r3'
import type { Notice } from './fixtures/finance-notices'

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

// A separate experiment. Never call additionalCheck or replace stock records.
// The replay supplies only envelopes already delivered at this opening.
export function declaredReview(known:Known,asOf:string,action:Action,short:boolean,mail:readonly Notice[]){
  const baseline={warning:action===null || known.gate!=='ok'?null:action==='review',used:false}
  if(baseline.warning===null || known.input!=='pos' ||
     known.inbound?.confidence==='tentative')return baseline
  const cutoff=known.at*24
  const plans=mail.filter(m=>m.kind==='plan')
  const grants=mail.filter(m=>m.kind==='allow')
  if(plans.length!==1 || grants.length!==1 || mail.some(m=>m.kind==='withdraw'))return baseline
  const [record]=plans,[grant]=grants
  if(record.item!==known.id || grant.item!==known.id || !record.permission ||
     record.permission!==grant.permission || grant.purpose!=='replenishment' ||
     !(grant.hour<record.hour && record.hour<cutoff && cutoff<grant.until) ||
     ![grant.hour,grant.until,record.hour,record.from,record.through,record.daily].every(Number.isSafeInteger) ||
     record.daily<=0 ||
     record.from>record.through || record.from>=known.at+lead || record.through<known.at)return baseline

  // Never downgrade a projected outright stockout. Only the counterfactual
  // staff review is scored. A declaration is never treated as observed use.
  if(short)return {warning:true,used:true}
  const rate=known.past.reduce((total,n)=>total+n,0)
  const eta=known.inbound && (Date.parse(known.inbound.eta)-Date.parse(asOf))/86400000
  let supply=known.free,demand=0
  for(let offset=0;offset<lead;offset++){
    if(known.inbound && eta===offset)supply+=known.inbound.quantity
    const day=known.at+offset
    demand+=record.from<=day && day<=record.through?record.daily*windowDays:rate
    if(supply-Math.ceil(demand/windowDays)<plan.safetyUnits)return {warning:true,used:true}
  }
  return {warning:false,used:true}
}

export function noticeCounts(rows:Paired[],decisions:ReturnType<typeof declaredReview>[],rapid:boolean[]){
  assert.equal(rows.length,decisions.length)
  assert.equal(rows.length,rapid.length)
  const original=rows.map(row=>({...row,warning:row.action==='unknown'?null:row.action==='review'}))
  const trial=original.map((row,i)=>{
    const {warning,used}=decisions[i]
    assert.equal(warning===null,row.warning===null)
    if(!used || row.gate!=='ok')assert.equal(warning,row.warning)
    if(row.result==='hit'||row.result==='false')assert.equal(warning,true)
    return {...row,warning}
  })
  const dates=(set:Paired[])=>new Set(set.filter(r=>r.actual!==null).map(r=>r.id+'/'+(r.at+Number(r.actual))))
  const count=(set:Paired[])=>{
    const summary=compare(set),surges=set.filter((_,i)=>rapid[i])
    const covered=dates(set.filter(r=>r.warning))
    return {...summary,checks:summary.hit+summary.falseAlarm,rapidMiss:compare(surges).miss,
      days:covered.size,rapidDays:dates(surges.filter(r=>r.warning)).size,repeatHits:summary.hit-covered.size}
  }
  const baseline=count(original),candidate=count(trial)
  const added=trial.filter((r,i)=>r.warning&&!original[i].warning)
  const removed=trial.filter((r,i)=>!r.warning&&original[i].warning)
  const missesAdded=removed.filter(r=>r.actual!==null).length
  const passes=candidate.miss<baseline.miss && candidate.rapidMiss<baseline.rapidMiss &&
    candidate.falseAlarm<baseline.falseAlarm && candidate.checks<baseline.checks &&
    candidate.rapidDays>baseline.rapidDays && missesAdded===0
  assert.equal(candidate.checks-baseline.checks,added.length-removed.length)
  return {n:rows.length,used:decisions.filter(d=>d.used).length,
    rapidShort:original.filter((r,i)=>rapid[i] && r.warning!==null && r.actual!==null).length,
    allDays:dates(original).size,heldOnlyDays:dates(original).size-dates(original.filter(r=>r.warning!==null)).size,
    baseline,candidate,added:added.length,removed:removed.length,missesAdded,passes}
}
