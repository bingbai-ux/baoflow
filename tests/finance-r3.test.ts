import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buyer, cupOffer, paperCup } from './fixtures/standard-cup'
import { balance, plan } from './fixtures/finance-warehouse'
import { episodes, measure, metrics, reviewBase, starts, windowDays, type Estimate } from './fixtures/finance-r3'
import { november } from './fixtures/finance-review'
import { february, firstOpening, inbox, type Notice } from './fixtures/finance-notices'
import { additionalCheck, declaredReview, noticeCounts, reviewCounts, type Flag } from './finance-review'
import { compare, followUp, lead, mornings, reorderPoint, unused, type Known, type Paired } from './finance-forecast'
import { estimateUsage, type UsageAuthority, type UsageSignal } from '../src/lib/finance/usage'
import type { Balance, Forecast } from '../src/lib/finance/warehouse'

const ms=86400000
const calendar=(start:string)=>(n:number)=>new Date(Date.parse(start)+n*ms).toISOString().slice(0,10)
const reserved=13

// No demand at or after the cutoff, actual receipt date, future ETA changes,
// prices, future issue amounts or other cutoffs are arguments to this function.
function predict({id,at,free,gate,input,past,monthly,inbound}:Known,day:ReturnType<typeof calendar>){
  const asOf=day(at),revision=at+1,now=Date.parse(asOf)
  const {clientId,sku,specRevision,packingRevision}=plan
  const key={clientId,sku,specRevision,packingRevision,unit:paperCup.unit}
  const holding={...key,itemId:'stock-'+id,locationId:'site-'+id}
  const consentId='consent-'+id,consentRevision=(id==='regrant'||id==='july-regrant')&&at>=3?2:1
  const record={...key,recordedAt:new Date(now).toISOString(),revision,consentId,consentRevision,evidenceId:'usage-'+id}
  const daysKnown=past.map((quantity,i)=>{
    const date=day(at-windowDays+i)
    return {evidenceId:id+'-'+date,from:date,through:date,quantity}
  })
  const issues=input==='dispatch'?daysKnown.map(row=>({
    id:row.evidenceId,requestId:'issue-'+row.evidenceId,clientId,item_id:holding.itemId,
    quantity_unit:holding.unit,occurred_on:row.from,quantity_delta:-row.quantity,
  })):[]
  const counted=free+reserved
  const state:Balance={...balance,holding,counted,stock:{...balance.stock,id:holding.itemId,
    quantity_on_hand:counted,reserved_quantity:reserved,updated_at:record.recordedAt,cartons_verified:false},
    reservations:[{...holding,state:'held',requestId:'reserved',quantity:reserved},
      ...issues.map(row=>({...holding,state:'shipped' as const,requestId:row.requestId,quantity:-row.quantity_delta}))],
    dispatches:issues}
  const forecast:Forecast={...plan,...holding,revision,asOf,consentId,
    arrivals:inbound?[{...holding,...inbound,orderId:'eta-'+id}]:[],
    history:input==='pos'&&gate!=='missing'?daysKnown.map(row=>({...holding,...row,consentId,source:'pos'})):[]}
  const item={...holding,...record,from:day(at-windowDays),through:day(at-1),scope:'stock-item' as const,
    ids:daysKnown.map(row=>row.evidenceId),quantity:past.reduce((a,b)=>a+b,0)}
  let signal:UsageSignal|null
  if(gate==='missing')signal=null
  else if(input==='declare'){
    assert.ok(monthly)
    signal={...record,scope:'all-sites',source:'declared-estimate',period:'month',quantity:monthly,scale:1}
  }else if(input==='dispatch'){
    signal={...item,source:'dispatch-estimate',complete:gate!=='incomplete',transfersExcluded:gate!=='transfer',
      returnsExcluded:gate!=='return',assumption:'same-pace'}
  }else signal={...item,source:'pos'}
  const current=gate==='revoked'?null:gate==='old'&&signal?{...signal,revision:revision+1}:structuredClone(signal)
  const authority:UsageAuthority={...holding,actorId:buyer.actorId,purpose:'replenishment',consentId,consentRevision,
    evidenceId:record.evidenceId,scope:input==='declare'?'all-sites':'stock-item',
    allSitesPool:input==='declare'&&gate!=='scope',active:gate!=='revoked',record:current,
    fromMs:Date.parse(day(consentRevision===2?3:-14)),untilMs:gate==='expired'?now:Date.parse(day(15))}
  const result=estimateUsage(buyer,{...cupOffer,price:null},state,forecast,signal,authority,now)
  if(gate!=='ok'){
    assert.equal(result.state,'unknown',id+' '+asOf)
    assert.deepEqual([result.stockoutOn,result.reorderBy,result.quantity],[null,null,null])
    assert.equal('projection' in result,false)
    return null
  }
  assert.equal(result.state,'forecast',id+' '+asOf)
  assert.equal(result.projection.available,free)
  assert.equal(result.confidence,input==='declare'?'reported':input==='dispatch'?'proxy':'observed')
  if(input!=='pos')assert.notEqual(result.action,'propose')
  const {total,days}=result.projection
  return {action:result.action,quantity7:total*windowDays/days,
    shortOffset:result.stockoutOn===null?null:(Date.parse(result.stockoutOn)-now)/ms}
}

