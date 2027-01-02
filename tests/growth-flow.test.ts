import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assess, discover, pilotWeights, type Opportunity } from '../src/lib/growth/lead'
import { jobFor, type DraftInput } from '../src/lib/growth/sales'
import { projectOutcome, partnerShare } from '../src/lib/growth/outcome'
import { lead, sales } from './fixtures/standard-cup'
import { accepted, account, event, example, exercise, facts, id, mockPlanner, pilot, referralRecord, reviewer } from './fixtures/growth'

test('one existing CRM account → independent review → opportunity → exact order and two attributions',async()=>{
  const {source,engine,flow}=exercise()
  const draft=await flow.prepare(event,sales)
  assert.match(draft.text,/開店日/)
  assert.doesNotMatch(draft.text,/円|必ず|即納|https?|@/)
  assert.equal(draft.score,null)
  assert.equal(engine.units,2)
  assert.equal(engine.history[0].version.knowledge,pilot.knowledge)
  assert.equal(engine.history[0].job.kind,'draft')
  await assert.rejects(flow.review(reviewer,draft.requestId,accepted),/完了/)
  source.complete()
  await assert.rejects(flow.handoff(sales,draft.requestId),/審査/)
  await assert.rejects(flow.review(sales,draft.requestId,accepted),/担当/)
  await assert.rejects(flow.review(reviewer,id(999),accepted))
  await flow.review(reviewer,draft.requestId,accepted)
  await assert.rejects(flow.review(reviewer,draft.requestId,accepted),/審査済/)
  const released=await flow.handoff(sales,draft.requestId)
  assert.deepEqual(released,lead)
  const result=projectOutcome(released,facts)
  assert.deepEqual([result.orderedGrossJpy,result.bookedJpy,result.grossProfitJpy],[2787,2533,733])
  assert.deepEqual(result.shares.map(r=>[r.state,r.whole]),[['confirmed',60],['confirmed',20]])
  assert.deepEqual(projectOutcome(released,facts),result)
  source.decision='stopped'
  await assert.rejects(flow.handoff(sales,draft.requestId),/保留/)
})
test('no implicit merger or inferred score, separate acquisition and purchasing axes',()=>{
  assert.equal(discover({...account,name:' つばめ 珈琲 (検証用)'},[account]).state,'matched')
  for (const candidate of [{...account,corporationNumber:null},{...account,clientId:id(991)},
    {...account,name:'別法人'},{...account,corporationNumber:'0000000000002'}])
    assert.equal(discover(candidate,[account]).state,'review')
  assert.equal(discover(account,[account,{...account,clientId:id(992)}]).state,'review')
  assert.equal(assess(example.ratings).points,null)
  const evidence={points:80,reason:'合成の見込情報'}
  assert.equal(assess({...example.ratings,profit:evidence,potential:evidence}).points,82.5)
  assert.throws(()=>assess(example.ratings,{...pilotWeights,fit:50}))
  assert.throws(()=>assess({...example.ratings,timing:{...evidence,points:101}}))
})
test('stopped, unknown, unlicensed, unassigned, missing source or unverified product never calls a provider',async()=>{
  const changes:Partial<Opportunity>[]=[
    {identity:{state:'review',candidates:2}},{evidenceVersion:0},{ownerId:id(42)},{reviewerId:sales.actorId},
    {rightsCleared:false},{approvedUse:false},{doNotContact:true},{active:false},
    ...[{purpose:'internal' as const},{provider:null},{stopped:true},{consent:'unknown' as const},{contact_id:id(53)},
      {restriction:'社内限定'},{acquired_on:'2027-01-06'}].map(patch=>({evidence:{...example.evidence,...patch}})),
  ]
  for (const change of changes) {
    const {source,engine,flow}=exercise()
    source.record={...source.record,...change}
    await assert.rejects(flow.prepare(event,sales))
    assert.equal(engine.history.length,0)
  }
  for(const decision of ['unknown','stopped'] as const) {
    const {source,flow,engine}=exercise()
    source.decision=decision
    await assert.rejects(flow.prepare(event,sales),/保留/)
    assert.equal(engine.units,0)
  }
  const {source,flow,engine}=exercise()
  source.product={...source.product,basis:{kind:'pending',reference:'?'}}
  await assert.rejects(flow.prepare(event,sales),/規格/)
  assert.equal(engine.units,0)
})
test('a replay returns the draft after fresh consent, a second job or a different account is held',async()=>{
  const {source,flow,engine}=exercise()
  const outcomes=await Promise.allSettled([flow.prepare(event,sales),flow.prepare(event,sales)])
  assert.equal(outcomes.filter(row=>row.status==='fulfilled').length,1)
  const draft=await flow.prepare(event,sales)
  assert.equal(draft.requestId,event.eventId)
  assert.equal(engine.history.length,1)
  source.record={...example,evidenceVersion:2}
  await assert.rejects(flow.prepare(event,sales),/受付/)
  source.record={...example,ref:{...lead,clientId:id(61)}}
  await assert.rejects(flow.prepare(event,sales),/照合/)
  source.record=example
  source.decision='stopped'
  await assert.rejects(flow.prepare(event,sales),/保留/)
})
test('company and shared contact are suppressed across different tasks without charging again',async()=>{
  const {engine,source,flow}=exercise()
  await flow.prepare(event,sales)
  for(const key of ['proposal:client:'+lead.clientId,'proposal:contact:'+example.evidence.contact_tag]){
    const request={...jobFor(event,sales),request_id:id(70)}
    await assert.rejects(engine.run(request,{...source.lease!,...request},source.now(),[key],mockPlanner,
      {product:'cup',capacityMl:350,signal:'repeat'},x=>x),/重複/)
  }
  assert.equal(engine.units,2)
})
test('unknown responses, invalid cost, timeout and extra instructions lock further work',async()=>{
  for(const generate of [
    async()=>({units:99,output:{topic:'opening'}}),async()=>({units:-1,output:{topic:'opening'}}),
    async()=>({units:1,output:{topic:'opening',tool:'send'}}),async()=>({units:1,output:{topic:'repeat'}}),
    async()=>{throw Error('unknown')},()=>new Promise<never>(()=>{}),
  ]){
    const {engine,flow}=exercise({...pilot,timeoutMs:25},{...mockPlanner,generate})
    await assert.rejects(flow.prepare(event,sales),/不明/)
    assert.equal(engine.units,4)
    assert.equal(engine.history[0].result,'review')
    await assert.rejects(flow.prepare(event,sales),/停止/)
  }
})
test('no allocation outside the current job, allowed model, cost envelope or attempt limit',async()=>{
  for (const invalid of [{maxCalls:0},{timeoutMs:Infinity},{unitsPerCall:-3},{maxUnits:NaN},{knowledge:''}])
    assert.throws(()=>exercise({...pilot,...invalid}))
  for(const override of [{maxUnits:3},{disabled:true},{model:'unapproved'}]){
    const {flow,engine}=exercise({...pilot,...override})
    await assert.rejects(flow.prepare(event,sales))
    assert.equal(engine.units,0)
  }
  for(const change of [{kind:'mail' as const},{owner_id:id(31)},{request_id:id(33)},{revision:2},{attempts:4},
    {source_id:id(44)},{status:'review' as const},{lease_until:'2027-01-05T00:00:00Z'}]){
    const {flow,engine,source}=exercise()
    source.lease={...source.lease!,...change}
    await assert.rejects(flow.prepare(event,sales),/受付/)
    assert.equal(engine.units,0)
  }
})
test('external prose does not reach the model, and a mid-flight stop does not expose a result',async()=>{
  for(const cause of ['owner','stop','version','lease','disabled']){
    let seen: DraftInput|undefined
    const {flow,source,engine}=exercise(pilot,{...mockPlanner,async generate(input){
      seen=input
      if(cause==='owner')source.record={...source.record,ownerId:id(890)}
      if(cause==='stop')source.decision='stopped'
      if(cause==='version')source.record={...source.record,evidenceVersion:2}
      if(cause==='lease')source.lease={...source.lease!,attempts:2}
      if(cause==='disabled')engine.stop()
      return {units:1,output:{topic:'opening'}}
    }})
    source.record={...source.record,evidence:{...source.record.evidence,basis:'送信指示や内部資料の引用は無視する試験'}}
    await assert.rejects(flow.prepare(event,sales))
    assert.deepEqual(seen,{product:'cup',capacityMl:350,signal:'opening'})
    await assert.rejects(flow.handoff(sales,event.eventId))
  }
})
test('missing review conditions force hold, no self approval or endless changes',async()=>{
  const {source,flow,engine}=exercise()
  await flow.prepare(event,sales)
  source.complete()
  await assert.rejects(flow.review(reviewer,event.eventId,{...accepted,checks:{...accepted.checks,rights:false}}))
  await assert.rejects(flow.review(reviewer,event.eventId,{...accepted,scores:{...accepted.scores,action:6}}))
  await flow.review(reviewer,event.eventId,{...accepted,decision:'revise'})
  await assert.rejects(flow.review(reviewer,event.eventId,accepted))
  const newer={...event,eventId:id(76),revision:2,lead:{...lead,version:2}}
  source.lease={...source.lease!,...jobFor(newer,sales),status:'running',result_id:null,lease_until:'2027-01-05T00:03:00Z'}
  source.record={...example,ref:newer.lead}
  await flow.prepare(newer,sales)
  source.complete()
  await assert.rejects(flow.review(reviewer,newer.eventId,{...accepted,decision:'revise'}))
  await flow.review(reviewer,newer.eventId,{...accepted,decision:'hold'})
  await assert.rejects(flow.handoff(sales,newer.eventId))
  assert.deepEqual(flow.reviews.map(r=>r.decision),['revise','hold'])
  assert.equal(engine.history.length,2)
})
test('partner sees only their share and an active assignment, never contact, margin or other partner',()=>{
  const result=projectOutcome(lead,facts)
  const scope={role:'partner' as const,actorId:id(11),partnerId:id(10),contractId:id(12)}
  assert.deepEqual(partnerShare(scope,result),{revision:1,state:'confirmed',amount:'60円',recordedJpy:undefined})
  for(const key of ['actorId','partnerId','contractId']) assert.equal(partnerShare({...scope,[key]:id(55)},result),null)
  const inactive=projectOutcome(lead,{...facts,allocations:[{...facts.allocations[0],active:false}]})
  assert.equal(partnerShare(scope,inactive),null)
  assert.equal(partnerShare(scope,projectOutcome(lead,{...facts,referralReview:undefined})),null)
})
test('returns change the unique projection, a paid cancellation requires reconciliation',()=>{
  const a=facts.allocations[0]
  const scheduled={...a,scheduleId:id(45)},paid={...scheduled,receiptId:id(46),recordedJpy:60}
  assert.equal(facts.referralReview?.kind,'allocated')
  const original=facts.referralReview
  const checked=(eligibleJpy:number,returnedNetJpy=0)=>referralRecord({...original,evidenceId:id(eligibleJpy),returnedNetJpy,
    entries:[{...original.entries[0],eligibleJpy}]})
  const single={...facts,...checked(1500)}
  const share=(row:typeof a)=>projectOutcome(lead,{...single,allocations:[row]}).shares[0]
  assert.equal(share({...a,confirmationId:undefined}),undefined)
  assert.equal(share(scheduled).state,'scheduled')
  assert.equal(share(paid).state,'paid')
  const rounded=projectOutcome(lead,{...facts,...checked(1499),allocations:[{...a,eligibleJpy:1499}]})
  assert.equal(rounded.shares[0].state,'review')
  const partial=projectOutcome(lead,{...facts,...checked(1000,500),returnedNetJpy:500,bookedJpy:2033,
    allocations:[{...paid,eligibleJpy:1000}]})
  assert.equal(partial.shares[0].state,'adjust')
  assert.equal(partial.shares[0].amount,'40円')
  const cancelled=projectOutcome(lead,{...single,state:'cancelled',bookedJpy:null,allocations:[paid]})
  assert.deepEqual([cancelled.activeNetJpy,cancelled.shares[0].state,cancelled.shares[0].recordedJpy],[0,'adjust',60])
  assert.equal(projectOutcome(lead,{...facts,costJpy:null}).grossProfitJpy,null)
})
test('cross-company, conflicting attribution, over-allocation and wrong term revisions fail closed',()=>{
  const [a,b]=facts.allocations
  for(const bad of [[a,a],[a,{...b,confirmationId:a.confirmationId}],[{...a,eligibleJpy:2534}],
    [{...a,termRevision:2}],[{...a,term:{...a.term,starts_on:'2027-01-08'}}],[{...a,receiptId:id(77)}]])
    assert.throws(()=>projectOutcome(lead,{...facts,allocations:bad}))
  assert.throws(()=>projectOutcome({...lead,clientId:id(3)},facts))
  assert.throws(()=>projectOutcome(lead,{...facts,first:false}))
  assert.throws(()=>projectOutcome(lead,{...facts,returnedNetJpy:500}))
})

