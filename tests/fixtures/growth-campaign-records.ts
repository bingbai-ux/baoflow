import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { OrderRef } from '../../src/lib/contracts/operations'
import type { PartnerRecords } from '../../src/lib/growth/partner-outcome'
import type { CrmTarget } from '../../src/lib/growth/crm'
import type { StaffScope } from '../../src/lib/contracts/work'
import type { CampaignRecords } from '../../src/lib/growth/campaign-records'
import type { CaseCreativeStore } from '../../src/lib/growth/case-creative'
import type { CreativeApprovalReader } from '../../src/lib/growth/creative-approval'
import type { CreativeAssetReader } from '../../src/lib/growth/creative-assets'
import { createCaseCreativeHandoff } from '../../src/lib/growth/creative-handoff'
import { creativeTicket } from '../../src/lib/growth/creative-receipt'
import { AgentExercise } from '../../src/lib/growth/engine'
import { SalesFlow } from '../../src/lib/growth/sales'
import { accepted, campaignCosts, director, event, facts, id, mockPlanner, MockSales, pilot, reviewer } from './growth'
import { advertisingDuty, archiveFor, measured, pair } from './growth-creative'
import { priceBook, sales } from './standard-cup'

// First-order referral under the existing synthetic contract. The payment
// statement is a separate issuer, never inferred from the distribution.
type Basis='additional'|'inGross'
function referralExample(basis:Basis,target:CrmTarget,ref:OrderRef,invoiceRevision:string){
  const ownerId=sales.actorId,reviewerId=id(982),evidenceId=id(983),candidateId=id(984)
  const contract=structuredClone(facts.allocations[0])
  const {partnerId,actorId,contractId,term}=contract
  const contracts=[{partnerId,actorId,contractId,active:true,service:'referral' as const,authorId:id(985),
    term:structuredClone(term)}]
  const allocation={...contract,scheduleId:id(986),receiptId:id(987),recordedJpy:60}
  const review={ownerId,revision:2,invalidated:new AbortController().signal,target,ref,acquisition:ref,
    wonOn:facts.wonOn,first:true,evidenceId,candidateId,reviewerId,primaryContractId:id(12),
    assignment:{ref,active:true,evidenceId,reviewerId},returnedNetJpy:0,freightNetJpy:0,bookedJpy:2533,
    edition:{invoiceRevision,saleRevision:5},
    entries:[{service:'referral' as const,amountJpy:60,allocation:structuredClone(facts.allocations[0])}]}
  const payment={ownerId,revision:4,reviewRevision:2,invalidated:new AbortController().signal,ref,
    evidenceId:id(983),complete:true,schedules:[{contractId:id(12),termRevision:1,partnerId:id(10),
      actorId:id(11),confirmationId:id(13),scheduleId:id(986),scheduledJpy:60,
      result:{state:'settled' as const,receiptId:id(987),recordedJpy:60}}]}
  const posting={evidenceId:id(983),saleRevision:5,reviewRevision:2,paymentRevision:4,
    entries:[{contractId:id(12),confirmationId:id(13),scheduleId:id(986),receiptId:id(987),expenseId:6,basis}]}
  const reads={review:0,payment:0}
  const records:PartnerRecords={
    async review(actor,selected){
      assert.deepEqual([actor,selected],[sales,target])
      reads.review++
      return review
    },
    async payments(actor,selected){
      assert.deepEqual([actor,selected],[sales,target])
      reads.payment++
      return payment
    },
  }
  return {records,reads,contracts,allocation,payment,review,posting,signature:structuredClone(posting),
    expense:{id:6,basis,jpy:60},accountingEntry:{id:6,basis,jpy:60}}
}

