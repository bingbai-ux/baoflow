import assert from 'node:assert/strict'
import test from 'node:test'
import { compareCampaignResults, type CampaignReceipt } from '../src/lib/growth/marketing'
import { jobFor } from '../src/lib/growth/sales'
import type { Outcome } from '../src/lib/growth/outcome'
import { accepted, alternateIdentity, campaignCosts, conditions, director, event, facts, id,
  marketingExercise, referralRecord, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'

type Reading=ReturnType<CampaignReceipt['costs']['read']>
const held={state:'hold',canContact:false,canOrder:false,proposalJpy:null}

async function approved(trial:boolean){
  const {flow,source,engine}=marketingExercise()
  const lead=trial?{leadId:id(720),clientId:id(721),contactId:id(722),version:1}:event.lead
  const ref=trial?{clientId:lead.clientId,dealId:id(723),agreementId:id(724),seq:1}:facts.ref
  const started={...event,eventId:trial?id(725):event.eventId,sourceId:lead.leadId,lead}
  const job=jobFor(started,sales)
  if(trial){
    source.record={...source.record,ref:lead,identity:alternateIdentity(lead.clientId),
      evidence:{...source.record.evidence,contact_id:lead.contactId,contact_tag:'d'.repeat(64)}}
    source.lease={...source.lease!,...job}
  }
  await flow.prepare(started,sales)
  source.complete()
  await flow.review(reviewer,started.eventId,accepted)
  const outcome:Outcome={...facts,ref,lead,costJpy:trial?1700:1800,
    order:{...facts.order,...ref,offerId:trial?id(726):facts.order.offerId},
    link:{...facts.link,client_id:lead.clientId,lead_id:lead.leadId,deal_id:ref.dealId,
      agreement_id:ref.agreementId,term_revision:null,referral_check:null},
    allocations:[],...referralRecord({kind:'none',evidenceId:trial?id(727):id(728),lead,ref})}
  const media=trial?110:100
  const terms={...conditions,agreementId:ref.agreementId,paidMediaJpy:media,
    comparison:{evidence:'集計前の入力値を使わない',baselineGrossJpy:100,trialGrossJpy:80000}}
  const store=campaignCosts(outcome,terms)
  const start=trial?10:20
  let reads=0
  const expenses=[{id:start,basis:'inGross',jpy:25},{id:start+1,basis:'additional',jpy:media},
    {id:start+2,basis:'additional',jpy:20}] as const
  const costs={revision:store.revision,read():Reading{
    reads++
    return {...store.read(),job,day:'2027-01-05',expenses}
  }}
  const receipt={flow,owner:sales,requestId:started.eventId,ref,costs}
  return {receipt,source,engine,terms,store,reads:()=>reads}
}
function change(input:CampaignReceipt,alter:(reading:Reading)=>Reading):CampaignReceipt{
  return {...input,costs:{revision:input.costs.revision,read:()=>alter(input.costs.read())}}
}

test('集客 | 2件の承認済み実績の差だけ。費用内数を引き直さず、入力した比較値・顧客情報や予算案を出さない',async()=>{
  const left=await approved(false),right=await approved(true)
  const observed=await compareCampaignResults(director,left.receipt,right.receipt)
  assert.deepEqual(observed,{...held,state:'observed',day:'2027-01-05',
    baseline:{grossProfitJpy:733,acquisitionJpy:120,contributionJpy:613},
    trial:{grossProfitJpy:833,acquisitionJpy:130,contributionJpy:703},
    grossDifferenceJpy:100,contributionDifferenceJpy:90})
  for(const run of [left,right]){
    assert.equal(run.reads(),1)
    assert.equal(run.engine.history.length,1)
    assert.equal(run.receipt.flow.reviews.length,1)
  }
  const zero=change(right.receipt,r=>({...r,facts:{...r.facts,costJpy:2533},expenses:[],
    conditions:{...r.conditions,paidMediaJpy:0,modelJpy:0}}))
  const known=await compareCampaignResults(director,left.receipt,zero)
  assert.equal(known.state,'observed')
  assert.deepEqual(known.trial,{grossProfitJpy:0,acquisitionJpy:0,contributionJpy:0})
  assert.equal(known.contributionDifferenceJpy,-613)
})

test('集客 | 管理者以外と別担当、同じ受付・受注、別施策からの付替えを拒否',async()=>{
  const a=await approved(false),b=await approved(true)
  const left=a.receipt,right=b.receipt
  assert.deepEqual(await compareCampaignResults(sales,left,right),held)
  assert.deepEqual(await compareCampaignResults(director,left,left),held)
  assert.deepEqual(await compareCampaignResults(director,left,{...right,ref:left.ref}),held)
  assert.deepEqual([a.reads(),b.reads()],[0,0])
  assert.deepEqual(await compareCampaignResults(reviewer,left,right),held)
  assert.deepEqual(await compareCampaignResults(director,left,{...right,owner:reviewer}),held)
  for(const alter of [
    r=>({...r,job:{...r.job,request_id:left.requestId}}),r=>({...r,job:{...r.job,revision:2}}),
    r=>({...r,day:'2027-01-04'}),r=>({...r,facts:{...r.facts,ref:left.ref}}),
    r=>({...r,conditions:{...r.conditions,agreementId:left.ref.agreementId}}),
    r=>({...r,facts:{...r.facts,order:{...r.facts.order,seq:2}}}),
  ] satisfies Array<(r:Reading)=>Reading>)assert.deepEqual(await compareCampaignResults(director,left,change(right,alter)),held)
})

test('集客 | 当事者の取消・未計上、原価・集客費・紹介の欠落、費用原本の重複・差額は数値を返さない',async()=>{
  const {receipt:left}=await approved(false),{receipt:right}=await approved(true)
  const check=async(alter:(r:Reading)=>Reading)=>assert.deepEqual(await compareCampaignResults(director,left,change(right,alter)),held)
  for(const update of [{state:'cancelled' as const,bookedJpy:null},{state:'open' as const,bookedJpy:null},
    {costJpy:null},{returnedNetJpy:1},{referralAuthority:undefined},{wonOn:'2027-01-06'}])
    await check(r=>({...r,facts:{...r.facts,...update}}))
  for(const update of [{paidMediaJpy:null},{modelJpy:null},{paidMediaJpy:0}])
    await check(r=>({...r,conditions:{...r.conditions,...update}}))
  for(const expenses of [null,[],[{id:11,basis:'additional',jpy:null}],
    [{id:11,basis:'additional',jpy:110},{id:11,basis:'additional',jpy:20}],
    [{id:21,basis:'additional',jpy:130}]] as const)await check(r=>({...r,expenses}))
})

for(const changeDuring of ['停止','許諾不明','窓口での停止','原稿受付差替え','集客許可取消','費用改訂と復元','原本の中断'] as const)
  test('集客 | 先に確認した側の'+changeDuring+'を相手側の照合中に検出。再生成・再集計なし',async()=>{
    const a=await approved(false),b=await approved(true)
    const second=change(b.receipt,r=>{
      if(changeDuring==='停止')a.source.decision='stopped'
      if(changeDuring==='許諾不明')a.source.decision='unknown'
      // The local snapshot is unchanged. Check the actual permission and
      // completed job again after reading the other campaign's costs.
      if(changeDuring==='窓口での停止')a.source.growth=async()=> 'stopped' as const
      if(changeDuring==='原稿受付差替え')a.source.lease={...a.source.lease!,result_id:id(951)}
      if(changeDuring==='集客許可取消')a.source.record={...a.source.record,campaignApproved:false}
      if(changeDuring==='費用改訂と復元'){
        a.store.replace({...a.terms,paidMediaJpy:900})
        a.store.replace(a.terms)
      }
      if(changeDuring==='原本の中断')throw Error('非公開の計測診断')
      return r
    })
    assert.deepEqual(await compareCampaignResults(director,a.receipt,second),held)
    assert.deepEqual([a.reads(),b.reads(),a.engine.history.length,b.engine.history.length],[1,1,1,1])
  })
