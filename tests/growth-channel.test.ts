import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readChannelSeries, type ChannelCase } from '../src/lib/growth/channel'
import { ReferralAuthority, type Outcome, type ReferralReview } from '../src/lib/growth/outcome'
import type { Channel, Source, Term } from '../src/lib/leads/lead'
import { buyer, lead as originalLead, paperCup, sales } from './fixtures/standard-cup'
import { facts, id, reviewer } from './fixtures/growth'

const day='2027-03-01'
const lead={...originalLead,version:7}
const product={sku:paperCup.sku,specRevision:paperCup.specRevision}
const repeat={...facts.ref,dealId:id(101),agreementId:id(102)}
const target=(dealId:string)=>({lead,requestId:id(103),dealId,evidenceVersion:1})
const enquiry:ChannelCase={target:{...target(id(104)),lead:{...lead,leadId:id(105)},requestId:id(106)},
  enquiryProduct:{sku:'DEMO-CUP-400',specRevision:id(107)},
  purchase:null,outcome:null,recipient:null}

// Two alternative synthetic terms, never a rate or contract recommendation.
function sample(coverage:Term['coverage']='first'){
  const active=new Set<string>()
  const term={...facts.allocations[0].term,coverage}
  const original=facts.allocations[0]
  function order(first:boolean,returnedNetJpy=0){
    const ref=first?facts.ref:repeat
    const wonOn=first?facts.wonOn:'2027-02-01'
    const evidenceId=id(first?110:111),confirmationId=id(first?112:113)
    const allocation={...original,term,confirmationId}
    const entry={partnerId:original.partnerId,actorId:original.actorId,contractId:original.contractId,
      eligibleJpy:original.eligibleJpy,term,confirmationId}
    const review:ReferralReview={kind:'allocated',reviewerId:reviewer.actorId,evidenceId,
      ref,lead,wonOn,first,returnedNetJpy,freightNetJpy:0,entries:[entry]}
    const selected=first||coverage==='including_repeats'
    active.add(evidenceId)
    const authority=new ReferralAuthority(review,()=>review,{
      assigned:()=>({ref,lead,evidenceId,confirmationId,reviewerId:reviewer.actorId,
        active:active.has(evidenceId),termRevision:term.revision}),
      current:()=>reviewer,
    })
    const outcome:Outcome={...facts,lead,ref,first,wonOn,returnedNetJpy,bookedJpy:2533-returnedNetJpy,
      order:{...facts.order,...ref,offerId:first?facts.order.offerId:id(114)},
      link:{...facts.link,lead_version:lead.version,deal_id:ref.dealId,agreement_id:ref.agreementId,referral_check:selected?'verify':'first'},
      allocations:selected?[allocation]:[],referralReview:selected?review:undefined,
      referralAuthority:selected?authority:undefined}
    return {target:target(ref.dealId),outcome,purchase:{ref,buyer,product,from:first?null:facts.ref},
      recipient:{role:'partner' as const,actorId:original.actorId,partnerId:original.partnerId,
        contractId:original.contractId}} satisfies ChannelCase
  }
  const initial=order(true),next=order(false)
  const control={assigned:true,permission:'allowed',cancelled:false,route:'self' as Channel,source:'referral' as Source,
    changed:false,routeReads:0,agreement:repeat.agreementId}
  // Only read projections. No PGlite, grants, live partner or real ledger.
  const db={async query<T>(sql:string,args:(string|number)[]){
    const fields=sql.includes('as "intakeOn"')
    const deal=args[fields?3:0]
    if(!control.assigned||args[fields?0:1]!==sales.actorId)return {rows:[]}
    const current=deal===facts.ref.dealId?initial:deal===repeat.dealId?next:null
    assert.ok(current||deal===enquiry.target.dealId)
    const source=current?control.source:'web'
    const {permission}=control
    const sale=current?.outcome
    if(fields)return {rows:[{owner:sales.actorId,intakeOwner:sales.actorId,evidenceVersion:1,permission,
      recordedAt:'2027-01-04T00:00:00Z',intakeOn:'2027-01-04',agreed:!!sale,
      agreementId:current===next?control.agreement:sale?.ref.agreementId??null,seq:sale?.ref.seq??null,
      wonOn:sale?.wonOn??null} as T]}
    if(sql.includes('select l.source,ld.channel')){
      assert.ok(sql.includes('p.id=auth.uid()')&&sql.includes('l.version=$4'))
      assert.deepEqual(args.slice(2),[current?lead.leadId:enquiry.target.lead.leadId,lead.version,lead.clientId,lead.contactId])
      control.routeReads++
      const channel=control.changed&&control.routeReads>3?'unknown':current===next?control.route:'assisted'
      return {rows:[{source,channel} as T]}
    }
    assert.ok(sql.includes('sales_referral_terms')&&sale)
    const withdrawn=control.cancelled&&current===next
    return {rows:[{marker:'synthetic',source,permission,version:lead.version,evidenceVersion:1,latest:1,
      retired:false,agreed:true,missing:false,basis:true,termAuthor:id(120),candidateAuthor:id(121),
      selected:withdrawn?null:1,lastRevision:1,lastAction:withdrawn?'cancel_candidate':'candidate',
      check:withdrawn?null:sale.link.referral_check,coverage:withdrawn?null:coverage,
      attribution:{...lead,...sale.ref,wonOn:sale.wonOn,term,latestHash:'synthetic'},
      ...(args.length===3?{reviewerActive:args[2]===reviewer.actorId}:{})} as T]}
  }}
  const read=(cases:ChannelCase[]=[initial,next,enquiry],acquired:Outcome['ref']|null=facts.ref)=>
    readChannelSeries(db,sales,day,acquired,cases)
  return {initial,next,read,db,control,active}
}