// All external evidence, CRM and login reads are synthetic. The observations
// go through the actual case handoff, posting, work and cost reconciliation.
export async function scenario(revised=false,referralBasis?:Basis){
  const {left,right,choice}=await pair()
  const live=new MockSales(),at=live.now(),day=facts.wonOn
  const {source:sample,archive,store:original}=archiveFor(live)
  const campaignId=id(910),dealId=id(911),evidenceId=id(912),permitId=id(913)
  const ownerId=sales.actorId,directorId=director.actorId,reviewerId=reviewer.actorId
  let lead={...event.lead,version:2,leadId:id(914)}
  let input={...event,lead,sourceId:lead.leadId,revision:lead.version,eventId:id(915)}
  const target={lead,dealId,requestId:id(916),evidenceVersion:1}
  const ref={...facts.ref,dealId,agreementId:id(917)}
  let job=creativeTicket(input,ownerId,campaignId)
  const jobs=[{...job,id:'71',rootId:job.request_id,attempts:1,units:2}]
  const source={...sample,campaignId}
  const invalidated=new AbortController().signal
  live.record={...live.record,ref:lead}
  live.lease={...live.lease!,...job}
  let clock=at
  const ownerDb={async query<T>(sql:string,args:unknown[]=[]){
    if(sql.includes('clock_timestamp()'))return {rows:[{at:clock===at?at:clock++} as T]}
    if(sql.includes('public.price_offers')){
      assert.ok(sql.includes('auth.uid()'))
      assert.deepEqual(args,[dealId,ownerId,lead.leadId,lead.version,lead.clientId,lead.contactId,
        target.requestId,target.evidenceVersion])
      return {rows:[structuredClone({...ref,offerId:order.offerId,round:order.round,invoice:order.invoice,
        invoiceRevision:bill.revision,offerRevision:bill.revision,choices:[line.quote_id],
        lines:bill.lines,selected:[bill.lines]}) as T]}
    }
    if(sql.includes('d.brand_id is not distinct')){
      assert.deepEqual(args,[dealId,ownerId,lead.leadId,lead.version,lead.clientId,lead.contactId,'unbranded',1])
      return {rows:[{} as T]}
    }
    if(referralBasis&&sql.includes('sales_referral_terms')){
      assert.deepEqual(args.slice(0,2),[dealId,ownerId])
      assert.ok(sql.includes('auth.uid()'))
      return {rows:[{marker:'trial-referral',permission:live.decision,source:'referral',
        evidenceVersion:1,version:lead.version,latest:1,retired:false,agreed:true,missing:false,basis:true,
        selected:1,coverage:'first',check:'verify',lastAction:'candidate',lastRevision:1,candidateId:id(984),
        termAuthor:id(985),candidateAuthor:ownerId,attribution:{...ref,...lead,wonOn:day,
          term:facts.allocations[0].term,latestHash:'trial-current'},
        ...(args.length===3?{reviewerActive:args[2]===id(982)}:{})} as T]}
    }
    if(sql.includes('as "rootId"')){
      assert.ok(sql.includes('p.id=auth.uid()')&&sql.includes('j.sales_archive is null'))
      assert.deepEqual(args,[dealId,ownerId,campaignId,1,reviewerId,directorId,target.requestId,lead.version,
        lead.leadId,lead.clientId,lead.contactId])
      return {rows:structuredClone(jobs) as T[]}
    }
    const row=sql.includes('bao_jobs.work')?{...job,id:jobs.at(-1)!.id,matched:true,status:'done',
      lease_until:null,attempts:1,result_id:job.request_id}:
      sql.includes('select l.source,ld.channel')?{source:referralBasis?'referral':'web',channel:'assisted'}:
      sql.includes('as "requestId"')?target:
      {owner:ownerId,intakeOwner:ownerId,intakeOn:'2027-01-04',permission:live.decision,
        evidenceVersion:1,recordedAt:event.occurredAt,agreed:true,agreementId:ref.agreementId,seq:ref.seq,wonOn:day}
    return {rows:[row as T]}
  }}
  const plan={campaignId,revision:1,dealId,directorId,medium:'web',selectedRequestId:choice.baseline,
    permitId,permitRevision:1,invalidated}
  const permit={id:permitId,revision:1,assignment:'marketing',decision:'allowed',medium:'web',
    sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,use:choice.use,
    brandVersion:choice.brandVersion,validUntil:choice.validUntil,dealId,intakeId:target.requestId,
    clientId:ref.clientId,contactId:lead.contactId,leadId:lead.leadId,evidenceVersion:1,
    authorizationRevision:live.record.authorizationRevision,invalidated} as const
  type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
  let assigned:Assignment={writerId:ownerId,reviewerId,version:1,link:null,campaign:{
    id:campaignId,revision:1,directorId,invalidated,baseline:left.receipt,trial:right.receipt,choice,
    original:left.original,production:null}}
  const store:CaseCreativeStore={
    async resolve(actor,id){return id===dealId?{campaignId,ownerDb,source,target,event:input,invalidated,
      planning:{actor,reader:{plan:async()=>plan,permit:async()=>permit}}}:null},
    async current(_,id){return id===campaignId?assigned:null},
    async commit(_,previous,decide){
      assert.equal(previous,assigned)
      const {link,review}=decide(at)
      if(review)await archive.assess(review.binding,review.assessment)
      assigned={...assigned,version:previous.version+1,link}
      return link
    },
  }
  const line={quote_id:priceBook.tiers[0].quoteId,price_revision:priceBook.priceRevision,
    quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533}
  const bill={id:ref.agreementId,deal_id:dealId,seq:ref.seq,revision:id(918),lines:[line],subtotal:2533,tax:254,total:2787}
  const costs={kind:'reconcile',complete:'yes',actual:'1710',additional:'110',storage:'20'}
  const ledger={revision:2,day,firstDay:day,legacy:false,complete:true,readOnly:false,costs,minutes:30,
    history:[{id:id(919),day,revision:2,kind:'reconcile',fields:costs},
      {id:id(920),day,revision:1,kind:'work',fields:{kind:'work'},minutes:30,prior:null,replaced:null}]}
  const identify=(actor:StaffScope=director)=>{
    const profile={select(){return this},eq(){return this},async single(){return {data:{role:actor.role},error:null}},
      async maybeSingle(){return this.single()}}
    const invoice={select(){return this},eq(){return this},gte(){return this},lte(){return this},
      async maybeSingle(){return {data:bill,error:null}}}
    const login=async()=>({actor:actor.actorId,db:{from:(table:string)=>table==='profiles'?profile:invoice,
      rpc:async(name:string)=>({error:null,data:name==='phase1_operation_case'?ledger:null})}})
    return login as unknown as NonNullable<Parameters<typeof createCaseCreativeHandoff>[1]>
  }
  const desk=(actor:StaffScope,records?:CampaignRecords,approval?:CreativeApprovalReader,assets?:CreativeAssetReader)=>
    createCaseCreativeHandoff(store,identify(actor),records,assets,approval)
  async function save(actor:StaffScope,command:Parameters<ReturnType<typeof desk>['save']>[2]){
    const current=await desk(actor).open(dealId)
    assert.ok('version' in current&&current.version)
    assert.equal((await desk(actor).save(dealId,current.version,command)).state,'saved')
  }
  await save(director,{action:'brief'})
  const engine=new AgentExercise(pilot)
  await new SalesFlow(engine,source,mockPlanner,'marketing').prepare(input,sales)
  assigned={...assigned,campaign:{...assigned.campaign,production:{basedOn:choice,owner:sales,
    event:input,source,policy:pilot,previous:null,outcome:null}}}
  await save(sales,{action:'submit'})
  if(revised){
    await save(reviewer,{action:'return',review:{...accepted,decision:'revise'}})
    const previous=input.eventId
    const author=new SalesFlow(engine,source,mockPlanner,'marketing')
    await author.prepare(input,sales)
    lead={...lead,version:3}
    target.lead=lead
    input={...input,lead,revision:lead.version,eventId:id(921)}
    job=creativeTicket(input,ownerId,campaignId)
    jobs.push({...jobs[0],...job,id:'72'})
    live.record={...live.record,ref:lead}
    live.lease={...new MockSales().lease!,...job}
    await author.prepare(input,sales)
    assigned={...assigned,campaign:{...assigned.campaign,production:{basedOn:choice,owner:sales,
      event:input,source,policy:pilot,previous,outcome:null}}}
    await save(sales,{action:'resubmit'})
  }
  await save(reviewer,{action:'adopt',review:accepted})
  assert.ok(assigned.link?.stage==='adopted')
  const adoptedSeal=assigned.link.edition.seal
  const posted=measured(lead,ref,3).read()
  const order={...posted.facts.order,source:'record' as const}
  const referral=referralBasis?referralExample(referralBasis,target,ref,bill.revision):null
  const sale={...posted.facts,order,...(referral?{
    link:{...posted.facts.link,term_revision:1,referral_check:'verify' as const},
    allocations:[referral.allocation],referralReview:undefined,referralAuthority:undefined,
  }:{})}
  const price=campaignCosts(sale,posted.conditions)
  const expected=structuredClone(original.row)
  const period={executedAt:at,observedAt:at}
  const media={campaignId,revision:1,requestId:input.eventId,draftRevision:job.revision,
    adoptedVersion:assigned.version,adoptedSeal,evidenceId,...period}
  const execution={...media,directorId,ownerId,dealId,medium:'web',mediaRevision:1}
  const channel={execution:structuredClone(execution),impressions:28,clicks:2,invalidated}
  const conversion={execution:structuredClone(execution),target,wonOn:day,visits:2,discussions:1,ref,
    costRevision:1 as number|null,invalidated}
  const entries=jobs.map((j,i)=>({appliedTo:j.request_id,expense:{jobId:j.id,requestId:j.request_id,
    attempt:j.attempts,ownerId,units:j.units,model:pilot.model,evidenceId:id(931+i),revision:1,confirmed:true,
    amountJpy:(revised?(i===0?8:12):20) as number|null}}))
  const drafts=entries.map(({expense},i)=>({requestId:expense.requestId,evidenceId:expense.evidenceId,
    revision:1,expenseId:i+4,basis:revised&&i===0?'inGross' as const:'additional' as const}))
  const creative={drafts,media:[{expenseId:3,basis:'additional' as const}]}
  const signed={...(referral?{partner:referral.signature}:{}),creative:structuredClone(creative),signature:'verified' as const,statementRevision:1,invoiceRevision:bill.revision,operationRevision:2,
    invalidated,conversion:{directorId,ownerId,target,ref,media:{...media,costRevision:1}}}
  const additional={id:3,basis:'additional' as const,jpy:100}
  const accountingEntry={...additional}
  const lines=drafts.map(({expenseId,basis},i)=>({id:expenseId,basis,jpy:entries[i].expense.amountJpy}))
  const accountingExpenses=[accountingEntry,...lines,...(referral?[referral.accountingEntry]:[])]
  const reads={media:0,link:0,charges:0,sums:0,posting:0}
  const records:CampaignRecords={
    async media(actor,id,c){assert.deepEqual([actor,id,c],[director,dealId,campaignId]);reads.media++;return channel},
    async attribution(actor,id,e){assert.deepEqual([actor,id,e],[director,dealId,evidenceId]);reads.link++;return conversion},
    async drafts(actor,id,c){
      assert.deepEqual([actor,id,c],[director,dealId,campaignId])
      const adoption={directorId,ownerId,dealId,medium:'web',campaignId,revision:1,
        requestId:job.request_id,draftRevision:job.revision,adoptedVersion:assigned.version,adoptedSeal}
      return {adoption,invalidated,entries,allocation:{ref,execution,costRevision:price.revision()}}
    },
    async expenses(actor,id,e){
      assert.deepEqual([actor,id,e],[director,dealId,evidenceId]);reads.charges++
      return {execution,ref,invalidated,costs:{revision:price.revision,read(){
        reads.sums++
        return {...price.read(),job,period,day,expenses:[additional,...lines,...(referral?[referral.expense]:[])]}
      }}}
    },
    accounting:{
      ...(referral?{partner:referral.records}:{}),
      async ownerDb(id){return id===ownerId?ownerDb:null},
      async history(){return {acquisition:ref,cases:[{target,outcome:sale,purchase:null,recipient:null,
        contracts:referral?.contracts??null,expenses:structuredClone(accountingExpenses)}],invalidated}},
      async agreement(){return order},
      async statement(){reads.posting++;return {directorId,ownerId,ref,creative,period:{from:day,through:day},
        revision:1,invoiceRevision:bill.revision,operationRevision:2,
        ...(referral?{partner:referral.posting,saleRevision:5}:{}),
        lines:[{...line,bookedJpy:2533,returnedNetJpy:0,costJpy:1800}],invalidated}},
      async revision(){return 1},
      async signedConversion(){return signed},
    },
  }
  function unchanged(){
    assert.deepEqual(original.row,expected)
    assert.deepEqual([assigned.version,engine.history.length,engine.units],revised?[6,2,4]:[4,1,2])
  }
  function placement(){
    clock=at+10
    const {sku,specRevision,purpose,brandVersion}=choice
    const subject={dealId,clientId:lead.clientId,brandId:null,campaignId,revision:1,medium:'web',
      sku,specRevision,purpose,brandVersion,directorId,writerId:ownerId,reviewerId,requestId:job.request_id,
      draftRevision:job.revision,adoptedVersion:assigned.version,adoptedSeal}
    const livePermission=new AbortController(),liveAppointment=new AbortController()
    const bytes=Buffer.from('sample-material')
    const material={kind:'photo' as const,reference:id(953),revision:2,permissionRevision:3,
      sha256:createHash('sha256').update(bytes).digest('hex')}
    const assets:CreativeAssetReader={
      async permissions(actor){
        assert.deepEqual(actor,director)
        return {actorId:directorId,subject,invalidated,materials:[{...material,use:'internal-review',
          approved:true,validUntil:choice.validUntil}]}
      },
      async originals(){return {subject,invalidated,materials:[{...material}]}},
      async content(){return (async function*(){yield bytes})()},
    }
    const permit={id:id(951),revision:5,use:'advertising',decision:'allowed',subject:structuredClone(subject),
      fromMs:at,untilMs:at+10000,revoked:false,materials:[{...material}],invalidated:livePermission.signal} as const
    const approval={id:id(952),revision:6,use:'advertising' as const,decision:'approved' as const,subject,
      approvedBy:{actorId:directorId,appointmentId:id(954),appointmentRevision:1},
      permissionId:permit.id,permissionRevision:permit.revision,fromMs:at,untilMs:at+10000,materials:[{...material}],
      approvedAt:at,revoked:false,invalidated}
    const appointment={id:id(954),revision:1,subject:structuredClone(subject),actorId:directorId,action:'approve',
      use:'advertising',decision:'allowed',fromMs:at,untilMs:at+10000,revoked:false,invalidated:liveAppointment.signal} as const
    const stamp={approvalId:id(952),approvalRevision:6,permissionId:id(951),permissionRevision:5}
    const historical=advertisingDuty({...stamp,subject,appointmentId:id(954),appointmentRevision:1,
      approvedAt:at,fromMs:at,untilMs:at+10000},()=>clock)
    let lookups=0
    const reader:CreativeApprovalReader={
      authority:historical.authority,
      async appointment(actor,d,c){
        assert.deepEqual([actor,d,c],[director,dealId,campaignId])
        return appointment
      },
      async approval(actor,d,c){
        assert.deepEqual([actor,d,c],[director,dealId,campaignId])
        lookups++
        return approval
      },
      async permission(actor,d,c){
        assert.deepEqual([actor,d,c],[director,dealId,campaignId])
        return permit
      },
    }
    const signedStamp={...stamp,mediaRevision:1}
    function issue(){
      for(const row of [channel.execution,conversion.execution,execution])Object.assign(row,{placement:{...stamp}})
      Object.assign(signed.conversion.media,{placement:signedStamp})
    }
    return {store,identify,approvalReader:reader,assets,
      read:(actor:StaffScope=director)=>desk(actor,records,reader,assets).reconcile(dealId),
      count:()=>lookups,issue,approval,signedStamp,livePermission,liveAppointment,historical}
  }
  return {bill,order,referral,accountingExpenses,placement,usage:(actor:StaffScope=director)=>desk(actor,records).usage(dealId),
    open:(actor=director)=>desk(actor,records).open(dealId),records,reads,channel,conversion,signed,
    price,conditions:posted.conditions,additional,accountingEntry,unchanged,live,entries,lines,creative}
}

