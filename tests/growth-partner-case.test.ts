import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { createCasePartner, type CasePartnerSource } from '../src/lib/growth/case-partner'
import { facts, id, reviewer } from './fixtures/growth'
import { buyer, lead, paperCup, sales } from './fixtures/standard-cup'

// In-memory owner, CRM, contract and payment sources only. The Supabase
// query builder has a local transport and cannot contact a provider.
function sample(){
  const scope=new AbortController(),approval=new AbortController(),payments=new AbortController()
  const control={owner:sales.actorId as string,role:'sales',permission:'allowed',reviewer:true,
    cancelled:false,missing:false,calls:0,afterRead:()=>{}}
  const product={sku:paperCup.sku,specRevision:paperCup.specRevision}
  const acquisition=facts.ref
  function instance(first:boolean){
    const ref=first?acquisition:{...acquisition,dealId:id(101),agreementId:id(102)}
    const target={lead:{...lead,version:8},dealId:ref.dealId,requestId:id(103),evidenceVersion:1}
    const wonOn=first?'2025-01-05':'2025-02-01'
    const evidenceId=first?id(130):id(131),candidateId=first?id(132):id(133)
    const assignment={ref,active:true,evidenceId,reviewerId:reviewer.actorId}
    const original={...facts.order,...ref,source:'record' as const,offerId:first?id(134):id(135)}
    const split=facts.allocations.map((a,i)=>({
      partnerId:a.partnerId,actorId:a.actorId,contractId:a.contractId,active:true,
      term:{...a.term,starts_on:'2025-01-01',ends_on:'2025-12-31',created_at:'2025-01-01T00:00:00Z',
        coverage:'including_repeats' as const,revision:i+1},termRevision:i+1,
      eligibleJpy:i?1000:first?1500:1400,
      ...(first&&!i?{}:{confirmationId:first?id(136):id(137+i)}),
    }))
    const contracts=split.map((a,i)=>({partnerId:a.partnerId,actorId:a.actorId,contractId:a.contractId,active:true,
      term:structuredClone(a.term),authorId:id(139+i),service:i?'closing' as const:'referral' as const}))
    const outcome={...facts,lead:target.lead,ref,order:structuredClone(original),wonOn,first,
      returnedNetJpy:first?0:100,bookedJpy:first?2533:2433,
      referralAuthority:undefined,referralReview:undefined,link:{...facts.link,lead_version:8,
        deal_id:ref.dealId,agreement_id:ref.agreementId},allocations:split.map((a,i)=>({...a,
        ...(first?{}:i?{scheduleId:id(142)}:{scheduleId:id(141),receiptId:id(143),recordedJpy:56})}))}
    const claim={target,outcome,purchase:{ref,buyer,product,from:first?null:acquisition},recipient:null,contracts,expenses:null}
    const review={ownerId:sales.actorId,revision:1,invalidated:approval.signal,target,ref,acquisition,wonOn,first,
      evidenceId,candidateId,assignment,reviewerId:reviewer.actorId,primaryContractId:id(12),
      returnedNetJpy:first?0:100,freightNetJpy:0,bookedJpy:first?2533:2433,entries:[
        {service:'referral' as const,amountJpy:first?null:56,allocation:structuredClone(split[0])},
        {service:'closing' as const,amountJpy:20,allocation:structuredClone(split[1])},
      ]}
    // Independent read of all recorded schedules and their outcomes, in a
    // different order. Only an explicit settled result can attest a receipt.
    const statement={ownerId:sales.actorId,revision:2,invalidated:payments.signal,ref,evidenceId,complete:true,
      schedules:first?[]:[
        {contractId:id(22),termRevision:2,partnerId:id(20),actorId:id(21),confirmationId:id(138),
          scheduleId:id(142),scheduledJpy:20,result:null},
        {contractId:id(12),termRevision:1,partnerId:id(10),actorId:id(11),confirmationId:id(137),
          scheduleId:id(141),scheduledJpy:56,result:{state:'settled' as const,receiptId:id(143),recordedJpy:56}},
      ]}
    return {claim,original,review,statement}
  }
  const initial=instance(true),repeat=instance(false)
  const get=(deal:string|number)=>deal===acquisition.dealId?initial:deal===repeat.original.dealId?repeat:null
  const db={async query<T>(sql:string,args:(string|number)[]){
    const fields=sql.includes('as "intakeOn"')
    const order=get(args[fields?3:0])
    if(args[fields?0:1]!==control.owner||!order)return {rows:[]}
    const {target,outcome,contracts}=order.claim
    const {wonOn,ref}=outcome
    const permission=control.permission
    if(fields)return {rows:[{intakeOn:'2025-01-02',recordedAt:'2025-01-02T00:00:00Z',permission,
      owner:control.owner,intakeOwner:sales.actorId,evidenceVersion:1,agreed:true,
      agreementId:ref.agreementId,seq:ref.seq,wonOn} as T]}
    if(sql.includes('as "requestId"'))return {rows:[target as T]}
    if(sql.includes('select l.source,ld.channel'))return {rows:[{source:'referral',channel:order===initial?'assisted':'self'} as T]}
    assert.ok(sql.includes('sales_referral_terms')&&sql.includes('auth.uid()'))
    const stopped=control.cancelled&&order===repeat
    return {rows:[{marker:'synthetic',permission,source:'referral',evidenceVersion:1,version:8,
      latest:1,retired:false,agreed:true,missing:false,basis:true,selected:stopped?null:1,
      coverage:stopped?null:'including_repeats',check:stopped?null:'verify',
      lastAction:stopped?'cancel_candidate':'candidate',lastRevision:1,candidateId:order===initial?id(132):id(133),
      termAuthor:id(139),candidateAuthor:sales.actorId,attribution:{...ref,...target.lead,wonOn,
        term:contracts[0].term,latestHash:'synthetic'},
      ...(args.length===3?{reviewerActive:control.reviewer&&args[2]===reviewer.actorId}:{})} as T]}
  }}
  const profile=createClient('http://localhost.invalid','synthetic',{auth:{persistSession:false,autoRefreshToken:false},
    global:{fetch:async input=>{
      const url=new URL(String(input))
      assert.equal(url.pathname,'/rest/v1/profiles')
      assert.equal(url.searchParams.get('id'),'eq.'+sales.actorId)
      return Response.json([{role:control.role}])
    }}})
  const source:CasePartnerSource={
    ownerDb:async actor=>actor===sales.actorId?db:null,
    agreement:async(actor,ref)=>actor.actorId===sales.actorId?get(ref.dealId)?.original??null:null,
    history:async()=>({acquisition,cases:[initial.claim,repeat.claim],invalidated:scope.signal}),
    review:async(_actor,target)=>get(target.dealId)?.review??null,
    payments:async(_actor,target)=>{
      control.calls++
      if(target.dealId===repeat.original.dealId){
        control.afterRead()
        if(control.missing)return null
      }
      return get(target.dealId)?.statement??null
    },
  }
  const read=createCasePartner(source,async()=>({actor:sales.actorId,db:profile}))
  return {control,initial,repeat,scope,approval,payments,run:()=>read(repeat.original.dealId)}
}

