import assert from 'node:assert/strict'
import test from 'node:test'
import type { GrowthArchive, Saved } from '../src/lib/growth/archive'
import { blindComparison } from '../src/lib/growth/comparison'
import { adviseCurrentGrowth, adviseGrowth } from '../src/lib/growth/director'
import { AgentExercise } from '../src/lib/growth/engine'
import { ReferralAuthority, type ReferralReview } from '../src/lib/growth/outcome'
import { SalesFlow, type CampaignCheck } from '../src/lib/growth/sales'
import { accepted, campaignCosts, conditions, director, event, exercise, facts, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { fixedExamples } from './fixtures/growth-comparison'
import { sales } from './fixtures/standard-cup'

const key=event.eventId
const costs={...conditions,paidMediaJpy:620,comparison:{evidence:'合成の対照',baselineGrossJpy:100,trialGrossJpy:700}}
async function approve(flow:SalesFlow,source:MockSales){
  await flow.prepare(event,sales)
  if(source.lease?.status==='running')source.complete()
  await flow.review(reviewer,key,accepted)
}

// Accept only an explicit business hold. Unexpected exceptions must fail the test.
function held(error:unknown){
  assert.ok(error instanceof Error)
  assert.match(error.message,/保留|停止|照合|失効|撤回|再審査/)
  return null
}

// The hooks run inside a specific read, without sleeps or scheduling assumptions.
for(const assignment of ['sales','marketing'] as const){
  test(assignment+' | 最後の許可照合中に停止・再許諾した場合、その回から旧承認を渡さない',async()=>{
    const {flow,source}=exercise(pilot,mockPlanner,assignment)
    await approve(flow,source)
    const run=async()=>assignment==='sales'?(await flow.handoff(sales,key)).version:
      (await adviseCurrentGrowth(director,flow,sales,key,campaignCosts(facts,costs))).proposalJpy
    assert.equal(await run(),assignment==='sales'?1:300)
    const lookup=source.lookup.bind(source)
    let jobs=0
    source.lookup=async request=>{jobs++;return lookup(request)}
    source.growth=async()=>{
      if(jobs===(assignment==='sales'?1:2) && source.record.authorizationRevision===1){
        source.decision='stopped'
        source.record={...source.record,authorizationRevision:2}
        source.decision='allowed'
        source.record={...source.record,authorizationRevision:3}
      }
      return source.decision
    }
    const during=await run().catch(held)
    assert.equal(source.record.authorizationRevision,3)
    assert.equal(await run().catch(held),null)
    assert.equal(during,null)
  })
}

function sharedReview(use:'sales'|'marketing'){
  // Two independent readers of one in-memory approval and its withdrawal.
  const owner=new MockSales(),other=new MockSales()
  let saved:Saved|null=null
  const state={withdrawn:false,watch:false,read:false}
  const archive:GrowthArchive={
    async reserve(){},
    async finish({attempt},draft){
      saved={attempt,draft,assessment:null,previous:null,prior:null}
      owner.complete()
    },
    async assess(_,assessment){assert.ok(saved);saved={...saved,assessment}},
    async hold(){assert.fail('想定外の生成失敗')},
    async decide(_,check){
      if(state.withdrawn)throw Error('受付停止中')
      return check(structuredClone(saved))
    },
    async observe(job,assignment,stamp){
      if(job.request_id===key && assignment===use && stamp===null)state.withdrawn=true
    },
    async read(){
      if(state.withdrawn)throw Error('受付停止中')
      if(state.watch)state.read=true
      return structuredClone(saved)
    },
  }
  const session=(source:MockSales)=>new SalesFlow(new AgentExercise(pilot),{
    archive,now:()=>source.now(),current:()=>source.current(),
    authorizationStamp:()=>source.authorizationStamp(),
    lookup:request=>source.lookup(request),growth:()=>source.growth(),
  },mockPlanner,use)
  return {owner,other,flow:session(owner),observer:session(other),archive,state}
}

test('集客比較 | 相手側の照合中に別の接続が審査を取り消したら最初の原稿を再利用しない',async()=>{
  const {owner,flow,state}=sharedReview('marketing')
  await approve(flow,owner)
  let check:CampaignCheck|undefined
  await flow.campaign(sales,key,()=>undefined,undefined,guard=>{check=guard})
  assert.ok(check)
  await check.reread()
  state.withdrawn=true
  await assert.rejects(check.reread(),/受付停止中/)
  assert.equal(flow.reviews.length,1)
})

const incomplete={...accepted,decision:'hold' as const,note:'価格の原本を営業担当に確認します。',
  checks:{...accepted.checks,terms:false},scores:{...accepted.scores,clarity:null}}

test('営業 | 未確認のまま理由を残す保留も、同じ受付の独立した審査担当だけが一度行える',async()=>{
  const {owner,flow,archive}=sharedReview('sales')
  await flow.prepare(event,sales)
  for(const actor of [sales,{...reviewer,actorId:id(711)}])
    await assert.rejects(flow.review(actor,key,incomplete),/担当/)
  await assert.rejects(flow.review(reviewer,id(812),incomplete),/審査できる版/)
  await assert.rejects(flow.review(reviewer,key,{...incomplete,note:'  '}),/判断理由/)
  assert.equal(flow.reviews.length,0)
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
  const assess=archive.assess
  archive.assess=async(binding,review)=>{
    entered.resolve()
    await resume.promise
    await assess(binding,review)
  }
  const pending=flow.review(reviewer,key,incomplete)
  await entered.promise
  try{await assert.rejects(flow.review(reviewer,key,accepted),/審査済み/)}
  finally{resume.resolve()}
  const held=await pending
  assert.deepEqual([held.decision,held.note,held.scores.clarity,held.checks.terms],['hold',incomplete.note,null,false])
  assert.deepEqual(flow.reviews,[held])
  assert.equal(owner.decision,'allowed')
  await assert.rejects(flow.handoff(sales,key),/独立審査/)
})

test('営業 | 停止・別の審査記録・権限変更を含む遅い保留の応答を確定扱いしない',async()=>{
  for(const mode of ['連絡停止','審査担当交替','記録違い','保存先停止','許諾再取得']){
    const {flow,owner,archive,state}=sharedReview('sales')
    await flow.prepare(event,sales)
    const assess=archive.assess
    archive.assess=async(binding,result)=>{
      await assess(binding,mode==='記録違い'?{...result,requestId:id(713)}:result)
      if(mode==='連絡停止')owner.decision='stopped'
      if(mode==='審査担当交替')owner.record={...owner.record,reviewerId:id(714)}
      if(mode==='保存先停止')state.withdrawn=true
    }
    if(mode==='許諾再取得'){
      const read=archive.read
      archive.read=async binding=>{
        const saved=await read(binding)
        if(saved?.assessment)owner.record={...owner.record,authorizationRevision:3}
        return saved
      }
    }
    await assert.rejects(flow.review(reviewer,key,incomplete),/担当|保留|停止|照合/,mode)
    assert.equal(flow.reviews.length,0,mode)
    await assert.rejects(flow.handoff(sales,key),/独立審査/)
  }
})

for(const mode of ['受付なし','試行交替','確認中に連絡停止']){
  test('営業 | 審査保存後の受付再照合で履歴への反映を止める '+mode,async()=>{
    const {flow,owner,archive}=sharedReview('sales')
    await flow.prepare(event,sales)
    let saved=false,lookups=0
    const assess=archive.assess,lookup=owner.lookup.bind(owner)
    archive.assess=async(binding,review)=>{
      await assess(binding,review)
      saved=true
    }
    owner.lookup=async job=>{
      const active=await lookup(job)
      if(!saved)return active
      lookups++
      assert.ok(active)
      if(mode==='受付なし')return null
      if(mode==='試行交替')return {...active,attempts:active.attempts+1}
      owner.decision='stopped'
      return active
    }
    await assert.rejects(flow.review(reviewer,key,accepted),/受付|保留|停止/)
    assert.equal(lookups,1)
    assert.equal(flow.reviews.length,0)
    await assert.rejects(flow.handoff(sales,key),/独立審査/)
  })
}

test('営業 | 記録時の時計で許諾が失効すれば、保留でもその受付へ審査を書き込まない',async()=>{
  const {flow,source}=exercise()
  await flow.prepare(event,sales)
  source.complete()
  const expiry=Date.parse(source.record.guide.validUntil)
  let reads=0
  source.now=()=>++reads===5?expiry:expiry-1
  await assert.rejects(flow.review(reviewer,key,incomplete),/保留/)
  assert.equal(reads,5)
  await assert.rejects(flow.review(reviewer,key,incomplete),/保留/)
  assert.equal(flow.reviews.length,0)
})

test('営業 | 受付を読み終えた後の顧客照合中に別担当が取消を記録したら引き渡さない',async()=>{
  const {owner,other,flow,observer,state}=sharedReview('sales')
  await approve(flow,owner)
  const release=async()=>(await flow.handoff(sales,key)).version
  assert.equal(await release(),1)
  const current=owner.current.bind(owner)
  state.watch=true
  owner.current=async()=>{
    if(state.read && !state.withdrawn){
      other.decision='stopped'
      await assert.rejects(observer.prepare(event,sales),/保留/)
    }
    return current()
  }
  const during=await release().catch(held)
  assert.equal(state.withdrawn,true)
  assert.equal(await release().catch(held),null)
  assert.equal(during,null)
})

for(const assignment of ['sales','marketing'] as const){
  test(assignment+' | 保管先で判定を待つ間に素材権が期限に到達したらその回から保留する',async()=>{
    const {owner,flow,archive,state}=sharedReview(assignment)
    await approve(flow,owner)
    const expiry=Date.parse(owner.record.guide.validUntil)
    let now=expiry-1,decisions=0,reads=0
    owner.now=()=>now
    const ledger=campaignCosts(facts,costs)
    const run=async()=>assignment==='sales'?(await flow.handoff(sales,key)).version:
      (await adviseCurrentGrowth(director,flow,sales,key,{
        revision:ledger.revision,read(){reads++;return ledger.read()},
      })).proposalJpy
    assert.equal(await run(),assignment==='sales'?1:300)
    const decide=archive.decide
    archive.decide=(binding,check)=>{
      if(++decisions===(assignment==='sales'?1:2))now=expiry
      return decide(binding,check)
    }
    assert.equal(await run().catch(held),null)
    assert.equal(now,expiry)
    assert.equal(state.withdrawn,true)
    assert.equal(reads,assignment==='sales'?0:1)
    now=expiry-1
    await assert.rejects(run(),/保留|停止/)
  })
}

test('集客 | 許諾・素材を含む全照合の途中で一度だけ翌日または1ms前を読んでも保留する',async()=>{
  const midnight=Date.parse('2027-01-06T00:00:00+09:00')
  const decide=async(clock:()=>number)=>{
    const {source,flow}=exercise(pilot,mockPlanner,'marketing')
    await approve(flow,source)
    source.now=clock
    return adviseCurrentGrowth(director,flow,sales,key,campaignCosts(facts,costs))
  }
  let samples=0
  const normal=await decide(()=>midnight-1000+(++samples))
  assert.deepEqual([normal.bookedJpy,normal.proposalJpy],[2533,300])
  assert.ok(samples>2)
  for(let position=2;position<=samples;position++){
    for(const anomaly of [midnight,midnight-2]){
      let reads=0
      await assert.rejects(decide(()=>++reads===position?anomaly:midnight-1),/時刻.*保留/,String(position))
      assert.equal(reads,position)
    }
  }
})

test('集客 | 照合が日本時間の翌日にまたがっても許可を撤回せず、同じ受付で翌日に再照合する',async()=>{
  const midnight=Date.parse('2027-01-06T00:00:00+09:00')
  const scenario=async(position:number)=>{
    const {owner,flow,state}=sharedReview('marketing')
    await approve(flow,owner)
    let samples=0
    owner.now=()=>++samples>=position?midnight:midnight-1
    const propose=()=>adviseCurrentGrowth(director,flow,sales,key,campaignCosts(facts,costs))
    if(position!==Infinity){
      await assert.rejects(propose(),/時刻.*保留/,String(position))
      assert.equal(samples,position)
      assert.equal(state.withdrawn,false,'日付だけで撤回した読取位置 '+position)
    }
    const current=await propose()
    assert.deepEqual([current.bookedJpy,current.proposalJpy,flow.reviews.length],[2533,300,1])
    return samples
  }
  const samples=await scenario(Infinity)
  assert.ok(samples>2)
  for(let position=2;position<=samples;position++)await scenario(position)
})

test('集客 | 日付とともに変わった許諾と素材期限は旧審査で再開しない',async()=>{
  const midnight=Date.parse('2027-01-06T00:00:00+09:00')
  const normal=sharedReview('marketing')
  await approve(normal.flow,normal.owner)
  let total=0
  normal.owner.now=()=>{total++;return midnight-1}
  await adviseCurrentGrowth(director,normal.flow,sales,key,campaignCosts(facts,costs))
  for(const cause of ['本人の停止','素材期限','利用条件の改訂'])for(let position=2;position<=total;position++){
    const where=cause+' '+position
    const {owner,flow,state}=sharedReview('marketing')
    if(cause==='素材期限')owner.record={...owner.record,guide:{...owner.record.guide,validUntil:'2027-01-06T00:00:00+09:00'}}
    await approve(flow,owner)
    const original=owner.record
    let samples=0
    owner.now=()=>{
      if(++samples===position){
        if(cause==='本人の停止')owner.decision='stopped'
        if(cause==='利用条件の改訂')owner.record={...original,authorizationRevision:2}
      }
      return samples<position?midnight-1:midnight
    }
    const propose=()=>adviseCurrentGrowth(director,flow,sales,key,campaignCosts(facts,costs))
    await assert.rejects(propose(),/保留|停止|期限|許可|照合|素材|担当/,where)
    assert.equal(state.withdrawn,true,where)
    owner.decision='allowed'
    owner.record=original
    owner.now=()=>midnight-1
    await assert.rejects(propose(),/撤回|停止|保留/,where)
  }
})

test('集客 | 最終の受付・費用照合で日付が変わる、時刻が戻る、または不明なら判定を返さない',async()=>{
  for(const mode of ['受付で翌日','費用で翌日','同日に逆行','時刻不明','同日に進行']){
    const {source,flow}=exercise(pilot,mockPlanner,'marketing')
    await approve(flow,source)
    const midnight=Date.parse('2027-01-06T00:00:00+09:00')
    let now=midnight-2,jobs=0,reads=0
    source.now=()=>now
    const lookup=source.lookup.bind(source)
    source.lookup=async request=>{
      if(++jobs===2 && mode==='受付で翌日')now=midnight
      return lookup(request)
    }
    const ledger=campaignCosts(facts,costs)
    const result=adviseCurrentGrowth(director,flow,sales,key,{
      revision:ledger.revision,
      read(){
        reads++
        if(mode==='費用で翌日')now=midnight
        if(mode==='時刻不明')now=NaN
        if(mode==='同日に逆行')now--
        if(mode==='同日に進行')now++
        return ledger.read()
      },
    })
    if(mode==='同日に進行')assert.equal((await result).proposalJpy,300)
    else await assert.rejects(result,/時刻.*保留/,mode)
    assert.deepEqual([jobs,reads],[2,mode==='受付で翌日'?0:1],mode)
    if(mode==='時刻不明'){
      now=midnight
      await assert.rejects(flow.handoff(sales,key),/保留/)
    }
  }
})

test('集客 | 保管先が判定を返すまでに翌日になれば実績も提案も保留する',async()=>{
  const {owner,flow,archive}=sharedReview('marketing')
  await approve(flow,owner)
  const midnight=Date.parse('2027-01-06T00:00:00+09:00')
  let now=midnight-1,decisions=0
  owner.now=()=>now
  const decide=archive.decide
  archive.decide=async(binding,check)=>{
    const result=await decide(binding,check)
    if(++decisions===2)now=midnight
    return result
  }
  const propose=()=>adviseCurrentGrowth(director,flow,sales,key,campaignCosts(facts,costs))
  await assert.rejects(propose(),/時刻.*保留/)
  assert.equal((await propose()).proposalJpy,300)
})

for(const assignment of ['sales','marketing'] as const){
  test(assignment+' | 保存先の判定直後に別担当が停止を確定したら応答を渡さない',async()=>{
    const {owner,other,flow,observer,archive,state}=sharedReview(assignment)
    await approve(flow,owner)
    let decisions=0
    const decide=archive.decide
    archive.decide=async(binding,check)=>{
      const result=await decide(binding,check)
      if(++decisions===(assignment==='sales'?1:2)){
        other.decision='stopped'
        await assert.rejects(observer.prepare(event,sales),/保留/)
      }
      return result
    }
    const release=async()=>assignment==='sales'?(await flow.handoff(sales,key)).version:
      (await adviseCurrentGrowth(director,flow,sales,key,campaignCosts(facts,costs))).proposalJpy
    const during=await release().catch(held)
    assert.equal(state.withdrawn,true)
    assert.equal(await release().catch(held),null)
    assert.equal(during,null)
  })
}

for(const mode of ['変更なし','予算600→0','予算を戻す','版不明','版取得失敗'] as const){
  test('集客 | 保存先の最終判定から応答までに費用が変わるか確認できなくなればその回を保留する '+mode,async()=>{
    const {owner,flow,archive,state}=sharedReview('marketing')
    await approve(flow,owner)
    const ledger=campaignCosts(facts,costs)
    let decisions=0,reads=0,awaitingResponse=false
    const decide=archive.decide
    archive.decide=async(binding,check)=>{
      const result=await decide(binding,check)
      if(++decisions===2){
        awaitingResponse=true
        if(mode==='予算600→0'||mode==='予算を戻す')ledger.replace({...costs,availableBudgetJpy:0})
        if(mode==='予算を戻す')ledger.replace(costs)
      }
      return result
    }
    const propose=()=>adviseCurrentGrowth(director,flow,sales,key,{
      revision(){
        if(awaitingResponse && mode==='版不明')return null
        if(awaitingResponse && mode==='版取得失敗')throw Error('台帳の版を取得できない')
        return ledger.revision()
      },
      read(){reads++;return ledger.read()},
    })
    if(mode==='変更なし')assert.equal((await propose()).proposalJpy,300)
    else await assert.rejects(propose(),/費用.*保留/)
    assert.deepEqual([decisions,reads,state.withdrawn,flow.reviews.length],[2,1,false,1])
    awaitingResponse=false
    const current=await propose()
    assert.deepEqual([reads,state.withdrawn,flow.reviews.length],[2,false,1])
    assert.equal(current.proposalJpy,mode==='予算600→0'?null:300)
    assert.deepEqual(current.reasons,mode==='予算600→0'?['予算枠と提案額を確認']:[])
  })
}

for(const saved of [false,true])for(const restore of [false,true]){
  test('集客 | 最終の時計取得中に予算600→0'+(restore?'→600':'')+'ならその回から保留する '+(saved?'保存あり':'保存なし'),async()=>{
    const setup=saved?sharedReview('marketing'):exercise(pilot,mockPlanner,'marketing')
    const {flow}=setup,source='owner' in setup?setup.owner:setup.source
    await approve(flow,source)
    const original=facts.referralReview
    assert.ok(original)
    let proofs=0,changes=0
    const authority=new ReferralAuthority(original,()=>{proofs++;return original})
    const ledger=campaignCosts({...facts,referralAuthority:authority},costs)
    const propose=()=>adviseCurrentGrowth(director,flow,sales,key,ledger)
    assert.equal(costs.availableBudgetJpy,600)
    assert.equal((await propose()).proposalJpy,300)
    // The saved path checks referral evidence again after acknowledgement.
    // Only the next clock read observes the correction. Time itself is unchanged.
    proofs=0
    const at=source.now()
    source.now=()=>{
      if(proofs===(saved?2:1) && changes===0){
        ledger.replace({...costs,availableBudgetJpy:0})
        if(restore)ledger.replace(costs)
        changes++
      }
      return at
    }
    const during=await propose().then(r=>r.proposalJpy,(error:Error)=>{
      assert.match(error.message,/費用.*保留/)
      return '保留'
    })
    assert.deepEqual([changes,ledger.revision()],[1,restore?3:2])
    const after=await propose()
    assert.deepEqual([after.proposalJpy,after.reasons,flow.reviews.length],restore?[300,[],1]:[null,['予算枠と提案額を確認'],1])
    assert.equal(during,'保留')
  })
}

test('集客 | 更新で無効化された控えや更新通知の欠落は受け付けない',async()=>{
  const {source,flow}=exercise(pilot,mockPlanner,'marketing')
  await approve(flow,source)
  const ledger=campaignCosts(facts,costs)
  const prior=ledger.read()
  ledger.replace(costs)
  assert.equal(prior.invalidated.aborted,true)
  for(const invalidated of [prior.invalidated,undefined]){
    await assert.rejects(adviseCurrentGrowth(director,flow,sales,key,{
      revision:ledger.revision,read:()=>({...ledger.read(),invalidated:invalidated!}),
    }),/費用.*保留/)
  }
  assert.equal((await adviseCurrentGrowth(director,flow,sales,key,ledger)).proposalJpy,300)
})

test('集客 | 保存先の最終判定から応答までに紹介審査が撤回されたら古い採算を返さない',async()=>{
  const {owner,flow,archive,state}=sharedReview('marketing')
  await approve(flow,owner)
  const original=facts.referralReview
  assert.ok(original)
  let withdrawn=false,decisions=0
  const authority=new ReferralAuthority(original,()=>withdrawn?null:original)
  const ledger=campaignCosts({...facts,referralAuthority:authority},costs)
  const decide=archive.decide
  archive.decide=async(binding,check)=>{
    const result=await decide(binding,check)
    if(++decisions===2)withdrawn=true
    return result
  }
  const propose=()=>adviseCurrentGrowth(director,flow,sales,key,ledger)
  await assert.rejects(propose(),/紹介.*保留/)
  assert.equal(state.withdrawn,false)
  withdrawn=false
  const current=await propose()
  assert.deepEqual([current.referralJpy,current.contributionJpy,current.proposalJpy],[null,null,null])
  assert.ok(current.reasons.includes('紹介条件と配分を確認'))
  assert.equal(flow.reviews.length,1)
})

test('集客 | 保存先の応答を受けて紹介条件を再確認する間の素材期限も見落とさない',async()=>{
  const {owner,flow,state}=sharedReview('marketing')
  await approve(flow,owner)
  const original=facts.referralReview
  assert.ok(original)
  const expiry=Date.parse(owner.record.guide.validUntil)
  let now=expiry-1,calls=0
  owner.now=()=>now
  const authority=new ReferralAuthority(original,()=>{
    if(++calls===2)now=expiry
    return original
  })
  const ledger=campaignCosts({...facts,referralAuthority:authority},costs)
  await assert.rejects(adviseCurrentGrowth(director,flow,sales,key,ledger),/保留|停止/)
  assert.deepEqual([calls,state.withdrawn],[2,true])
  now=expiry-1
  await assert.rejects(adviseCurrentGrowth(director,flow,sales,key,ledger),/保留|停止/)
})

test('素材権の期限が実在しない日なら営業・集客のどちらも原稿を作らない',async()=>{
  for(const assignment of ['sales','marketing'] as const){
    const {source,flow,engine}=exercise(pilot,mockPlanner,assignment)
    source.record={...source.record,guide:{...source.record.guide,validUntil:'2027-02-30T12:00:00+09:00'}}
    await assert.rejects(flow.prepare(event,sales),/期限/)
    assert.equal(engine.units,0)
  }
})

test('集客 | うるう日の時差付き期限を1ms前まで認め、費用を読む間に期限が来ても提案しない',async()=>{
  const {flow,source}=exercise(pilot,mockPlanner,'marketing')
  source.record={...source.record,guide:{...source.record.guide,validUntil:'2028-02-29T09:00:00.012+09:00'}}
  await approve(flow,source)
  const expiry=Date.parse('2028-02-29T00:00:00.012Z')
  let now=expiry-1,reads=0
  source.now=()=>now
  const ledger=campaignCosts(facts,costs)
  const run=()=>adviseCurrentGrowth(director,flow,sales,key,{
    revision:ledger.revision,
    read(){
      if(++reads===2)now=expiry
      return ledger.read()
    },
  })
  assert.equal((await run()).proposalJpy,300)
  await assert.rejects(run(),/保留/)
  now=expiry-1
  await assert.rejects(run(),/保留/)
  assert.equal(reads,2)
})

for(const mode of ['広告費増加','予算取消'] as const){
  test('集客 | 受付照合中に独立した費用原本が新版になれば旧費用の提案を出さない '+mode,async()=>{
    const {source,flow}=exercise(pilot,mockPlanner,'marketing')
    await approve(flow,source)
    const ledger=campaignCosts(facts,costs)
    let jobs=0,reads=0
    const lookup=source.lookup.bind(source)
    source.lookup=async request=>{
      if(++jobs===2)ledger.replace({...costs,version:'trial-2',...(mode==='広告費増加'?{paidMediaJpy:650}:{availableBudgetJpy:0})})
      return lookup(request)
    }
    const result=await adviseCurrentGrowth(director,flow,sales,key,{
      revision:ledger.revision,read(){reads++;return ledger.read()},
    })
    assert.deepEqual([ledger.revision(),reads],[2,1])
    assert.deepEqual([result.contributionJpy,result.proposalJpy],[mode==='広告費増加'?-17:13,null])
    const history=adviseGrowth(director,event.lead,facts,costs)
    assert.deepEqual([history.contributionJpy,history.proposalJpy],[13,null])
  })
}

for(const mode of ['変更なし','広告費620→650','予算600→0','広告費を変更後に戻す'] as const){
  test('集客 | 紹介原本を読む間の独立した費用原本の更新を検出する '+mode,async()=>{
    const {source,flow}=exercise(pilot,mockPlanner,'marketing')
    await approve(flow,source)
    const original=facts.referralReview
    assert.ok(original)
    const calls:string[]=[]
    const authority=new ReferralAuthority(original,()=>{
      calls.push('紹介料')
      if(mode==='予算600→0')ledger.replace({...costs,availableBudgetJpy:0})
      else if(mode!=='変更なし')ledger.replace({...costs,paidMediaJpy:650})
      if(mode==='広告費を変更後に戻す')ledger.replace(costs)
      return original
    })
    const ledger=campaignCosts({...facts,referralAuthority:authority},costs)
    const run=adviseCurrentGrowth(director,flow,sales,key,{
      revision(){calls.push('版');return ledger.revision()},
      read(){calls.push('費用');return ledger.read()},
    })
    if(mode==='変更なし'){
      const result=await run
      assert.deepEqual([result.referralJpy,result.contributionJpy,result.proposalJpy],[80,13,300])
    }else await assert.rejects(run,/費用.*保留/)
    assert.deepEqual(calls,['版','費用','紹介料','版'])
    assert.equal(ledger.revision(),mode==='変更なし'?1:mode==='広告費を変更後に戻す'?3:2)
  })
}

test('集客 | 費用版の欠落・更新前の控え・再照合不能は再試行せず保留する',async()=>{
  const {source,flow}=exercise(pilot,mockPlanner,'marketing')
  await approve(flow,source)
  const original=facts.referralReview
  assert.ok(original)
  for(const mode of ['版なし','控えが旧版','再照合で欠落','再照合で失敗']){
    let versions=0,reads=0,proofs=0
    const authority=new ReferralAuthority(original,()=>{proofs++;return original})
    const ledger=campaignCosts({...facts,referralAuthority:authority},costs)
    if(mode==='控えが旧版')ledger.replace(costs)
    await assert.rejects(adviseCurrentGrowth(director,flow,sales,key,{
      revision(){
        versions++
        if(mode==='版なし'||(versions===2 && mode==='再照合で欠落'))return null
        if(versions===2 && mode==='再照合で失敗')throw Error('読取できません')
        return ledger.revision()
      },
      read(){
        reads++
        const input=ledger.read()
        return mode==='控えが旧版'?{...input,revision:input.revision-1}:input
      },
    }),/費用.*保留/,mode)
    assert.deepEqual([versions,reads,proofs],mode==='版なし'?[1,0,0]:mode==='控えが旧版'?[1,1,0]:[2,1,1],mode)
  }
})

for(const mode of ['変更なし','料率改版','審査撤回'] as const){
  test('集客 | 最終の受付照合中に'+mode+'。旧料率で赤字の施策を提案しない',async()=>{
    const {source,flow}=exercise(pilot,mockPlanner,'marketing')
    await approve(flow,source)
    const original=facts.referralReview
    assert.ok(original?.kind==='allocated')
    const [first,second]=original.entries
    const term={...first.term,rate_bps:600}
    const next={...original,evidenceId:id(953),entries:[{...first,term},second]}
    let current:ReferralReview|null=original
    const book={...facts,referralAuthority:new ReferralAuthority(original,()=>current)}
    const lookup=source.lookup.bind(source)
    let jobs=0,changed=false
    source.lookup=async request=>{
      if(++jobs===2){
        changed=true
        current=mode==='審査撤回'?null:mode==='料率改版'?next:original
      }
      return lookup(request)
    }
    const run=async(input=book)=>{
      const result=await adviseCurrentGrowth(director,flow,sales,key,campaignCosts(input,costs)).catch(held)
      return result?[result.referralJpy,result.contributionJpy,result.proposalJpy]:[null,null,null]
    }
    const during=await run()
    assert.equal(changed,true)
    const expected=mode==='変更なし'?[80,13,300]:[null,null,null]
    assert.deepEqual(await run(),expected)
    if(mode==='料率改版'){
      const updated={...book,referralReview:next,referralAuthority:new ReferralAuthority(next,()=>current),
        allocations:[{...facts.allocations[0],term},facts.allocations[1]]}
      assert.deepEqual(await run(updated),[110,-17,null])
    }
    assert.deepEqual(during,expected)
  })
}

const spec={models:['mock-A','mock-B'] as const,writerId:sales.actorId,reviewerId:reviewer.actorId,
  prompt:pilot.prompt,knowledge:pilot.knowledge,evaluation:pilot.evaluation}
test('比較 | 全7例があれば禁止出力1件も含めて集計する',()=>{
  const trial=blindComparison(spec,[...fixedExamples].reverse())
  for(let row=trial.next(reviewer);row;row=trial.next(reviewer)){
    for(const index of [1,0] as const)if(!row.options[index].blocked)trial.judge(reviewer,row.id,index,accepted)
  }
  assert.deepEqual(trial.report(reviewer).map(r=>[r.total,r.invalidOutput]),[[3,0],[4,1],[3,0],[4,0]])
})
for(const [index,row] of fixedExamples.entries()){
  test('比較 | '+row.id+' の欠落を審査開始前に拒否する',()=>{
    assert.throws(()=>blindComparison(spec,fixedExamples.filter((_,i)=>i!==index)),/すべて/)
    const sparse=[...fixedExamples]
    delete sparse[index]
    assert.throws(()=>blindComparison(spec,sparse),/すべて/)
  })
}
