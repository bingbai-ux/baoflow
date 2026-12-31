import type { StaffScope, GrowthDecision, JobRequest, NextTask } from '../../src/lib/contracts/work'
import type { Term } from '../../src/lib/leads/lead'
import { AgentExercise, roleVersion, type DraftLease, type PilotPolicy, type ExerciseModel } from '../../src/lib/growth/engine'
import { discover, type Opportunity, type LeadEvent } from '../../src/lib/growth/lead'
import { SalesFlow, jobFor, type SalesSource, type DraftInput, type Review } from '../../src/lib/growth/sales'
import type { Conditions } from '../../src/lib/growth/director'
import { stableRecord } from '../../src/lib/growth/archive'
import type { CompanyResearch } from '../../src/lib/growth/account'
import { ReferralAuthority, type Outcome, type ReferralReview } from '../../src/lib/growth/outcome'
import { exerciseNow, lead, order100, paperCup, sales } from './standard-cup'

export const id = (n:number) => '20000000-0000-4000-8000-'+String(n).padStart(12,'0')
export const reviewer:StaffScope={actorId:id(1),role:'admin'}
export const pilot:PilotPolicy={version:'trial-2',roleVersion,model:'offline-1',prompt:'plan-1',knowledge:'cup-D1',
  evaluation:'review-1',maxCalls:2,maxUnits:8,unitsPerCall:4,timeoutMs:1000,disabled:false}

export const account={clientId:lead.clientId,name:'つばめ珈琲（検証用）',corporationNumber:'0000000000001'}
export function alternateIdentity(clientId:string){
  const other={clientId,name:'ことり茶房（検証用）',corporationNumber:'0000000000002'}
  return discover(other,[account,other])
}
export const event:LeadEvent={kind:'lead.review',eventId:id(2),sourceId:lead.leadId,revision:lead.version,
  occurredAt:'2027-01-04T03:00:00Z',lead}
export const task:NextTask={ownerId:sales.actorId,action:'次の出店に向けて提案を準備',
  reason:'開店準備の相談で紙カップのサイズに関するご質問がありました。',
  dueOn:'2027-01-06',since:event.occurredAt}
export const example:Opportunity={
  ref:lead,ownerId:sales.actorId,reviewerId:reviewer.actorId,evidenceVersion:1,authorizationRevision:1,
  identity:discover(account,[account]),
  guide:{version:'paper-demo-1',knowledge:pilot.knowledge,basis:'社内原稿の合成利用許諾 第1版',rights:'internal-text',
    tone:'plain',approved:true,uses:['sales','marketing'],audience:'CREATE',validUntil:'2027-02-01T00:00:00Z',
    sku:paperCup.sku,specRevision:paperCup.specRevision},
  campaignApproved:true,
  signal:'opening',brandVersion:'paper-demo-1',rightsCleared:true,active:true,approvedUse:true,doNotContact:false,
  evidence:{contact_id:lead.contactId,contact_tag:'c'.repeat(64),brand_id:null,address_id:null,acquired_on:'2027-01-04',
    provider:'相談フォーム（模擬）',basis:'出店準備についての相談と営業案内への同意',confidence:'verified',
    consent:'granted',purpose:'growth',restriction:null,stopped:false,resume_reason:null},
  segment:{annualSpendJpy:null,potentialJpy:null,industry:'カフェ',purpose:'CREATE',acquired:'partner',ordered:'assisted'},
  ratings:{potential:null,profit:null,fit:{points:90,reason:'紙カップの相談あり'},
    contact:{points:100,reason:'連絡許諾あり'},timing:{points:70,reason:'出店を準備中'}},
}
export const accepted:Review={decision:'recommend',note:'金額や日付を確約せず、数量と時期を確認する下書きです。',
  checks:{facts:true,terms:true,rights:true,brand:true,manufacturing:true},
  scores:{strategy:4,relevance:4,originality:3,clarity:5,action:5}}
export const mockPlanner:ExerciseModel<DraftInput>={
  kind:'synthetic',version:pilot.model,
  async generate(input){return {units:2,output:{topic:input.signal??input.purpose}}},
}

// A test double for reads, not a job system. The separate integration test uses #11 SQL.
export class MockSales implements SalesSource {
  readonly archive=null
  record=structuredClone(example)
  product=structuredClone(paperCup)
  company:CompanyResearch|null=null
  research(){return this.company}
  decision:GrowthDecision='allowed'
  lease:DraftLease|null={...jobFor(event,sales),status:'running',attempts:1,result_id:null,lease_until:'2027-01-05T00:05:00Z'}
  now(){return Date.parse(exerciseNow)}
  async growth(){return this.decision}
  authorizationStamp(){return stableRecord([this.record,this.product,this.decision,this.company])}
  async current(){return {record:structuredClone(this.record),product:structuredClone(this.product)}}
  async lookup(request:JobRequest){
    return this.lease?.request_id===request.request_id?{...this.lease}:null
  }
  revise(){
    this.record={...this.record,ref:corrected.lead}
    this.lease={...jobFor(corrected,sales),status:'running',attempts:1,result_id:null,lease_until:'2027-01-05T00:05:00Z'}
  }
  complete(){
    if(!this.lease||this.lease.status!=='running')throw Error('処理対象なし')
    this.lease={...this.lease,status:'done',lease_until:null,result_id:this.lease.request_id}
  }
}

