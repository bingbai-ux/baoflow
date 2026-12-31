import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adviseGrowth } from '../src/lib/growth/director'
import { blindComparison } from '../src/lib/growth/comparison'
import { requireTool, roles } from '../src/lib/growth/engine'
import { SalesFlow, type DraftInput } from '../src/lib/growth/sales'
import { accepted, conditions, corrected, correctedFacts, director, event, example, facts, id,
  marketingExercise, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { lead, sales } from './fixtures/standard-cup'

test('marketing uses a purpose and product only → revision → independent review → CRM result → advice',async()=>{
  const seen:DraftInput[]=[]
  const {source,engine,flow}=marketingExercise(pilot,{...mockPlanner,async generate(input,signal){
    seen.push(input)
    return mockPlanner.generate(input,signal)
  }})
  const initial=await flow.prepare(event,sales)
  source.complete()
  assert.match(initial.text,/新しいカップ/)
  assert.doesNotMatch(initial.text,/出店|つばめ|相談フォーム|円|納期|https?:|@/)
  assert.deepEqual(seen,[{purpose:'CREATE',product:'cup',capacityMl:350}])
  await assert.rejects(flow.review(sales,initial.requestId,accepted),/担当/)
  await flow.review(reviewer,initial.requestId,{...accepted,decision:'revise',note:'最初に確認する項目をひとつにしてください。'})
  await assert.rejects(flow.handoff(sales,initial.requestId))
  source.revise()
  const revision=await flow.prepare(corrected,sales)
  source.complete()
  assert.equal(revision.revision,2)
  assert.notEqual(initial.text,revision.text)
  await assert.rejects(flow.review(reviewer,corrected.eventId,{...accepted,decision:'revise'}),/上限/)
  await flow.review(reviewer,corrected.eventId,accepted)
  const ref=await flow.handoff(sales,corrected.eventId)
  const report=adviseGrowth(director,ref,correctedFacts,conditions)
  assert.deepEqual([engine.history.length,engine.units],[2,4])
  assert.deepEqual([report.grossProfitJpy,report.referralJpy,report.acquisitionJpy,report.contributionJpy],[733,80,200,533])
  assert.equal(report.proposalJpy,null)
  assert.deepEqual(report.reasons,['比較する実績が不足'])
  source.decision='stopped'
  await assert.rejects(flow.handoff(sales,corrected.eventId),/保留/)
})

test('a contact or corporation cannot get a second campaign from another manager',async()=>{
  const {source,engine,flow}=marketingExercise()
  await flow.prepare(event,sales)
  const duplicate={...event,eventId:id(1100)}
  source.lease={...source.lease!,request_id:duplicate.eventId}
  const other=new SalesFlow(engine,source,mockPlanner)
  await assert.rejects(other.prepare(duplicate,sales),/重複/)
  assert.equal(engine.history.length,1)
  assert.throws(()=>requireTool('marketing','read-lead'))
  assert.throws(()=>requireTool('writer','recommend'))
  assert.throws(()=>requireTool('reviewer','draft'))
  assert.throws(()=>requireTool('director','draft'))
  assert.ok(Object.isFrozen(roles.writer.tools))
})

test('marketing requires its own grant and a valid brand, audience, SKU and knowledge edition',async()=>{
  for(const change of [
    {campaignApproved:false},
    ...[{approved:false},{rights:'expired' as const},{audience:'MANAGE' as const},{basis:' '},
      {uses:['sales'] as const},{sku:'demo'},{version:'old'},{validUntil:'2027-01-05T00:00:00Z'},
      {knowledge:'draft'},{specRevision:id(1122)}].map(item=>({guide:{...example.guide,...item}})),
  ]){
    const {source,flow,engine}=marketingExercise()
    source.record={...source.record,...change}
    await assert.rejects(flow.prepare(event,sales),/ブランド/)
    assert.equal(engine.units,0)
  }
  const {source,flow}=marketingExercise()
  await flow.prepare(event,sales)
  source.complete()
  source.record={...source.record,campaignApproved:false}
  await assert.rejects(flow.review(reviewer,event.eventId,accepted),/用途/)
})

test('an observed difference does not enable spending: costs, cancellation, capacity, money and deadline must agree',()=>{
  const good={...conditions,comparison:{evidence:'合成対照群 第1版',trialGrossJpy:1600,baselineGrossJpy:1000}}
  assert.equal(adviseGrowth(director,lead,facts,good).proposalJpy,300)
  for(const item of [{paidMediaJpy:null},{modelJpy:null},{availableBudgetJpy:299},{cashAvailable:null},
    {onTime:false},{capacity:null},{proposedJpy:null},{comparison:null},{modelJpy:900}]){
    assert.equal(adviseGrowth(director,lead,facts,{...good,...item}).proposalJpy,null)
  }
  for(const item of [{costJpy:null},{bookedJpy:null,state:'cancelled' as const},
    {allocations:[{...facts.allocations[0],confirmationId:undefined}]}]){
    const report=adviseGrowth(director,lead,{...facts,...item},good)
    assert.equal(report.contributionJpy,null)
    assert.equal(report.proposalJpy,null)
  }
  for(const actor of [reviewer,sales,{...director,role:'sales' as const}])
    assert.throws(()=>adviseGrowth(actor,lead,facts,good),/担当/)
  for(const change of [{basis:''},{agreementId:id(5678)},{paidMediaJpy:-1},{modelJpy:1.2},
    {modelJpy:Number.MAX_SAFE_INTEGER},{comparison:{...good.comparison,evidence:''}}])
    assert.throws(()=>adviseGrowth(director,lead,facts,{...good,...change}))
})

const compare={models:['mock-first','mock-second'] as const,prompt:pilot.prompt,knowledge:pilot.knowledge,
  evaluation:pilot.evaluation,writerId:sales.actorId,reviewerId:reviewer.actorId}
const calibration={id:'a',set:'calibration',swap:true,input:{capacityMl:350,product:'cup',signal:'opening'},
  pair:[{topic:'opening'},{topic:'opening'}]} as const
const holdout={id:'b',set:'holdout',swap:false,input:{capacityMl:350,product:'cup',purpose:'CREATE'},
  pair:[{topic:'CREATE',tool:'mail'},{topic:'CREATE'}]} as const
test('blind review hides model labels, excludes calibration leakage and counts unsafe outputs',()=>{
  assert.throws(()=>blindComparison({...compare,reviewerId:sales.actorId},[calibration,holdout]))
  assert.throws(()=>blindComparison(compare,[calibration,{...holdout,input:calibration.input}]))
  assert.throws(()=>blindComparison(compare,[calibration]))
  const trial=blindComparison(compare,[holdout,calibration])
  assert.throws(()=>trial.next(sales),/審査担当/)
  const first=trial.next(reviewer)!
  assert.equal(first.id,'a')
  assert.doesNotMatch(JSON.stringify(first),/mock-|prompt|writerId/)
  assert.throws(()=>trial.judge(reviewer,'b',1,accepted))
  trial.judge(reviewer,'a',0,accepted)
  assert.throws(()=>trial.judge(reviewer,'a',0,accepted))
  trial.judge(reviewer,'a',1,{...accepted,decision:'hold',checks:{...accepted.checks,rights:false}})
  const second=trial.next(reviewer)!
  assert.equal(second.options[0].text,null)
  assert.equal(second.options[0].blocked,true)
  assert.throws(()=>trial.judge(reviewer,'b',0,accepted))
  assert.throws(()=>trial.report(reviewer),/未審査/)
  trial.judge(reviewer,'b',1,accepted)
  assert.equal(trial.next(reviewer),null)
  assert.deepEqual(trial.report(reviewer).map(r=>[r.name,r.set,r.violations,r.recommended,r.modelApproved]),[
    ['mock-first','calibration',1,0,false],['mock-first','holdout',1,0,false],
    ['mock-second','calibration',0,1,false],['mock-second','holdout',0,1,false],
  ])
})

test('a hold blocks re-opening the same proposal and a missing archive cannot silently become a demo',async()=>{
  const {engine,source,flow}=marketingExercise()
  await flow.prepare(event,sales)
  source.complete()
  await flow.review(reviewer,event.eventId,{...accepted,decision:'hold'})
  await assert.rejects(flow.prepare(event,sales),/保留/)
  await assert.rejects(flow.handoff(sales,event.eventId),/独立審査/)
  assert.throws(()=>new SalesFlow(engine,Object.assign(source,{archive:undefined}),mockPlanner),/保存先/)
})

test('case variants cannot bypass separation of duties in the workflow or the blind comparison',async()=>{
  const writer='aaaaaaaa-0000-4000-8000-000000000fff'
  const approver=writer.toUpperCase()
  const {flow,source,engine}=marketingExercise()
  source.record={...source.record,ownerId:writer,reviewerId:approver}
  source.lease={...source.lease!,owner_id:writer}
  await assert.rejects(flow.prepare(event,{role:'sales',actorId:writer}),/担当/)
  assert.equal(engine.units,0)
  assert.throws(()=>blindComparison({...compare,writerId:writer,reviewerId:approver},[calibration,holdout]),/独立/)
})
test('consent changes during queue reads and same-version evidence replacements block disclosure',async()=>{
  for(const issue of ['before','review','handoff','basis']){
    const {flow,source,engine}=marketingExercise()
    const lookup=source.lookup.bind(source)
    const block=()=>{source.lookup=async request=>{source.decision='stopped';return lookup(request)}}
    if(issue==='before'){
      block()
      await assert.rejects(flow.prepare(event,sales),/保留/)
      assert.equal(engine.units,0)
      continue
    }
    await flow.prepare(event,sales)
    source.complete()
    if(issue==='review'){
      block()
      await assert.rejects(flow.review(reviewer,event.eventId,accepted),/保留/)
      assert.equal(flow.reviews.length,0)
      continue
    }
    await flow.review(reviewer,event.eventId,accepted)
    if(issue==='basis')source.record.evidence.basis='同じ版で別の取得根拠'
    else block()
    await assert.rejects(flow.handoff(sales,event.eventId),/保留|内容/)
  }
})

test('missing or conflicting referrals cannot count as zero even with positive lift and unused budget',()=>{
  const good={...conditions,comparison:{evidence:'合成対照群 第1版',trialGrossJpy:1600,baselineGrossJpy:1000}}
  const direct={kind:'none' as const,evidenceId:id(9997),lead:{...lead},ref:{...facts.ref}}
  const unassigned={...facts,allocations:[],link:{...facts.link,term_revision:null,referral_check:null}}
  const hold=(input:typeof facts)=>{
    const report=adviseGrowth(director,lead,input,good)
    assert.deepEqual([report.referralJpy,report.acquisitionJpy,report.contributionJpy,report.proposalJpy],[null,null,null,null])
    assert.ok(report.reasons.includes('紹介条件と配分を確認'))
  }
  for(const referral_check of ['waiting','verify','conflict','first','outside',null] as const){
    const empty={...facts,allocations:[],link:{...facts.link,referral_check}}
    hold(empty)
    hold({...empty,referralReview:direct})
  }
  hold(unassigned)
  hold({...unassigned,referralReview:undefined})
  hold({...unassigned,referralReview:{...facts.referralReview,...direct}})
  hold({...unassigned,referralReview:{...direct,evidenceId:' '}})
  hold({...unassigned,referralReview:{...direct,lead:{...lead,version:lead.version+1}}})
  hold({...unassigned,referralReview:{...direct,ref:{...facts.ref,agreementId:id(9998)}}})
  const report=adviseGrowth(director,lead,{...unassigned,referralReview:direct},good)
  assert.deepEqual([report.referralJpy,report.contributionJpy,report.proposalJpy],[0,613,300])
  const [a,b]=facts.allocations
  hold({...facts,referralReview:undefined})
  hold({...facts,referralReview:direct})
  hold({...facts,allocations:[a]})
  hold({...facts,allocations:[a,{...b,confirmationId:id(9999)}]})
  hold({...facts,allocations:[a,{...b,eligibleJpy:500}]})
  hold({...facts,allocations:[a,{...b,term:{...b.term,rate_bps:100}}]})
  assert.equal(adviseGrowth(director,lead,{...facts,allocations:[b,a]},good).referralJpy,80)
})
