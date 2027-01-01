import assert from 'node:assert/strict'
import test from 'node:test'
import { bindingRecord, type GrowthArchive, type Saved } from '../src/lib/growth/archive'
import { AgentExercise } from '../src/lib/growth/engine'
import type { Assignment } from '../src/lib/growth/lead'
import { SalesFlow, type Review, type SalesSource } from '../src/lib/growth/sales'
import { accepted, event, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'

const restricted={canReuse:false,canContact:false,canOrder:false}
const held={...restricted,state:'hold'}
const recorded=(assignment:Assignment,decision:Review['decision'],unconfirmed:string[]=[])=>({
  ...restricted,state:'recorded',assignment,revision:event.revision,decision,unconfirmed,
})

// One existing receipt. The normal flow writes the draft and the separate
// review, then a fresh flow uses only the read side of the same archive.
async function reviewed(assignment:Assignment,decision:Review|null=accepted){
  const source=new MockSales()
  let active='',stamp='',withdrawn=false,at=source.now()
  const row:{saved:Saved|null}={saved:null}
  const writes={reserve:0,finish:0,assess:0}
  const archive:GrowthArchive={
    async reserve(entry){writes.reserve++;active=bindingRecord(entry);stamp=entry.stamp},
    async finish({attempt},draft){
      writes.finish++
      source.complete()
      row.saved={attempt,draft,assessment:null,previous:null,prior:null,
        times:{started:at,finished:at,recorded:null,handed:null,read:at}}
    },
    async assess(binding,assessment){
      writes.assess++
      assert.equal(bindingRecord(binding),active)
      assert.ok(row.saved?.times)
      row.saved={...row.saved,assessment,times:{...row.saved.times,recorded:at}}
    },
    async observe(job,purpose,value){
      if(job.owner_id===sales.actorId&&job.request_id===event.eventId&&purpose===assignment&&stamp&&value!==stamp)
        withdrawn=true
    },
    async read(binding){
      if(withdrawn||bindingRecord(binding)!==active||!row.saved?.times)return null
      return structuredClone({...row.saved,times:{...row.saved.times,read:at}})
    },
    async decide(){assert.fail('履歴は引渡しに使わない')},
    async hold(){assert.fail('生成失敗なし')},
  }
  const reader:SalesSource={
    archive,current:()=>source.current(),authorizationStamp:()=>source.authorizationStamp(),
    now:()=>at,lookup:job=>source.lookup(job),growth:()=>source.growth(),
  }
  const session=(purpose=assignment)=>{
    const engine=new AgentExercise(pilot)
    return {engine,flow:new SalesFlow(engine,reader,mockPlanner,purpose)}
  }
  const writer=session()
  await writer.flow.prepare(event,sales)
  if(decision)await writer.flow.review(reviewer,event.eventId,decision)
  return {session,source,archive,row,writes,setTime:(value:number)=>{at=value},withdraw:()=>{withdrawn=true}}
}

for(const assignment of ['sales','marketing'] as const){
  for(const decision of ['recommend','revise','hold'] as const)
    test(assignment+' | 新しい担当セッションで'+decision+'の事実のみ。原文・審査メモ・得点・利用権を復元しない',async()=>{
      const checks=decision==='hold'?{...accepted.checks,rights:false,brand:false}:accepted.checks
      const {session,row,writes}=await reviewed(assignment,{...accepted,checks,decision,note:'非公開の個別指摘'})
      const before=structuredClone(row)
      const {engine,flow}=session()
      const expected=recorded(assignment,decision,decision==='hold'?['rights','brand']:[])
      assert.deepEqual(await flow.brandReview(event,sales),expected)
      assert.deepEqual(await flow.brandReview(event,sales),expected)
      assert.deepEqual(flow.reviews,[])
      await assert.rejects(flow.handoff(sales,event.eventId),/独立審査/)
      await assert.rejects(flow.review(reviewer,event.eventId,accepted),/審査できる版/)
      assert.deepEqual(engine.history,[])
      assert.deepEqual(writes,{reserve:1,finish:1,assess:1})
      assert.deepEqual(row,before)
    })

  test(assignment+' | 営業本人と同一の受付・法人・利用目的だけ。無関係な照会で元の審査を失効させない',async()=>{
    const {session}=await reviewed(assignment)
    const {flow}=session()
    for(const actor of [reviewer,{...sales,actorId:id(804)}])
      assert.deepEqual(await flow.brandReview(event,actor),held)
    for(const wrong of [{...event,eventId:id(805)},{...event,lead:{...event.lead,clientId:id(806)}}])
      assert.deepEqual(await flow.brandReview(wrong,sales),held)
    assert.deepEqual(await session(assignment==='sales'?'marketing':'sales').flow.brandReview(event,sales),held)
    assert.deepEqual(await flow.brandReview(event,sales),recorded(assignment,'recommend'))
  })

  test(assignment+' | 未審査・利用停止・権利失効・担当移管・ブランド差替え・集客許可なしは非開示',async()=>{
    assert.deepEqual(await (await reviewed(assignment,null)).session().flow.brandReview(event,sales),held)
    for(const change of ['停止','移管','素材','ブランド','用途','原稿','審査者','完了欠落','取消']){
      const {source,session,row,withdraw}=await reviewed(assignment)
      const {record}=source
      assert.ok(row.saved?.assessment)
      const assessment=row.saved.assessment
      if(change==='停止')source.decision='stopped'
      if(change==='移管')source.record={...record,ownerId:id(809)}
      if(change==='素材')source.record={...record,guide:{...record.guide,rights:'expired'}}
      if(change==='ブランド')source.record={...record,guide:{...record.guide,basis:'同版で別の根拠'}}
      if(change==='用途')source.record=assignment==='marketing'?{...record,campaignApproved:false}:
        {...record,guide:{...record.guide,uses:['marketing']}}
      if(change==='原稿')row.saved={...row.saved,draft:{...row.saved.draft,text:'差し替えた文面'}}
      if(change==='審査者')row.saved={...row.saved,assessment:{...assessment,reviewerId:id(810)}}
      if(change==='完了欠落')source.lease=null
      if(change==='取消')withdraw()
      assert.deepEqual(await session().flow.brandReview(event,sales),held,change)
    }
  })

  test(assignment+' | 期限直前は確認可能。保存の再照合中に期限到達・撤回・審査変更・取得失敗なら旧結果なし',async()=>{
    for(const change of ['期限','保存時刻の期限','撤回','審査変更','許諾更新','障害']){
      const {source,archive,session,setTime,withdraw,row}=await reviewed(assignment)
      const expires=Date.parse(source.record.guide.validUntil)
      setTime(expires-1)
      const {flow}=session()
      assert.deepEqual(await flow.brandReview(event,sales),recorded(assignment,'recommend'))
      const read=archive.read
      let reads=0
      archive.read=async binding=>{
        if(++reads===2){
          if(change==='期限')setTime(expires)
          if(change==='撤回')withdraw()
          if(change==='審査変更'&&row.saved?.assessment)
            row.saved={...row.saved,assessment:{...row.saved.assessment,decision:'hold'}}
          if(change==='許諾更新')source.record={...source.record,authorizationRevision:3}
          if(change==='障害')throw Error('内部診断を表示しない')
        }
        const latest=await read(binding)
        if(reads===2&&change==='保存時刻の期限'&&latest?.times)
          return {...latest,times:{...latest.times,read:expires}}
        return latest
      }
      assert.deepEqual(await flow.brandReview(event,sales),held,change)
      assert.equal(reads,2)
    }
  })
}
