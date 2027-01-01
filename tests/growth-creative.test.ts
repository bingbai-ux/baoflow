import assert from 'node:assert/strict'
import test from 'node:test'
import { bindingRecord, type GrowthArchive, type Saved } from '../src/lib/growth/archive'
import { AgentExercise } from '../src/lib/growth/engine'
import { readCreativeTask, type CampaignReceipt, type CreativeChoice } from '../src/lib/growth/marketing'
import { jobFor, SalesFlow, type SalesSource } from '../src/lib/growth/sales'
import { accepted, alternateIdentity, campaignCosts, conditions, director, event, facts, id,
  mockPlanner, MockSales, pilot, referralRecord, reviewer } from './fixtures/growth'
import { paperCup, sales } from './fixtures/standard-cup'

const limits={canPublish:false,canContact:false,canOrder:false}
const held={...limits,state:'hold',next:null}

// Existing G05 draft, independent review and measured order. The archive is
// an in-memory stand-in for the same receipt, not an additional choice ledger.
async function campaign(trial:boolean){
  const live=new MockSales()
  const lead=trial?{leadId:id(751),clientId:id(752),contactId:id(753),version:1}:event.lead
  const ref=trial?{clientId:lead.clientId,dealId:id(754),agreementId:id(755),seq:1}:facts.ref
  const started={...event,eventId:trial?id(756):event.eventId,sourceId:lead.leadId,lead}
  const job=jobFor(started,sales)
  if(trial){
    live.record={...live.record,ref:lead,identity:alternateIdentity(lead.clientId),
      evidence:{...live.record.evidence,contact_id:lead.contactId,contact_tag:'d'.repeat(64)}}
    live.lease={...live.lease!,...job}
  }
  let binding='',cancelled=false,expenses=0
  const at=live.now()
  const store:{row:Saved|null}={row:null}
  const archive:GrowthArchive={
    async reserve(entry){binding=bindingRecord(entry)},
    async finish({attempt},draft){
      live.complete()
      store.row={attempt,draft,assessment:null,prior:null,previous:null,
        times:{started:at,finished:at,recorded:null,handed:null,read:at}}
    },
    async observe(_,__,stamp){if(stamp===null)cancelled=true},
    async hold(){assert.fail('生成の失敗は想定しない')},
    async assess(key,assessment){
      assert.equal(bindingRecord(key),binding)
      assert.ok(store.row?.times)
      store.row={...store.row,assessment,times:{...store.row.times,recorded:at}}
    },
    async read(key){
      if(cancelled||bindingRecord(key)!==binding||!store.row?.times)return null
      return structuredClone({...store.row,times:{...store.row.times,read:at}})
    },
    async decide(key,check){return check(await archive.read(key))},
  }
  const source:SalesSource={archive,current:()=>live.current(),authorizationStamp:()=>live.authorizationStamp(),
    now:()=>at,lookup:key=>live.lookup(key),growth:()=>live.growth()}
  const engine=new AgentExercise(pilot)
  const flow=new SalesFlow(engine,source,mockPlanner,'marketing')
  await flow.prepare(started,sales)
  await flow.review(reviewer,started.eventId,accepted)
  const outcome={...facts,ref,lead,costJpy:trial?1700:1800,
    order:{...facts.order,...ref,offerId:trial?id(757):facts.order.offerId},
    link:{...facts.link,lead_id:lead.leadId,client_id:lead.clientId,deal_id:ref.dealId,
      agreement_id:ref.agreementId,term_revision:null,referral_check:null},
    allocations:[],...referralRecord({kind:'none',evidenceId:trial?id(758):id(759),lead,ref})}
  const costs=campaignCosts(outcome,{...conditions,agreementId:ref.agreementId})
  const receipt:CampaignReceipt={flow,owner:sales,requestId:started.eventId,ref,costs:{revision:costs.revision,read(){
    expenses++
    return {...costs.read(),job,day:'2027-01-05',expenses:[{id:trial?2:1,basis:'additional',jpy:120}]}
  }}}
  return {live,engine,receipt,original:{source,policy:pilot},store,expires:Date.parse(live.record.guide.validUntil),
    reads:()=>expenses,stop:()=>{cancelled=true}}
}

