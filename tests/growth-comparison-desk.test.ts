import assert from 'node:assert/strict'
import test from 'node:test'
import { createComparisonDesk, type ComparisonStore } from '../src/lib/growth/comparison'
import { renderPlan } from '../src/lib/growth/editorial'
import { accepted, director, id, pilot, reviewer } from './fixtures/growth'
import { fixedExamples } from './fixtures/growth-comparison'
import { sales } from './fixtures/standard-cup'

type Session=NonNullable<Awaited<ReturnType<ComparisonStore['current']>>>
type Proof=NonNullable<Awaited<ReturnType<ComparisonStore['originals']>>>[number]
const comparison=id(930),at=Date.UTC(2027,0,6)
const simulated={...accepted,note:'合成試験用の入力。実際の人による審査ではありません。'}

// Simulate the owner's offline originals and private append. Only the known
// exercise accepts simulated decisions. No model or real evaluation is run.
function exercise(independent=false){
  const invalidation=new AbortController()
  const examples:Session['plan']['examples']=fixedExamples.map((known,i)=>{
    const fresh=independent&&known.set==='holdout'
    const sample=fresh?{...known,id:'synthetic-'+i,input:{...known.input,capacityMl:400}}:known
    return {sample,reference:'synthetic-'+i,revision:1,original:{requestId:id(940+i),revision:2},
      responses:[{requestId:id(950+i),revision:1},{requestId:id(960+i),revision:1}] as const}
  })
  const plan:Session['plan']={id:comparison,revision:1,mode:independent?'independent':'exercise',examples,
    spec:{writerId:sales.actorId,reviewerId:reviewer.actorId,models:['modelOne','modelTwo'],
      knowledge:pilot.knowledge,prompt:pilot.prompt,evaluation:pilot.evaluation}}
  const originals=examples.map<Proof>(example=>{
    const {original,sample}=example
    const {input}=sample
    return {spec:structuredClone(plan.spec),example:structuredClone(example),approved:true,validUntil:'2027-01-07T00:00:00Z',
      firstUse:independent&&sample.set==='holdout'?{comparisonId:comparison,revision:1}:null,
      receipt:{draft:{...original,assignment:input.signal?'sales':'marketing',writerId:sales.actorId,
        text:renderPlan(input,{topic:input.signal??input.purpose},false),score:null,at},
        attempt:1,previous:null,prior:null,
        times:{started:at,finished:at,read:at,recorded:at,handed:null},
        assessment:{...simulated,reviewerId:director.actorId,at,requestId:original.requestId}}}
  })
  let session:Session={plan,version:1,decisions:[],invalidated:invalidation.signal}
  const store:ComparisonStore={
    async current(){return session},
    async originals(){return originals},
    async now(){return at},
    async commit(actor,expected,decide){
      assert.equal(actor.actorId,reviewer.actorId)
      assert.equal(expected.version,session.version)
      const entry=decide(at)
      assert.equal(entry.mode,'exercise')
      session={...session,version:session.version+1,decisions:[...session.decisions,structuredClone(entry)]}
      if(session.version===2)throw Error('合成の応答喪失')
      return entry
    },
  }
  function desk(actor=reviewer){
    const profile={select(){return this},eq(){return this},async single(){return {data:{role:actor.role},error:null}}}
    const login=async()=>({actor:actor.actorId,db:{from:()=>profile}})
    return createComparisonDesk(store,login as unknown as Parameters<typeof createComparisonDesk>[1])
  }
  return {desk,originals,session:()=>session,stop:()=>invalidation.abort()}
}

test('比較の合成演習 | 応答喪失後も同じ担当が再開。調整完了前の検証開示・二重採点・点数による採用なし',async()=>{
  const {desk,session}=exercise()
  for(let n=0;n<13;n++){
    const page=await desk().open(comparison)
    assert.ok(page.state==='review'&&page.mode==='exercise')
    assert.equal(page.completed,n)
    assert.equal(page.set,n<6?'calibration':'holdout')
    assert.doesNotMatch(JSON.stringify(page),/modelOne|modelTwo|publish|synthetic|prompt|reviewerId|requestId/)
    const index=page.options.findIndex(option=>!option.assessed&&!option.blocked)
    assert.ok(index===0||index===1)
    const decision=n===7?{...simulated,checks:{...simulated.checks,rights:false},decision:'hold' as const}:simulated
    const saved=await desk().save(comparison,page.version,index,decision)
    assert.equal(saved.state,n===0?'unconfirmed':'saved')
    if(n===0)assert.equal((await desk().save(comparison,page.version,index,decision)).state,'hold')
    assert.equal(session().decisions.length,n+1)
    assert.deepEqual(session().decisions.at(-1)?.review,decision)
  }
  const final=await desk().open(comparison)
  assert.ok(final.state==='complete'&&final.completed===13)
  assert.deepEqual(final.report.map(row=>[row.total,row.invalidOutput]),[[3,0],[4,1],[3,0],[4,0]])
  assert.ok(final.report.every(row=>row.status==='hold'&&row.meanRecommended===null&&!row.modelApproved))
})

test('比較 | 本人違い・旧原稿・許可撤回・未使用の証明欠落や既知の例の再登録を拒否',async()=>{
  const {desk,originals,session,stop}=exercise()
  for(const actor of [sales,director])assert.equal((await desk(actor).open(comparison)).state,'hold')
  const page=await desk().open(comparison)
  assert.ok(page.state==='review')
  const first=originals[0]
  originals[0]={...first,receipt:{...first.receipt,draft:{...first.receipt.draft,revision:1}}}
  assert.equal((await desk().save(comparison,page.version,0,simulated)).state,'hold')
  originals[0]=first
  stop()
  assert.equal((await desk().save(comparison,page.version,0,simulated)).state,'hold')
  assert.equal(session().decisions.length,0)
  // Synthetic registration check only. Never score an independent round here.
  const pending=exercise(true)
  assert.equal((await pending.desk().open(comparison)).state,'review')
  const item=pending.originals[3]
  pending.originals[3]={...item,firstUse:null}
  assert.equal((await pending.desk().open(comparison)).state,'hold')
  pending.originals[3]={...item,firstUse:{comparisonId:id(985),revision:1}}
  assert.equal((await pending.desk().open(comparison)).state,'hold')
  const original=exercise().originals[3]
  const sample={...original.example.sample,id:'renamed'}
  Object.assign(pending.session().plan.examples[3],{sample})
  pending.originals[3]={...original,example:{...original.example,sample},firstUse:item.firstUse}
  assert.equal((await pending.desk().open(comparison)).state,'hold')
  assert.equal(pending.session().decisions.length,0)
})