type Sample=Awaited<ReturnType<typeof scenario>>
type Read=ReturnType<Sample['placement']>['read']
export async function correctExpenses(s:Sample,read:Read){
  const last=s.entries[1].expense
  last.amountJpy=null
  const unavailable=await read()
  last.amountJpy=s.lines[1].jpy=0
  s.additional.jpy=150
  s.price.replace({...s.conditions,modelJpy:8,paidMediaJpy:150})
  s.conversion.costRevision=s.signed.conversion.media.costRevision=2
  const pending=await read()
  s.accountingEntry.jpy=150
  return {unavailable,pending,corrected:await read()}
}

// Compile the offline view from this same example. Only the date and
// selected aggregate numbers cross the browser boundary, never raw records.
function amounts(result:Awaited<ReturnType<Read>>){
  if(result.state==='hold'){
    assert.deepEqual([result.observation,result.costs],[null,null])
    return null
  }
  assert.ok(!result.canContact&&!result.canApprove&&!result.canPublish&&!result.canSpend&&!result.canOrder)
  const {observedOn,executedOn,visits,discussions,values,accounting}=result.observation
  assert.ok(executedOn===observedOn&&observedOn===facts.wonOn&&values&&accounting)
  const {grossProfitJpy,acquisitionJpy,contributionJpy}=values
  const {productionJpy,additionalProductionJpy,mediaJpy,additionalMediaJpy}=result.costs
  assert.ok([visits,discussions,accounting.bookedJpy,grossProfitJpy,acquisitionJpy,contributionJpy,
    productionJpy,additionalProductionJpy,mediaJpy,additionalMediaJpy].every(Number.isSafeInteger))
  assert.equal(additionalProductionJpy+additionalMediaJpy,acquisitionJpy)
  assert.equal(grossProfitJpy-acquisitionJpy,contributionJpy)
  return {observedOn,visits,discussions,bookedJpy:accounting.bookedJpy,grossProfitJpy,acquisitionJpy,
    contributionJpy,productionJpy,additionalProductionJpy,mediaJpy,additionalMediaJpy}
}

export async function outcomeSample(){
  const s=await scenario(true)
  const {issue,read}=s.placement()
  issue()
  const hidden=amounts(await read(sales))
  const original=amounts(await read())
  const {unavailable,pending,corrected}=await correctExpenses(s,read)
  const current=amounts(corrected)
  assert.ok(original&&current)
  assert.deepEqual([hidden,amounts(unavailable),amounts(pending)],[null,null,null])
  s.unchanged()
  return {original,current,pending:null,hidden:null}
}