async function pair(){
  const left=await campaign(false),right=await campaign(true)
  const choice={option:'baseline',baseline:left.receipt.requestId,trial:right.receipt.requestId,
    revision:1,purpose:'CREATE',brandVersion:left.live.record.brandVersion,use:'internal-text',
    basis:left.live.record.guide.basis,validUntil:left.live.record.guide.validUntil,
    sku:paperCup.sku,specRevision:paperCup.specRevision,action:'brief'} as const satisfies CreativeChoice
  const read=(input:CreativeChoice|null=choice,actor=director)=>
    readCreativeTask(actor,left.receipt,right.receipt,input,left.original)
  return {left,right,choice,read}
}

test('制作 | 観測差の大小で選ばない。担当者の指定版だけを社内原稿用に照合し、差戻しは集客へ',async()=>{
  const {left,right,read,choice}=await pair()
  const before=structuredClone(left.store)
  const summary={...limits,option:'baseline',revision:1,purpose:'CREATE',capacityMl:350,
    brandVersion:choice.brandVersion,specRevision:paperCup.specRevision,use:'internal-text',
    validUntil:left.live.record.guide.validUntil,rightsBasisMatched:true,review:'recommend'}
  assert.deepEqual(await read(),{...summary,state:'brief',next:'writer'})
  assert.deepEqual([left.reads(),right.reads()],[1,1])
  assert.deepEqual(await read({...choice,action:'return',reason:'brand'}),
    {...summary,state:'returned',next:'marketing',reason:'brand'})
  assert.deepEqual(await readCreativeTask(director,left.receipt,right.receipt,
    {...choice,option:'trial'},right.original),{...summary,option:'trial',state:'brief',next:'writer'})
  assert.deepEqual(left.store,before)
  for(const c of [left,right])assert.deepEqual([c.engine.history.length,c.engine.units,c.receipt.flow.reviews.length],[1,2,1])
})

test('制作 | 担当外・選択なし・別の受付や版・別用途・規格・権利原本の欠落では制作指示なし',async()=>{
  const {left,right,choice,read}=await pair()
  let reads=0
  const reader=left.original.source
  const original={source:{...reader,current:async()=>{reads++;return reader.current()}},policy:pilot}
  for(const actor of [sales,reviewer])assert.deepEqual(
    await readCreativeTask(actor,left.receipt,right.receipt,choice,original),held)
  assert.equal(reads,0)
  assert.deepEqual(await read(null),held)
  for(const change of [{revision:2},{purpose:'MANAGE' as const},{brandVersion:'旧版'},{sku:'other'},
    {specRevision:id(760)},{baseline:choice.trial},{option:'trial' as const},{basis:''},
    {basis:'別の許諾資料'},{validUntil:'2027-02-02T00:00:00Z'}])
    assert.deepEqual(await read({...choice,...change}),held)
  for(const missing of [null,{...original,source:{...reader,archive:null}},right.original,
    {...original,policy:{...pilot,evaluation:'別の審査基準'}}])
    assert.deepEqual(await readCreativeTask(director,left.receipt,right.receipt,choice,missing),held)
})

test('制作 | 期限直前は確認可能。両施策の停止・審査取消・権利失効・同版の差替えは保留',async()=>{
  for(const change of ['停止','比較先の取消','独立審査','期限','権利','同版の差替え','読取中の撤回','選択変更']){
    const {left,right,choice,read}=await pair()
    if(change==='停止')left.live.decision='stopped'
    if(change==='比較先の取消')right.stop()
    if(change==='独立審査'){
      assert.ok(left.store.row?.assessment)
      left.store.row={...left.store.row,assessment:{...left.store.row.assessment,decision:'hold'}}
    }
    if(change==='権利')left.live.record={...left.live.record,campaignApproved:false}
    if(change==='同版の差替え')left.live.record={...left.live.record,guide:{...left.live.record.guide,basis:'別資料'}}
    if(change==='期限'){
      // Keep the campaign day fixed. Only the separate source's clock reaches expiry.
      const source=left.original.source
      let at=left.expires-1
      const original={source:{...source,now:()=>at},policy:pilot}
      const check=()=>readCreativeTask(director,left.receipt,right.receipt,choice,original)
      assert.equal((await check()).state,'brief')
      at++
      assert.deepEqual(await check(),held)
      continue
    }
    if(change==='読取中の撤回'||change==='選択変更'){
      const reader=left.original.source
      const original={source:{...reader,current:async()=>{
        if(change==='選択変更')Object.assign(choice,{option:'trial'})
        else right.stop()
        return reader.current()
      }},policy:pilot}
      assert.deepEqual(await readCreativeTask(director,left.receipt,right.receipt,choice,original),held)
    }else assert.deepEqual(await read(),held,change)
  }
})