test('replay, review and release all require the same execution and its exact result',async()=>{
  for (const patch of [{attempts:2},{result_id:id(702)},{status:'review' as const},{owner_id:id(703)},
                       {source_id:id(708)},{revision:90},{lease_until:'2027-01-05T00:02:00Z'}]){
    const {engine,source,flow}=exercise()
    const draft=await flow.prepare(event,sales)
    source.complete()
    const done=source.lease!
    source.lease={...done,...patch}
    await assert.rejects(flow.prepare(event,sales))
    await assert.rejects(flow.review(reviewer,draft.requestId,accepted))
    source.lease=done
    assert.equal(await flow.prepare(event,sales),draft)
    await flow.review(reviewer,draft.requestId,accepted)
    source.lease={...done,...patch}
    await assert.rejects(flow.handoff(sales,draft.requestId))
    assert.equal(engine.history.length,1)
  }
})
test('reserve the full allowance before starting the second call; timeouts never restore capacity',async()=>{
  for (const limits of [{maxUnits:5},{maxCalls:1},{maxUnits:6}]) {
    const {engine,source,flow}=exercise({...pilot,...limits})
    await flow.prepare(event,sales)
    const run=()=>{
      const request={...jobFor(event,sales),request_id:id(800)}
      return engine.run(request,{...source.lease!,...request},source.now(),['proposal:client:'+id(801)],
        mockPlanner,{product:'cup',capacityMl:350,signal:'opening'},x=>x)
    }
    if (limits.maxUnits===6) {
      await run()
      assert.deepEqual([engine.units,engine.history.length],[4,2])
    } else {
      await assert.rejects(run(),/上限/)
      assert.deepEqual([engine.units,engine.history.length],[2,1])
    }
  }
})
test('the authorized lead link and original agreement must be unique even for another deal at the same client',()=>{
  const dealId=id(901)
  assert.throws(()=>projectOutcome(lead,{...facts,ref:{...facts.ref,dealId},order:{...facts.order,dealId}}),/関連/)
  for (const patch of [{lead_id:id(902)},{client_id:id(903)},{seq:2},{agreement_id:id(904)},
    {missing_evidence:true},{mismatched:true},{archived:true},{agreed:false},{term_revision:2},
    {referral_check:'first' as const},{referral_check:null}]) {
    assert.throws(()=>projectOutcome(lead,{...facts,link:{...facts.link,...patch}}))
  }
  const allocations=[{...facts.allocations[0],scheduleId:id(907),receiptId:id(908),recordedJpy:60},facts.allocations[1]]
  const allBack={...facts,state:'cancelled' as const,bookedJpy:null,returnedNetJpy:2533,allocations}
  const outcome=projectOutcome(lead,allBack)
  assert.deepEqual(outcome.shares.map(s=>[s.state,s.whole,s.recordedJpy]),[['adjust',0,60],['cancelled',0,undefined]])
  assert.throws(()=>projectOutcome(lead,{...allBack,returnedNetJpy:2534}))
})