function replay(series:typeof episodes,openings:readonly number[],day:ReturnType<typeof calendar>,
  observe?:(known:Known,asOf:string,action:NonNullable<Estimate>['action']|null,short:boolean)=>void){
  const rows:Paired[]=[]
  assert.deepEqual(openings,Array.from({length:openings.length},(_,i)=>i))
  assert.deepEqual([lead,plan.safetyUnits,windowDays],[7,10,7])
  for(const episode of series){
    const {id,inbound,input,requested}=episode
    const history=input.kind==='declare'?[]:[...input.past]
    let free=episode.free
    assert.equal(requested.length,openings.length+windowDays-1)
    if(episode.gates)assert.equal(episode.gates.length,openings.length)
    if(inbound)assert.equal(inbound.knownEta.length,openings.length)
    if(input.kind!=='declare')assert.equal(input.past.length,windowDays)
    if(input.kind==='dispatch')assert.equal(input.nextIssues.length,openings.length-1)
    for(const at of openings){
      const known:Known={id,at,free,input:input.kind,gate:episode.gates?.[at]??'ok',
        monthly:input.kind==='declare'?input.monthly:undefined,past:history.slice(-windowDays),
        inbound:inbound&&{eta:day(inbound.knownEta[at]),confidence:inbound.confidence,quantity:inbound.units}}
      const warning=reorderPoint(known,day(at))
      const estimate=predict(known,day)
      assert.equal(warning===null,estimate===null)
      if(known.gate!=='ok')assert.ok(followUp[known.gate])
      const short=estimate?.shortOffset
      observe?.(structuredClone(known),day(at),estimate?.action??null,short!=null && short>=0 && short<windowDays)
      rows.push({...measure(episode,at,free,estimate),warning,gate:known.gate})
      // Only after scoring, close today for the next opening count.
      if(inbound?.received===at)free+=inbound.units
      const fulfilled=Math.min(free,requested[at])
      if(input.kind==='pos')history.push(fulfilled)
      if(input.kind==='dispatch'&&at<openings.length-1)history.push(input.nextIssues[at])
      free-=fulfilled
    }
  }
  return rows
}

function pairedSummary(rows:Paired[]){
  const summary=metrics(rows)
  assert.equal(summary.n,summary.evaluated+summary.hold)
  assert.equal(summary.evaluated,summary.hit+summary.clear+summary.miss+summary.falseAlarm)
  const base=compare(rows)
  assert.equal(base.hold,summary.hold)
  assert.equal(base.heldShort,summary.heldShort)
  assert.equal(base.hit+base.miss,summary.hit+summary.miss)
  assert.equal(base.clear+base.falseAlarm,summary.clear+summary.falseAlarm)
  const held=Object.entries(followUp).map(([gate,check])=>{
    const group=rows.filter(r=>r.gate===gate)
    assert.ok(group.every(r=>r.result==='hold' && r.warning===null && r.action==='unknown'))
    return {gate,hold:group.length,heldShort:group.filter(r=>r.actual!==null).length,check}
  })
  assert.equal(held.reduce((n,r)=>n+r.hold,0),summary.hold)
  const groups=[...new Set(rows.map(r=>r.id))].map(id=>{
    const group=rows.filter(r=>r.id===id)
    const current=metrics(group),simple=compare(group)
    return [id,current.miss,current.falseAlarm,simple.miss,simple.falseAlarm,current.hold,current.heldShort]
  })
  return {summary,base,held,groups}
}

