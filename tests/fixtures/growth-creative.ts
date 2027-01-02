import assert from 'node:assert/strict'
import { bindingRecord, type GrowthArchive, type Saved } from '../../src/lib/growth/archive'
import type { CreativeApprovalReader, Placement } from '../../src/lib/growth/creative-approval'
import { AgentExercise } from '../../src/lib/growth/engine'
import { readCreativeTask, type CampaignReceipt, type CreativeChoice } from '../../src/lib/growth/marketing'
import { jobFor, SalesFlow, type SalesSource } from '../../src/lib/growth/sales'
import { dateInJapan } from '../../src/lib/leads/lead'
import { accepted, alternateIdentity, campaignCosts, conditions, director, event, facts, id,
  mockPlanner, MockSales, pilot, referralRecord, reviewer } from './growth'
import { paperCup, sales } from './standard-cup'

type ReadAuthority=NonNullable<CreativeApprovalReader['authority']>
type Appointment=NonNullable<Awaited<ReturnType<ReadAuthority>>>
// Synthetic issuer, captured once outside the approval and placement readers.
export function advertisingDuty(original:Placement & Pick<Appointment,'subject'|'appointmentId'|
  'appointmentRevision'|'approvedAt'|'fromMs'|'untilMs'>,now:()=>number|Promise<number>){
  const retained=structuredClone(original),stop=new AbortController()
  const authority:ReadAuthority=async(actor,deal,campaign)=>{
    assert.deepEqual([actor,deal,campaign],[director,retained.subject.dealId,retained.subject.campaignId])
    return {...structuredClone(retained),actor:{...director},use:'advertising',action:'approve',decision:'allowed',
      direct:true,complete:true,checkedMs:await now(),withdrawnMs:null,invalidated:stop.signal}
  }
  return {authority,stop}
}

// Existing G05 draft, independent review and measured order. The archive is
// an in-memory stand-in for the same receipt, not an additional choice ledger.
async function campaign(trial:boolean,at?:number){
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
  // The fixed examples keep their original date. The isolated integration
  // anchors its synthetic comparisons and grants to its own database clock.
  if(at!==undefined){
    live.now=()=>at
    started.occurredAt=new Date(at).toISOString()
    live.record={...live.record,evidence:{...live.record.evidence,acquired_on:dateInJapan(new Date(at))},
      guide:{...live.record.guide,validUntil:new Date(at+86400000).toISOString()}}
    live.lease={...live.lease!,lease_until:new Date(at+300000).toISOString()}
  }
  const {source,store,stop}=archiveFor(live)
  const engine=new AgentExercise(pilot)
  const flow=new SalesFlow(engine,source,mockPlanner,'marketing')
  await flow.prepare(started,sales)
  await flow.review(reviewer,started.eventId,accepted)
  let expenses=0
  const costs=measured(lead,ref,trial?2:1,dateInJapan(new Date(live.now())))
  const receipt:CampaignReceipt={flow,owner:sales,requestId:started.eventId,ref,costs:{revision:costs.revision,read(){
    expenses++
    return {...costs.read(),job}
  }}}
  return {live,engine,receipt,original:{source,policy:pilot},store,expires:Date.parse(live.record.guide.validUntil),
    reads:()=>expenses,stop}
}

export function archiveFor(live:MockSales){
  let binding='',cancelled=false
  const at=live.now()
  const store:{row:Saved|null}={row:null}
  const archive:GrowthArchive={
    async reserve(entry){binding=bindingRecord(entry)},
    async finish({attempt,prior},draft){
      live.complete()
      store.row={attempt,draft,assessment:null,prior,previous:prior?.requestId??null,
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
  return {source,archive,store,stop:()=>{cancelled=true}}
}

export function measured(lead:typeof event.lead,ref:CampaignReceipt['ref'],index:number,day=facts.wonOn){
  const outcome={...facts,ref,lead,wonOn:day,costJpy:index===2?1700:1800,
    order:{...facts.order,...ref,offerId:index===1?facts.order.offerId:index===2?id(757):id(763)},
    link:{...facts.link,lead_id:lead.leadId,lead_version:lead.version,client_id:lead.clientId,deal_id:ref.dealId,
      agreement_id:ref.agreementId,term_revision:null,referral_check:null},
    allocations:[],...referralRecord({kind:'none',evidenceId:index===1?id(759):index===2?id(758):id(764),lead,ref})}
  const costs=campaignCosts(outcome,{...conditions,agreementId:ref.agreementId})
  return {revision:costs.revision,read:()=>({...costs.read(),day,
    expenses:[{id:index,basis:'additional' as const,jpy:120}]})}
}

export async function pair(at?:number){
  const left=await campaign(false,at),right=await campaign(true,at)
  const choice={option:'baseline',baseline:left.receipt.requestId,trial:right.receipt.requestId,
    revision:1,purpose:'CREATE',brandVersion:left.live.record.brandVersion,use:'internal-text',
    basis:left.live.record.guide.basis,validUntil:left.live.record.guide.validUntil,
    sku:paperCup.sku,specRevision:paperCup.specRevision,action:'brief'} as const satisfies CreativeChoice
  const read=(input:CreativeChoice|null=choice,actor=director)=>
    readCreativeTask(actor,left.receipt,right.receipt,input,left.original)
  return {left,right,choice,read}
}
