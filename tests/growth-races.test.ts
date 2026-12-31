import assert from 'node:assert/strict'
import test from 'node:test'
import type { GrowthArchive, Saved } from '../src/lib/growth/archive'
import { blindComparison } from '../src/lib/growth/comparison'
import { adviseCurrentGrowth } from '../src/lib/growth/director'
import { AgentExercise } from '../src/lib/growth/engine'
import { ReferralAuthority, type ReferralReview } from '../src/lib/growth/outcome'
import { SalesFlow } from '../src/lib/growth/sales'
import { accepted, conditions, director, event, exercise, facts, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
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
      (await adviseCurrentGrowth(director,flow,sales,key,()=>({facts,conditions:costs}))).proposalJpy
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

test('営業 | 受付を読み終えた後の顧客照合中に別担当が取消を記録したら引き渡さない',async()=>{
  // Two independent readers of one in-memory approval and its withdrawal.
  const owner=new MockSales(),other=new MockSales()
  let saved:Saved|null=null,withdrawn=false,watch=false,read=false
  const archive:GrowthArchive={
    async reserve(){},
    async finish({attempt},draft){
      saved={attempt,draft,assessment:null,previous:null,prior:null}
      owner.complete()
    },
    async assess(_,assessment){assert.ok(saved);saved={...saved,assessment}},
    async hold(){assert.fail('想定外の生成失敗')},
    async decide(_,check){
      if(withdrawn)throw Error('受付停止中')
      return check(structuredClone(saved))
    },
    async observe(job,assignment,stamp){
      if(job.request_id===key && assignment==='sales' && stamp===null)withdrawn=true
    },
    async read(){
      if(withdrawn)throw Error('受付停止中')
      if(watch)read=true
      return structuredClone(saved)
    },
  }
  const session=(source:MockSales)=>new SalesFlow(new AgentExercise(pilot),{
    archive,now:()=>source.now(),current:()=>source.current(),
    authorizationStamp:()=>source.authorizationStamp(),
    lookup:request=>source.lookup(request),growth:()=>source.growth(),
  },mockPlanner)
  const flow=session(owner),observer=session(other)
  await approve(flow,owner)
  const release=async()=>(await flow.handoff(sales,key)).version
  assert.equal(await release(),1)
  const current=owner.current.bind(owner)
  watch=true
  owner.current=async()=>{
    if(read && !withdrawn){
      other.decision='stopped'
      await assert.rejects(observer.prepare(event,sales),/保留/)
    }
    return current()
  }
  const during=await release().catch(held)
  assert.equal(withdrawn,true)
  assert.equal(await release().catch(held),null)
  assert.equal(during,null)
})

for(const mode of ['変更なし','料率改版','審査撤回'] as const){
  test('集客 | 費用計算後の受付照合中に'+mode+'。旧料率で赤字の施策を提案しない',async()=>{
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
    let calculated=false,changed=false
    source.lookup=async request=>{
      if(calculated && !changed){
        changed=true
        current=mode==='審査撤回'?null:mode==='料率改版'?next:original
      }
      return lookup(request)
    }
    const run=async(input=book)=>{
      const result=await adviseCurrentGrowth(director,flow,sales,key,()=>{
        calculated=true
        return {facts:input,conditions:costs}
      }).catch(held)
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