export function exercise(policy=pilot,model=mockPlanner,assignment:'sales'|'marketing'='sales'){
  const source=new MockSales()
  const engine=new AgentExercise(policy)
  const flow=new SalesFlow(engine,source,model,assignment)
  return {source,engine,flow}
}

const term=(n:number,rate_bps:number)=>({
    partner:'検証用の紹介元 '+n,revision:1,coverage:'first',starts_on:'2027-01-01',ends_on:'2027-12-31',
    rate_bps,tax_basis:'excluding',freight_basis:'excluding',exclusions:'送料と返品',earned_when:'検収の記録',
    cancelled_when:'取消の照合',payment_terms:'要承認',evidence:'合成契約 '+n,created_at:'2027-01-01T00:00:00Z',
} as const)
const allocation=(n:number,eligibleJpy:number,rate_bps:number)=>({
  partnerId:id(n),actorId:id(n+1),contractId:id(n+2),active:true,eligibleJpy,termRevision:1,confirmationId:id(n+3),
  term:term(n,rate_bps),
} as const)
const {clientId,agreementId,dealId,seq}=order100
// Separate synthetic staff evidence, not derived from the live allocation list.
const referralReview={kind:'allocated',lead:{...lead},evidenceId:id(903),ref:{clientId,agreementId,dealId,seq},
  wonOn:'2027-01-05',first:true,returnedNetJpy:0,freightNetJpy:0,
  entries:[{partnerId:id(10),actorId:id(11),contractId:id(12),confirmationId:id(13),term:term(10,400),eligibleJpy:1500},
    {partnerId:id(20),actorId:id(21),contractId:id(22),confirmationId:id(23),term:term(20,200),eligibleJpy:1000}]} as const
// Simulate the independent approval store. Capture before exposing the working copy.
export function referralRecord(original:ReferralReview){
  const current=structuredClone(original)
  return {referralReview:structuredClone(original),referralAuthority:new ReferralAuthority(original,()=>current)}
}
export const facts:Outcome={lead,ref:{clientId,agreementId,dealId,seq},order:order100,wonOn:'2027-01-05',first:true,
  link:{deal_id:dealId,client_id:clientId,lead_id:lead.leadId,lead_version:lead.version,agreement_id:agreementId,seq,
    agreed:true,archived:false,mismatched:false,missing_evidence:false,term_revision:1,referral_check:'verify'},
  state:'recognized',bookedJpy:2533,costJpy:1800,returnedNetJpy:0,freightNetJpy:0,
  ...referralRecord(referralReview),allocations:[allocation(10,1500,400),allocation(20,1000,200)]}

export function marketingExercise(policy=pilot,model=mockPlanner){
  return exercise(policy,model,'marketing')
}

export const director:StaffScope={actorId:id(901),role:'admin'}
export const conditions:Conditions={
  directorId:director.actorId,agreementId,version:'trial-1',basis:'合成の受注と費用明細',
  paidMediaJpy:100,modelJpy:20,availableBudgetJpy:600,proposedJpy:300,
  capacity:true,onTime:true,cashAvailable:true,comparison:null,
}

// Only the store writes this counter. Reading the version never fetches
// costs or accesses the separate referral approval.
export function campaignCosts(facts:Outcome,initial:Conditions){
  const revision=(n:number,c:Conditions)=>({
    revision:n,conditions:structuredClone(c),controller:new AbortController(),
  })
  let current=revision(1,initial)
  return {
    revision:()=>current.revision,
    read:()=>({facts,revision:current.revision,conditions:structuredClone(current.conditions),
      invalidated:current.controller.signal}),
    replace(conditions:Conditions){
      const old=current
      current=revision(old.revision+1,conditions)
      old.controller.abort()
    },
  }
}

export const corrected:LeadEvent={...event,eventId:id(902),revision:2,lead:{...lead,version:2}}
// The queue's leases use its own database clock. Anchor the synthetic sale
// and both independent sets of terms to the actual review year in that test.
export function correctedFactsOn(wonOn:string):Outcome{
  return datedOutcome(wonOn,'corrected')
}
export function datedOutcome(wonOn:string,which:'original'|'corrected'):Outcome{
  const source=which==='original'?event:corrected
  const year=wonOn.slice(0,4)
  const withYear=<T extends {term:Term}>(entry:T)=>({...entry,
    term:{...entry.term,starts_on:year+'-01-01',ends_on:year+'-12-31',created_at:year+'-01-01T00:00:00+09:00'}})
  return {...facts,lead:source.lead,wonOn,allocations:facts.allocations.map(withYear),
    link:{...facts.link,lead_version:source.lead.version},
    ...referralRecord({...referralReview,evidenceId:id(which==='original'?905:904),wonOn,
      lead:{...source.lead},entries:referralReview.entries.map(withYear)})}
}
export const correctedFacts=correctedFactsOn(facts.wonOn)