test('固定した合成11系列で毎朝7日先までの欠品・誤差と保留を分離する',t=>{
  const day=calendar('2027-03-08')
  const rows=replay(episodes,starts,day)
  const {summary,base,held,groups}=pairedSummary(rows)
  assert.deepEqual(summary,{n:44,evaluated:33,miss:6,falseAlarm:13,hit:8,clear:6,hold:11,heldShort:10,
    review:23,mae:33.543,dayMaeWhenBoth:0})
  assert.equal(rows.filter(r=>r.id==='surge'&&r.result==='miss').length,4)
  t.diagnostic('base '+reviewBase)
  t.diagnostic('all '+JSON.stringify(summary))
  for(const n of starts)t.diagnostic(day(n)+' '+JSON.stringify(metrics(rows.filter(row=>row.at===n))))
  for(const {id} of episodes)t.diagnostic(id+' '+JSON.stringify(metrics(rows.filter(row=>row.id===id))))
  t.diagnostic('March '+JSON.stringify({base,held,groups}))
})

test('補充基準は安全在庫を含む7日分以下。期間外と未確定の入荷を加えず、許諾停止なら保留',()=>{
  const asOf='2027-07-12'
  const item:Known={id:'boundary',at:0,gate:'ok',input:'pos',free:80,past:[10,10,10,10,10,10,10]}
  const inbound={quantity:1,confidence:'confirmed' as const,eta:'2027-07-18'}
  assert.equal(reorderPoint(item,asOf),true)
  assert.equal(reorderPoint({...item,free:81},asOf),false)
  assert.equal(reorderPoint({...item,inbound},asOf),false)
  assert.equal(reorderPoint({...item,inbound:{...inbound,eta:'2027-07-19'}},asOf),true)
  assert.equal(reorderPoint({...item,inbound:{...inbound,confidence:'tentative'}},asOf),true)
  assert.equal(reorderPoint({...item,gate:'revoked'},asOf),null)
})

test('別の合成10系列・70時点で同じ朝の情報から2方式を比較し、保留中の欠品も全件報告する',t=>{
  const combined=[...episodes,...unused]
  assert.equal(new Set(combined.map(s=>s.id)).size,21)
  assert.equal(new Set(combined.map(s=>JSON.stringify(s.requested))).size,21)
  const rows=replay(unused,mornings,calendar('2027-07-12'))
  assert.equal(rows.length,70)
  t.diagnostic('July '+JSON.stringify(pairedSummary(rows)))
})

test('確定した同一便の前日との差と直近の販売増だけを扱い、既存の確認依頼と重ねない',()=>{
  const day=calendar('2027-11-01')
  const first:Known={id:'local',at:0,gate:'ok',input:'pos',free:70,past:[10,10,10,10,10,10,10],
    inbound:{quantity:90,confidence:'confirmed',eta:day(3)}}
  const second={...first,at:1,inbound:{...first.inbound!,eta:day(5)}}
  const changed={...second,past:[10,10,10,10,10,10,20]}
  const check=additionalCheck()
  assert.equal(check(first,day(0),'watch'),null)
  assert.equal(check(second,day(1),'watch'),'delay')
  assert.equal(check({...second,at:2},day(2),'watch'),null)
  assert.equal(check(first,day(0),'watch'),null)
  assert.equal(check(changed,day(1),'watch'),'both')
  assert.equal(check(changed,day(1),'review'),null)
  assert.equal(check({...changed,input:'dispatch'},day(1),'watch'),null)
  assert.equal(check({...changed,gate:'revoked'},day(1),null),null)
  assert.equal(check(second,day(1),'watch'),null)
  for(const prior of [{...first,gate:'missing' as const},{...first,id:'other'},{...first,at:-1},
    {...first,inbound:{...first.inbound!,quantity:80}},
    {...first,inbound:{...first.inbound!,confidence:'tentative' as const}}]){
    const run=additionalCheck()
    run(prior,day(prior.at),prior.gate==='ok'?'watch':null)
    assert.equal(run(second,day(1),'watch'),null)
  }
  const ample={...changed,inbound:{...second.inbound,eta:day(3)}}
  assert.equal(additionalCheck()(ample,day(1),'watch'),null)
  assert.equal(additionalCheck()({...ample,inbound:{...ample.inbound,confidence:'tentative'}},day(1),'watch'),'rise')
})

