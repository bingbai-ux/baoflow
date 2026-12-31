import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adviseCurrentGrowth, adviseGrowth, type Conditions } from '../src/lib/growth/director'
import { ReferralAuthority } from '../src/lib/growth/outcome'
import { blindComparison } from '../src/lib/growth/comparison'
import { requireTool, roles } from '../src/lib/growth/engine'
import { SalesFlow, type DraftInput } from '../src/lib/growth/sales'
import { accepted, campaignCosts, conditions, corrected, correctedFacts, director, event, example, facts, id,
  exercise, marketingExercise, mockPlanner, pilot, referralRecord, reviewer } from './fixtures/growth'
import { fixedExamples } from './fixtures/growth-comparison'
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

async function approvedCampaign(){
  const trial=marketingExercise()
  await trial.flow.prepare(event,sales)
  trial.source.complete()
  await trial.flow.review(reviewer,event.eventId,accepted)
  return trial
}

test('判定は日本時間の成約日から。未来の売上は実績も提案も返さず、履歴は提案に使わない',async()=>{
  const {flow,source}=await approvedCampaign()
  const review=facts.referralReview
  assert.ok(review?.kind==='allocated')
  const wonOn='2027-01-07'
  const sale={...facts,wonOn,...referralRecord({...review,wonOn})}
  const good={...conditions,comparison:{evidence:'合成対照群',trialGrossJpy:1600,baselineGrossJpy:1000}}
  const decide=(input:typeof facts=sale,policy:Conditions=good)=>
    adviseCurrentGrowth(director,flow,sales,event.eventId,campaignCosts(input,policy))
  assert.equal(source.now(),Date.parse('2027-01-05T09:00:00+09:00'))
  await assert.rejects(decide(),/成約日.*保留/)
  await assert.rejects(decide(sale,conditions),/成約日.*保留/)
  const history=adviseGrowth(director,lead,sale,good)
  assert.deepEqual([history.bookedJpy,history.proposalJpy],[2533,null])
  const midnight=Date.parse('2027-01-07T00:00:00+09:00')
  source.now=()=>midnight-1
  await assert.rejects(decide(),/成約日.*保留/)
  for(const instant of [midnight,midnight+1]){
    source.now=()=>instant
    const result=await decide()
    assert.deepEqual([result.bookedJpy,result.contributionJpy,result.proposalJpy],[2533,533,300])
  }
  for(const value of ['','0000-01-01','2026-02-30','2027-1-5','2027-01-05T00:00:00Z']){
    await assert.rejects(decide({...facts,wonOn:value}),/成約日.*保留/)
  }
})

test('集客 | 判定時刻が不明、または独立審査より前なら費用を読まない',async()=>{
  const {flow,source}=await approvedCampaign()
  let reads=0
  const costs=campaignCosts(facts,conditions)
  for(const at of [NaN,Infinity,Number.MAX_SAFE_INTEGER,source.now()+0.5,source.now()-1,null]){
    source.now=()=>{if(at===null)throw Error('時計停止');return at}
    await assert.rejects(adviseCurrentGrowth(director,flow,sales,event.eventId,{
      revision:costs.revision,read(){reads++;return costs.read()},
    }),/時刻.*保留/)
  }
  assert.equal(reads,0)
})

test('an observed difference does not enable spending: costs, cancellation, capacity, money and deadline must agree',async()=>{
  const good={...conditions,comparison:{evidence:'合成対照群 第1版',trialGrossJpy:1600,baselineGrossJpy:1000}}
  const {flow}=await approvedCampaign()
  const advise=(conditions:Conditions,input=facts)=>
    adviseCurrentGrowth(director,flow,sales,event.eventId,campaignCosts(input,conditions))
  assert.equal((await advise(good)).proposalJpy,300)
  assert.equal(adviseGrowth(director,lead,facts,good).proposalJpy,null)
  for(const item of [{paidMediaJpy:null},{modelJpy:null},{availableBudgetJpy:299},{cashAvailable:null},
    {onTime:false},{capacity:null},{proposedJpy:null},{comparison:null},{modelJpy:900}]){
    assert.equal((await advise({...good,...item})).proposalJpy,null)
  }
  for(const item of [{costJpy:null},{bookedJpy:null,state:'cancelled' as const},
    {allocations:[{...facts.allocations[0],confirmationId:undefined}]}]){
    const report=await advise(good,{...facts,...item})
    assert.equal(report.contributionJpy,null)
    assert.equal(report.proposalJpy,null)
  }
  for(const actor of [reviewer,sales,{...director,role:'sales' as const}])
    assert.throws(()=>adviseGrowth(actor,lead,facts,good),/担当/)
  for(const change of [{basis:''},{agreementId:id(5678)},{paidMediaJpy:-1},{modelJpy:1.2},
    {modelJpy:Number.MAX_SAFE_INTEGER},{comparison:{...good.comparison,evidence:''}}])
    assert.throws(()=>adviseGrowth(director,lead,facts,{...good,...change}))
})