test('紹介獲得、同じ規格の本人再注文と別商品相談。合成の初回限定と継続を分離',async()=>{
  for(const coverage of ['first','including_repeats'] as const){
    const {initial,next,read}=sample(coverage)
    const before=JSON.stringify([initial,next,enquiry])
    const result=await read()
    assert.deepEqual(result,{acquired:'referral',orders:[
      {state:'recognized',channel:'assisted',bookedJpy:2533,reward:'candidate'},
      {state:'recognized',channel:'self',bookedJpy:2533,reward:coverage==='first'?'unknown':'candidate'},
      {state:'enquiry',product:'different',channel:'unknown',bookedJpy:null,reward:'unknown'},
    ],recognized:2,bookedJpy:5066,selfJpy:2533,canPay:false})
    assert.deepEqual(await read(),result)
    assert.equal(JSON.stringify([initial,next,enquiry]),before)
  }
})

test('部分取消は訂正後の売上を一度だけ含め、旧審査から報酬を推定しない。全取消も区別',async()=>{
  const {initial,next,read}=sample('including_repeats')
  assert.equal((await read()).orders[1].reward,'candidate')
  const adjusted={...next,outcome:{...next.outcome,returnedNetJpy:100,bookedJpy:2433}}
  const after=await read([adjusted,enquiry,initial])
  assert.deepEqual([after.acquired,after.bookedJpy,after.selfJpy,after.orders[0].reward],['referral',4966,2433,'unknown'])
  await assert.rejects(read([initial,next,adjusted]))
  const cancelled=await read([initial,{...next,outcome:{...next.outcome,state:'cancelled',bookedJpy:null}}])
  assert.deepEqual([cancelled.bookedJpy,cancelled.selfJpy,cancelled.orders[1].reward],[2533,0,'cancelled'])
})

test('報酬の取消、審査割当の失効、受取人違いはセルフ売上と独立。旧割当で復活しない',async()=>{
  const {initial,next,control,active,read}=sample('including_repeats')
  control.cancelled=true
  assert.equal((await read()).orders[1].reward,'unknown')
  control.cancelled=false
  const wrong={...next,recipient:{...next.recipient,actorId:id(180)}}
  assert.equal((await read([initial,wrong])).orders[1].reward,'unknown')
  active.delete(id(111))
  assert.equal((await read()).orders[1].reward,'unknown')
  active.add(id(111))
  const result=await read()
  assert.equal(result.orders[1].reward,'unknown')
  assert.equal(result.selfJpy,2533)
})

test('同額の別案件・他人・別法人・規格違い・購入証拠なしはセルフと断定しない',async()=>{
  const {initial,next,read,control}=sample()
  const line=next.purchase
  for(const purchase of [null,{...line,buyer:{...buyer,actorId:id(191)}},{...line,buyer:{...buyer,clientId:id(192)}},
    {...line,ref:facts.ref},{...line,from:{...facts.ref,seq:2}},{...line,product:{...product,sku:'other'}},
    {...line,product:{...product,specRevision:id(193)}}]){
    const result=await read([initial,{...next,purchase}])
    assert.deepEqual([result.bookedJpy,result.selfJpy,result.orders[1].channel],[5066,null,'unknown'])
  }
  control.source='agency'
  control.route='assisted'
  const changed=await read()
  assert.deepEqual([changed.acquired,changed.selfJpy],['agency',0])
  assert.equal((await read([initial,next],null)).acquired,'unknown')
  const open=await read([enquiry],null)
  assert.deepEqual([open.recognized,open.bookedJpy,open.selfJpy],[0,null,null])
  const changedSpec=await read([initial,{...enquiry,enquiryProduct:{...product,specRevision:id(199)}}])
  assert.deepEqual(changedSpec.orders[1],{state:'enquiry',product:'unknown',channel:'unknown',bookedJpy:null,reward:'unknown'})
})

test('担当・法人・版・日付・原本の途中変更・重複は集計保留',async()=>{
  const {initial,next,read,db,control}=sample()
  await assert.rejects(read([initial,initial]))
  await assert.rejects(read([initial,{...next,target:{...next.target,lead:{...lead,clientId:id(192)}}}]))
  await assert.rejects(readChannelSeries(db,reviewer,day,facts.ref,[initial]))
  await assert.rejects(readChannelSeries(db,sales,'2027-01-05',facts.ref,[initial,next]))
  control.agreement=id(194)
  await assert.rejects(read())
  control.agreement=repeat.agreementId
  control.assigned=false
  await assert.rejects(read())
  control.assigned=true
  control.permission='stopped'
  await assert.rejects(read())
  control.permission='allowed'
  control.routeReads=0
  control.changed=true
  await assert.rejects(read())
})
