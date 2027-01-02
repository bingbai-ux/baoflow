import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StaffScope } from '../src/lib/contracts/work'
import type { CompanyResearch } from '../src/lib/growth/account'
import type { DraftInput } from '../src/lib/growth/sales'
import { accepted, account, event, exercise, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { lead, paperCup, sales } from './fixtures/standard-cup'

const document=(n:number)=>({
  id:id(n),kind:'synthetic',revision:1,checkedOn:'2027-01-04',
  access:'permitted',clearanceId:id(n+10),purpose:'internal-sales',stopped:false,
  clientId:account.clientId,corporationNumber:account.corporationNumber,
  sku:paperCup.sku,specRevision:paperCup.specRevision,unit:'個',
} as const)
function research(trigger:CompanyResearch['signal']['trigger']='new-product'){
  const signal={...document(730),trigger,access:'public' as const}
  const annual={...document(731),units:12000}
  const reference={...document(732),units:100,netJpy:2533}
  const cleared=structuredClone([signal,annual,reference])
  return {directory:[{...account,aliases:['つばめスタンド']}],signal,annual,reference,cleared}
}

function trial(trigger:CompanyResearch['signal']['trigger']='new-product'){
  const seen:DraftInput[]=[]
  const {flow,source,engine}=exercise(pilot,{...mockPlanner,async generate(input,signal){
    seen.push(input)
    return mockPlanner.generate(input,signal)
  }})
  source.company=research(trigger)
  source.record={...source.record,signal:trigger,segment:{...source.record.segment,
    annualSpendJpy:88000,potentialJpy:1,ordered:'self'}}
  return {flow,source,engine,seen}
}

test('企業資料 → 税別見込み → 新商品の社内原稿 → 独立審査。実績・価格・セルフ経路を変えない',async()=>{
  const {flow,source,engine,seen}=trial()
  const before=structuredClone(source.record.segment)
  const brief=await flow.inspectCompany(event,sales)
  assert.deepEqual(brief.segment,{annualSpendJpy:88000,potentialJpy:303960,ordered:'self'})
  assert.equal(brief.signal.access,'public')
  assert.equal(brief.reference?.access,'permitted')
  assert.deepEqual(brief.annual,research().annual)
  assert.doesNotMatch(JSON.stringify(brief),/contact|directory|つばめ|@/)
  assert.equal(engine.units,0)
  const draft=await flow.prepare(event,sales)
  assert.match(draft.text,/新商品/)
  assert.doesNotMatch(draft.text,/303960|88000|2533|つばめ|@|円/)
  assert.deepEqual(seen,[{product:'cup',capacityMl:350,signal:'new-product'}])
  source.complete()
  await assert.rejects(flow.handoff(sales,draft.requestId),/独立審査/)
  await flow.review(reviewer,draft.requestId,accepted)
  assert.deepEqual(await flow.handoff(sales,draft.requestId),lead)
  assert.deepEqual(source.record.segment,before)
  assert.deepEqual(source.product,paperCup)
  assert.equal(draft.score,null)
  assert.equal(engine.units,2)
})

test('出店・刷新・新商品の根拠を取り違えない',async()=>{
  for(const trigger of ['opening','rebrand','new-product'] as const){
    const {flow,source}=trial(trigger)
    assert.equal((await flow.inspectCompany(event,sales)).signal.trigger,trigger)
    source.company=research(trigger==='opening'?'rebrand':'opening')
    await assert.rejects(flow.prepare(event,sales),/きっかけ/)
  }
})

test('年必要数・参考価格の欠落や円未満を0円と見なさず、実績不明時も見込みとは別に扱う',async()=>{
  const {flow,source}=trial()
  const r=research()
  for(const data of [{annual:null},{reference:null},{annual:null,reference:null}]){
    source.company={...r,...data}
    const {segment}=await flow.inspectCompany(event,sales)
    assert.deepEqual(segment,{annualSpendJpy:88000,potentialJpy:null,ordered:'self'})
  }
  source.record={...source.record,segment:{...source.record.segment,annualSpendJpy:null}}
  for(const units of [1,12000,Number.MAX_SAFE_INTEGER]){
    const annual={...r.annual,units}
    source.company={...r,annual,cleared:[r.signal,structuredClone(annual),r.reference]}
    const {segment}=await flow.inspectCompany(event,sales)
    assert.deepEqual(segment,{annualSpendJpy:null,potentialJpy:units===12000?303960:null,ordered:'self'})
  }
})

test('別名のみ・重複法人・別会社の資料・新商品資料なしは原稿作成前に保留する',async()=>{
  const {flow,source,engine}=trial()
  const r=research()
  const other={...account,name:'別法人',clientId:id(977),corporationNumber:'0000000000988'}
  const annual={...r.annual,clientId:other.clientId,corporationNumber:other.corporationNumber}
  for(const company of [null,{...r,directory:[{...account,name:'別名',aliases:[account.name]}]},
    {...r,directory:[account,{...other,name:account.name}]},
    {...r,directory:[account,{...other,corporationNumber:account.corporationNumber}]},
    {...r,annual,cleared:[r.signal,structuredClone(annual),r.reference]}]){
    source.company=company
    await assert.rejects(flow.prepare(event,sales),/照合/)
  }
  assert.equal(engine.history.length,0)
})

test('公開確認や許諾の欠落・利用停止・日付不正・別用途・資料外の項目を認めない',async()=>{
  const {source,flow,engine}=trial()
  const r=research()
  for(const change of [{id:''},{clearanceId:''},{access:'unknown'},{stopped:true},{purpose:'marketing'},
    {revision:0},{checkedOn:'2026-02-30'},{checkedOn:'2027-01-06'},{unit:'箱'},
    {sku:'other'},{specRevision:id(982)},{kind:'live'},{contact:'入力禁止の合成項目'},{units:0},{netJpy:-1}]){
    const reference={...r.reference,...change}
    source.company={...r,reference,cleared:[r.signal,r.annual,structuredClone(reference)]} as CompanyResearch
    await assert.rejects(flow.inspectCompany(event,sales),/照合|許諾/)
    await assert.rejects(flow.prepare(event,sales),/照合|許諾/)
  }
  for(const cleared of [[],[...r.cleared,r.signal],[...r.cleared,{...r.signal,revision:2}]]){
    source.company={...r,cleared}
    await assert.rejects(flow.prepare(event,sales),/企業資料/)
  }
  assert.equal(engine.units,0)
})

test('公開情報だけで営業許諾を補わず、担当外・紹介元・集客には企業資料を渡さない',async()=>{
  const {flow,source}=trial()
  let reads=0
  source.research=()=>{reads++;return source.company}
  const partner={role:'partner',actorId:sales.actorId} as unknown as StaffScope
  for(const scope of [reviewer,partner,{...sales,actorId:id(997)}]){
    await assert.rejects(flow.inspectCompany(event,scope),/担当/)
  }
  source.decision='stopped'
  await assert.rejects(flow.inspectCompany(event,sales),/保留/)
  await assert.rejects(flow.prepare(event,sales),/保留/)
  const campaign=exercise(pilot,mockPlanner,'marketing')
  campaign.source.record=source.record
  campaign.source.research=source.research
  await assert.rejects(campaign.flow.inspectCompany(event,sales),/営業担当/)
  await assert.rejects(campaign.flow.prepare(event,sales),/社内営業/)
  assert.equal(reads,0)
})

test('独立審査後の資料差替え・改訂・撤回・配信停止は元に戻しても旧原稿を渡さない',async()=>{
  for(const change of ['same-version','updated','stopped','withdrawn','contact']){
    const {flow,source,engine}=trial()
    const draft=await flow.prepare(event,sales)
    source.complete()
    await flow.review(reviewer,draft.requestId,accepted)
    const r=research()
    const annual={...r.annual,units:10000,revision:change==='updated'?2:1,stopped:change==='stopped'}
    if(change==='contact')source.decision='stopped'
    else if(change==='withdrawn')source.company={...r,cleared:[]}
    else source.company={...r,annual,cleared:change==='same-version'?r.cleared:[r.signal,structuredClone(annual),r.reference]}
    await assert.rejects(flow.handoff(sales,draft.requestId),/保留|照合/,change)
    source.decision='allowed'
    source.company=r
    await assert.rejects(flow.handoff(sales,draft.requestId),/保留/,change)
    assert.equal(engine.units,2)
  }
})