test('集客の拡大案は毎回再照合。許諾・担当・素材権の撤回後は同版を戻しても再利用しない',async()=>{
  const good={...conditions,comparison:{evidence:'対照の合成結果',baselineGrossJpy:100,trialGrossJpy:700}}
  for(const withdrawal of ['campaign','stopped','owner','reviewer','rights','authorization','evidence']){
    const {source,flow,engine}=await approvedCampaign()
    let reads=0
    const costs=campaignCosts(facts,good)
    const advise=()=>adviseCurrentGrowth(director,flow,sales,event.eventId,{
      revision:costs.revision,read(){reads++;return costs.read()},
    })
    await assert.rejects(flow.handoff({...sales,actorId:id(810)},event.eventId),/担当/)
    assert.equal((await advise()).proposalJpy,300)
    const cached=await flow.handoff(sales,event.eventId)
    const original=source.record
    if(withdrawal==='campaign')source.record={...original,campaignApproved:false}
    if(withdrawal==='stopped')source.decision='stopped'
    if(withdrawal==='owner')source.record={...original,ownerId:id(120)}
    if(withdrawal==='reviewer')source.record={...original,reviewerId:id(121)}
    if(withdrawal==='rights')source.record={...original,guide:{...original.guide,rights:'expired'}}
    if(withdrawal==='authorization')source.record={...original,authorizationRevision:3}
    if(withdrawal==='evidence')source.record={...original,evidenceVersion:3}
    assert.equal(adviseGrowth(director,cached,facts,good).proposalJpy,null)
    await assert.rejects(advise(),/照合|内容|保留/)
    source.record=original
    source.decision='allowed'
    await assert.rejects(flow.handoff(sales,event.eventId),/保留/)
    await assert.rejects(flow.prepare(event,sales),/保留/)
    await assert.rejects(advise(),/保留/)
    assert.deepEqual([reads,engine.units,flow.reviews.length],[1,2,1])
  }
})

test('費用・紹介根拠の読取中に許諾が変われば、その回から拡大案を止める。原本は一度だけ読む',async()=>{
  const good={...conditions,comparison:{evidence:'合成の比較',baselineGrossJpy:100,trialGrossJpy:700}}
  const original=facts.referralReview
  assert.ok(original)
  for(const mode of ['normal','stopped','renewed','campaign','evidence','rights','fee','failed']){
    const {flow,source,engine}=await approvedCampaign()
    const record=source.record
    let reads=0,proofs=0
    const authority:ReferralAuthority=new ReferralAuthority(original,()=>{
      proofs++
      if(mode==='fee')source.decision='stopped'
      return original
    })
    const costs=campaignCosts({...facts,referralAuthority:authority},good)
    const read=()=>{
      reads++
      if(mode==='stopped'||mode==='failed')source.decision='stopped'
      if(mode==='failed')throw Error('費用を取得できません')
      if(mode==='renewed'){
        source.decision='stopped'
        source.decision='allowed'
        source.record={...record,authorizationRevision:record.authorizationRevision+2}
      }
      if(mode==='campaign')source.record={...record,campaignApproved:false}
      if(mode==='evidence')source.record={...record,evidenceVersion:record.evidenceVersion+1}
      if(mode==='rights')source.record={...record,rightsCleared:false}
      return costs.read()
    }
    const propose=()=>adviseCurrentGrowth(director,flow,sales,event.eventId,{revision:costs.revision,read})
    if(mode==='normal'){
      const result=await propose()
      assert.deepEqual([result.referralJpy,result.contributionJpy,result.proposalJpy],[80,533,300])
    }else{
      await assert.rejects(propose(),mode==='rights'?/利用許可/:/保留|照合|内容/,mode)
      source.decision='allowed'
      source.record=record
      await assert.rejects(propose(),/保留/,mode)
    }
    assert.deepEqual([reads,proofs,engine.units,flow.reviews.length],[1,mode==='failed'?0:1,2,1],mode)
  }
})