test('既知の44・70時点と新規16系列を分け、追加の確認負担・見逃し・誤報を比較する',t=>{
  const all=[...episodes,...unused,...november]
  assert.equal(all.length,37)
  assert.equal(new Set(all.map(r=>r.id)).size,37)
  assert.equal(new Set(all.map(r=>JSON.stringify(r.requested))).size,37)
  for(const [date,series,openings] of [
    ['2027-03-08',episodes,starts],['2027-07-12',unused,mornings],['2027-11-01',november,mornings],
  ] as const){
    const check=additionalCheck(),checks:Flag[]=[]
    const rows=replay(series,openings,calendar(date),
      (known,asOf,action)=>checks.push(check(known,asOf,action)))
    const result=reviewCounts(rows,checks)
    assert.equal(result.n,series.length*openings.length)
    // Regression checks recorded after the first scoring run on 9bb3aff.
    const count=(r:typeof result.baseline)=>[r.miss,r.falseAlarm,r.hit,r.clear,r.hold,r.heldShort]
    assert.deepEqual([count(result.baseline),count(result.revised),result.reviewed,result.firstShortDays],{
      '2027-03-08':[[6,15,8,4,11,10],[5,15,9,4,11,10],[23,24],[5,6]],
      '2027-07-12':[[6,16,29,9,10,3],[5,16,30,9,10,3],[45,46],[10,10]],
      '2027-11-01':[[24,10,19,48,11,5],[19,14,24,44,11,5],[29,38],[7,7]],
    }[date])
    t.diagnostic(date+' '+JSON.stringify({forecast:metrics(rows),...result}))
  }
})

test('将来の販売、予定変更、実入荷を差し替えても当朝までの判断は同じ',()=>{
  const base=november.find(r=>r.id==='delivery-slips')
  assert.ok(base?.inbound)
  const run=(item:typeof base)=>{
    const check=additionalCheck(),flags:Flag[]=[]
    const rows=replay([item],mornings,calendar('2027-11-01'),
      (known,asOf,action)=>flags.push(check(known,asOf,action)))
    return {firstTwo:flags.slice(0,2),actual:rows[1].actual}
  }
  const original=run(base)
  const changed=run({...base,requested:base.requested.map((v,i)=>i===0?v:1),
    inbound:{...base.inbound,received:6,knownEta:[3,5,6,6,6,6,6]}})
  assert.deepEqual(original.firstTwo,[null,'delay'])
  assert.deepEqual(changed.firstTwo,original.firstTwo)
  assert.notEqual(original.actual,null)
  assert.equal(changed.actual,null)
})

function withNotices(series:typeof episodes,mail:readonly Notice[]){
  const decisions:ReturnType<typeof declaredReview>[]=[]
  const rows=replay(series,mornings,calendar(firstOpening),(known,asOf,action,short)=>{
    const cutoff=known.at*24
    const delivered=known.gate==='ok'?mail.filter(m=>m.hour<=cutoff && m.item===known.id &&
      (m.kind!=='plan'||m.hour<cutoff)):[]
    decisions.push(declaredReview(known,asOf,action,short,delivered))
  })
  return {rows,decisions}
}