test('本人の一件から紹介獲得と再注文を照合。返品を一度だけ反映し、配分ごとに予定・結果を区別',async()=>{
  const d=sample()
  const before=JSON.stringify([d.initial,d.repeat])
  const result=await d.run()
  assert.equal(result.status,'observed')
  assert.deepEqual([result.acquired,result.bookedJpy,result.selfJpy,result.additionalJpy],['referral',4966,2433,null])
  assert.deepEqual(result.orders.map(o=>[o.selected,o.partialReturn,o.reward,o.shares]),[
    [false,false,'observed',[{service:'referral',stage:'candidate'},{service:'closing',stage:'confirmed'}]],
    [true,true,'observed',[{service:'referral',stage:'paid'},{service:'closing',stage:'scheduled'}]],
  ])
  assert.ok(!result.canPay&&!result.canContact&&!result.canOrder)
  assert.doesNotMatch(JSON.stringify(result),/0000-4000|合成契約|amountJpy|recordedJpy|receiptId|partnerId/)
  assert.deepEqual(await d.run(),result)
  assert.equal(JSON.stringify([d.initial,d.repeat]),before)
})

test('契約、再審査、配分、支払証跡の不一致を1社だけで確定しない。会計売上は保持',async()=>{
  const conditions:Record<string,(d:ReturnType<typeof sample>)=>void>={
    cancelled:d=>d.control.cancelled=true,reviewer:d=>d.control.reviewer=false,
    owner:d=>Object.assign(d.repeat.review,{ownerId:id(900)}),
    different:d=>Object.assign(d.repeat.statement,{ref:d.initial.original}),
    version:d=>d.repeat.statement.schedules[1].termRevision++,
    rate:d=>d.repeat.claim.contracts[1].term.rate_bps++,
    stale:d=>d.repeat.review.returnedNetJpy=0,
    withdrawn:d=>d.repeat.review.assignment.active=false,
    missing:d=>d.control.missing=true,incomplete:d=>d.repeat.statement.complete=false,
    duplicate:d=>d.repeat.statement.schedules.push(d.repeat.statement.schedules[1]),
    confirmation:d=>d.repeat.statement.schedules[1].confirmationId=id(901),
    schedule:d=>d.repeat.statement.schedules[0].scheduledJpy++,
    partner:d=>d.repeat.statement.schedules[1].partnerId=id(902),
    receipt:d=>d.repeat.statement.schedules[1].result!.recordedJpy++,
    pending:d=>Object.assign(d.repeat.statement.schedules[1],{result:{state:'pending'}}),
    failed:d=>Object.assign(d.repeat.statement.schedules[1],{result:{state:'failed'}}),
    changed:d=>d.control.afterRead=()=>{d.repeat.statement.revision++},
  }
  for(const [name,change] of Object.entries(conditions)){
    const d=sample()
    change(d)
    const result=await d.run()
    assert.equal(result.status,'observed',name)
    assert.deepEqual([result.bookedJpy,result.orders[1].reward,result.orders[1].shares,result.canPay],[4966,'unknown',null,false],name)
  }
})

test('担当外、役割や許諾の停止、他社混入、照合中の撤回は情報を返さない',async()=>{
  for(const flag of ['owner','role','permission','company','revision','payment','order']){
    const d=sample()
    if(flag==='owner')d.control.owner=id(903)
    if(flag==='role')d.control.role='client'
    if(flag==='permission')d.control.permission='stopped'
    if(flag==='company')Object.assign(d.initial.claim.target.lead,{clientId:id(904)})
    if(flag==='order')d.repeat.original.seq++
    if(flag==='revision')d.control.afterRead=()=>d.approval.abort()
    if(flag==='payment')d.control.afterRead=()=>d.payments.abort()
    const result=await d.run()
    assert.equal(result.status,'hold',flag)
    assert.ok(!('orders' in result)&&!('bookedJpy' in result))
    if(['owner','company','permission','order'].includes(flag))assert.equal(d.control.calls,0)
  }
})