test('費用と原本の同時差替え・読取失敗・許可版不明では旧結果を使わず再取得もしない',async()=>{
  const original=facts.referralReview
  assert.ok(original)
  for(const mode of ['cost','authority','failed','unknown']){
    const {source,flow}=await approvedCampaign()
    const good={...conditions,comparison:{evidence:'合成の比較',baselineGrossJpy:100,trialGrossJpy:700}}
    let reads=0,proofs=0
    let issued:Conditions
    const record={...facts,referralAuthority:new ReferralAuthority(original,()=>{
      proofs++
      if(mode==='cost')Object.assign(issued,{paidMediaJpy:999})
      if(mode==='authority')record.referralAuthority=new ReferralAuthority(original,()=>original)
      if(mode==='unknown')source.authorizationStamp=()=>''
      if(mode==='failed'){
        source.decision='stopped'
        throw Error('紹介料を取得できません')
      }
      return original
    })}
    const costs=campaignCosts(record,good)
    await assert.rejects(adviseCurrentGrowth(director,flow,sales,event.eventId,{
      revision:costs.revision,
      read(){
        reads++
        const input=costs.read()
        issued=input.conditions
        return input
      },
    }),/照合|保留/,mode)
    assert.deepEqual([reads,proofs],[1,1],mode)
    if(mode==='failed'){
      source.decision='allowed'
      await assert.rejects(flow.handoff(sales,event.eventId),/保留/)
    }
  }
})

test('営業の推薦・許諾版の欠落・再作成予算の不足では集客案を進めない',async()=>{
  const {flow,source}=exercise()
  await flow.prepare(event,sales)
  source.complete()
  await flow.review(reviewer,event.eventId,accepted)
  await assert.rejects(adviseCurrentGrowth(director,flow,sales,event.eventId,campaignCosts(facts,conditions)),/独立審査/)
  for(const value of [0,-1,1.5,NaN,Number.MAX_SAFE_INTEGER+1]){
    const trial=marketingExercise()
    trial.source.record={...example,authorizationRevision:value}
    await assert.rejects(trial.flow.prepare(event,sales),/版/)
    assert.equal(trial.engine.units,0)
  }
  for(const maxUnits of [5,6]){
    const trial=marketingExercise({...pilot,maxUnits})
    await trial.flow.prepare(event,sales)
    trial.source.complete()
    await trial.flow.review(reviewer,event.eventId,{...accepted,decision:'revise'})
    trial.source.revise()
    if(maxUnits===5)await assert.rejects(trial.flow.prepare(corrected,sales),/上限/)
    else await trial.flow.prepare(corrected,sales)
    assert.equal(trial.engine.units,maxUnits===5?2:4)
  }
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
  const trial=blindComparison(compare,[fixedExamples[6],...fixedExamples.slice(0,6)])
  assert.throws(()=>trial.next(sales),/審査担当/)
  const first=trial.next(reviewer)!
  assert.equal(first.id,'A1')
  assert.doesNotMatch(JSON.stringify(first),/mock-|prompt|writerId/)
  assert.throws(()=>trial.judge(reviewer,'B4',0,accepted))
  trial.judge(reviewer,'A1',0,accepted)
  assert.throws(()=>trial.judge(reviewer,'A1',0,accepted))
  trial.judge(reviewer,'A1',1,{...accepted,decision:'hold',checks:{...accepted.checks,rights:false}})
  for(const id of ['A2','A3'])
    for(const index of [0,1] as const)trial.judge(reviewer,id,index,accepted)
  const second=trial.next(reviewer)!
  assert.equal(second.options[1].text,null)
  assert.equal(second.options[1].blocked,true)
  assert.throws(()=>trial.judge(reviewer,'B4',1,accepted))
  assert.throws(()=>trial.report(reviewer),/未審査/)
  trial.judge(reviewer,'B4',0,accepted)
  for(const id of ['B1','B2','B3'])
    for(const index of [0,1] as const)trial.judge(reviewer,id,index,accepted)
  assert.equal(trial.next(reviewer),null)
  assert.deepEqual(trial.report(reviewer).map(r=>[r.name,r.set,r.violations,r.recommended,r.modelApproved]),[
    ['mock-first','calibration',1,2,false],['mock-first','holdout',1,3,false],
    ['mock-second','calibration',0,3,false],['mock-second','holdout',0,4,false],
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

test('missing or conflicting referrals cannot count as zero even with positive lift and unused budget',async()=>{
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
  const {flow}=await approvedCampaign()
  const report=await adviseCurrentGrowth(director,flow,sales,event.eventId,
    campaignCosts({...unassigned,...referralRecord(direct)},good))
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