test('事前申告の比較 | 未使用の16系列を全件採点し、初回欠品日の重複と保留を分ける',t=>{
  const combined=[...episodes,...unused,...november,...february]
  assert.equal(combined.length,53)
  assert.equal(new Set(combined.map(s=>s.id)).size,combined.length)
  assert.equal(new Set(combined.map(s=>JSON.stringify(s.requested))).size,combined.length)
  assert.ok(inbox.every(e=>february.some(s=>s.id===e.item)))
  const {rows,decisions}=withNotices(february,inbox)
  assert.equal(rows.length,112)
  // Scoring labels only, computed after all decisions. A surge window
  // contains two consecutive days at twice the pre-series mean or higher.
  const rapid=rows.map(({id,at})=>{
    const episode=february.find(s=>s.id===id)
    assert.ok(episode?.input.kind==='pos')
    const total=episode.input.past.reduce((s,n)=>s+n,0)
    return episode.requested.slice(at,at+windowDays).some((n,i,demand)=>
      i>0 && Math.min(n,demand[i-1])*windowDays>=2*total)
  })
  const result=noticeCounts(rows,decisions,rapid)
  t.diagnostic('notices '+JSON.stringify(result))
  // Regression only. The first score on af2b9f0 was recorded before these assertions.
  assert.deepEqual(result,{n:112,used:67,rapidShort:49,allDays:12,heldOnlyDays:0,
    baseline:{miss:31,falseAlarm:22,hit:26,clear:27,hold:6,heldShort:6,checks:48,
      rapidMiss:31,days:10,rapidDays:8,repeatHits:16},
    candidate:{miss:19,falseAlarm:31,hit:38,clear:18,hold:6,heldShort:6,checks:69,
      rapidMiss:18,days:12,rapidDays:10,repeatHits:26},
    added:28,removed:7,missesAdded:1,passes:false})
  // One synthetic token per opening for an independent arithmetic check.
  // Existing and trial reviews, use of a declaration, surge label, first shortage offset.
  const mark=(b:boolean|null)=>b===null?'?':b?'1':'0'
  const trace=rows.map(({action,actual},i)=>mark(action==='unknown'?null:action==='review')+
    mark(decisions[i].warning)+mark(decisions[i].used)+mark(rapid[i])+(actual??'-'))
  t.diagnostic('noticeTrace '+trace.join(' '))
})

test('申告の受信、許諾、撤回と有効範囲を照合。重複、別の対象、利用停止は追加判断に使わない',()=>{
  const known:Known={id:'test',at:1,free:100,gate:'ok',input:'pos',past:[10,10,10,10,10,10,10]}
  const envelope={item:'test',permission:'permit'}
  const permit:Notice={...envelope,hour:-12,kind:'allow',purpose:'replenishment',until:72}
  const record:Notice={...envelope,hour:23,kind:'plan',from:1,through:7,daily:20}
  const check=(mail:Notice[])=>declaredReview(known,calendar(firstOpening)(1),'watch',false,mail)
  assert.deepEqual(check([permit,record]),{warning:true,used:true})
  for(const mail of [[permit],[record],[permit,record,record],[permit,{...record,hour:24}],
      [permit,{...record,permission:'old'}],[{...permit,item:'other'},record],
      [{...permit,until:24},record],[{...permit,hour:23},record],[permit,{...record,from:8,through:9}],
      [permit,record,{...envelope,hour:24,kind:'withdraw' as const}]]){
    assert.deepEqual(check(mail),{warning:false,used:false})
  }
})

test('当日の需要・実入荷、翌朝以後の予定変更と利用撤回は判断済みの朝に混ざらない',()=>{
  const original=february.find(s=>s.id==='c1')
  assert.ok(original?.inbound)
  const before=withNotices([original],inbox)
  const after=withNotices([{...original,requested:original.requested.map((n,i)=>i===0?n:1),
    inbound:{...original.inbound,knownEta:[4,4,6,6,6,6,6],received:6}}],
    [...inbox,{kind:'withdraw',item:original.id,permission:'permit-c1',hour:48}])
  assert.deepEqual(before.decisions.slice(0,2),after.decisions.slice(0,2))
  assert.deepEqual(before.decisions.slice(0,3).map(d=>d.used),[false,true,true])
  assert.equal(after.decisions[2].used,false)
  assert.notEqual(before.rows[1].actual,after.rows[1].actual)
})

test('事前申告の全112時点で未来の情報を入れ替えても当朝の判断は同じ',()=>{
  for(const episode of february){
    const base=withNotices([episode],inbox)
    for(const at of mornings){
      const {id,inbound}=episode
      const changed={...episode,requested:episode.requested.map((n,i)=>i<at?n:n+100),
        inbound:inbound&&{...inbound,received:11,knownEta:inbound.knownEta.map((day,i)=>i<=at?day:11)}}
      const prior=inbox.filter(m=>m.hour<24*at || (m.hour===24*at&&m.kind!=='plan'))
      const trial=withNotices([changed],[...prior,{item:id,hour:24*at+1,kind:'withdraw',permission:'permit-'+id}])
      assert.equal(trial.rows[at].action,base.rows[at].action)
      assert.deepEqual(trial.decisions[at],base.decisions[at])
    }
  }
})
