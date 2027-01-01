import assert from 'node:assert/strict'
import test from 'node:test'
import type { StaffScope } from '../src/lib/contracts/work'
import type { CampaignRecords } from '../src/lib/growth/campaign-records'
import type { CaseCreativeStore } from '../src/lib/growth/case-creative'
import { createCaseCreativeHandoff } from '../src/lib/growth/creative-handoff'
import { creativeTicket } from '../src/lib/growth/creative-receipt'
import { AgentExercise } from '../src/lib/growth/engine'
import { SalesFlow } from '../src/lib/growth/sales'
import { accepted, campaignCosts, director, event, facts, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { archiveFor, measured, pair } from './fixtures/growth-creative'
import { priceBook, sales } from './fixtures/standard-cup'

// All external evidence, CRM and login reads are synthetic. The observations
// go through the actual case handoff, posting, work and cost reconciliation.
async function scenario(){
  const {left,right,choice}=await pair()
  const live=new MockSales(),at=live.now(),day=facts.wonOn
  const {source:sample,archive,store:original}=archiveFor(live)
  const campaignId=id(910),dealId=id(911),evidenceId=id(912),permitId=id(913)
  const ownerId=sales.actorId,directorId=director.actorId,reviewerId=reviewer.actorId
  const lead={...event.lead,version:2,leadId:id(914)}
  const input={...event,lead,sourceId:lead.leadId,revision:lead.version,eventId:id(915)}
  const target={lead,dealId,requestId:id(916),evidenceVersion:1}
  const ref={...facts.ref,dealId,agreementId:id(917)}
  const job=creativeTicket(input,ownerId,campaignId)
  const source={...sample,campaignId}
  const invalidated=new AbortController().signal
  live.record={...live.record,ref:lead}
  live.lease={...live.lease!,...job}
  const ownerDb={async query<T>(sql:string){
    const row=sql.includes('bao_jobs.work')?{...job,id:'71',matched:true,status:'done',
      lease_until:null,attempts:1,result_id:job.request_id}:
      sql.includes('select l.source,ld.channel')?{source:'web',channel:'assisted'}:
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
  const desk=(actor:StaffScope,records?:CampaignRecords)=>{
    const profile={select(){return this},eq(){return this},async single(){return {data:{role:actor.role},error:null}}}
    const invoice={select(){return this},eq(){return this},gte(){return this},lte(){return this},
      async maybeSingle(){return {data:bill,error:null}}}
    const login=async()=>({actor:actor.actorId,db:{from:(table:string)=>table==='profiles'?profile:invoice,
      rpc:async(name:string)=>({error:null,data:name==='phase1_operation_case'?ledger:null})}})
    return createCaseCreativeHandoff(store,login as unknown as Parameters<typeof createCaseCreativeHandoff>[1],records)
  }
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
  await save(reviewer,{action:'adopt',review:accepted})
  assert.ok(assigned.link?.stage==='adopted')
  const adoptedSeal=assigned.link.edition.seal
  const posted=measured(lead,ref,3).read()
  const order={...posted.facts.order,source:'record' as const}
  const sale={...posted.facts,order}
  const price=campaignCosts(sale,posted.conditions)
  const expected=structuredClone(original.row)
  const period={executedAt:at,observedAt:at}
  const media={campaignId,revision:1,requestId:input.eventId,draftRevision:2,adoptedVersion:4,adoptedSeal,evidenceId,...period}
  const execution={...media,directorId,ownerId,dealId,medium:'web',mediaRevision:1}
  const channel={execution:structuredClone(execution),impressions:28,clicks:2,invalidated}
  const conversion={execution:structuredClone(execution),target,wonOn:day,visits:2,discussions:1,ref,
    costRevision:1 as number|null,invalidated}
  const signed={signature:'verified' as const,statementRevision:1,invoiceRevision:bill.revision,operationRevision:2,
    invalidated,conversion:{directorId,ownerId,target,ref,media:{...media,costRevision:1}}}
  const additional={id:3,basis:'additional' as const,jpy:120}
  const accountingEntry={...additional}
  const reads={media:0,link:0,charges:0,sums:0,posting:0}
  const records:CampaignRecords={
    async media(actor,id,c){assert.deepEqual([actor,id,c],[director,dealId,campaignId]);reads.media++;return channel},
    async attribution(actor,id,e){assert.deepEqual([actor,id,e],[director,dealId,evidenceId]);reads.link++;return conversion},
    async expenses(actor,id,e){
      assert.deepEqual([actor,id,e],[director,dealId,evidenceId]);reads.charges++
      return {execution,ref,invalidated,costs:{revision:price.revision,read(){
        reads.sums++
        return {...price.read(),job,period,day,expenses:[additional]}
      }}}
    },
    accounting:{
      async ownerDb(id){return id===ownerId?ownerDb:null},
      async history(){return {acquisition:ref,cases:[{target,outcome:sale,purchase:null,recipient:null,
        contracts:null,expenses:[accountingEntry]}],invalidated}},
      async agreement(){return order},
      async statement(){reads.posting++;return {directorId,ownerId,ref,period:{from:day,through:day},
        revision:1,invoiceRevision:bill.revision,operationRevision:2,
        lines:[{...line,bookedJpy:2533,returnedNetJpy:0,costJpy:1800}],invalidated}},
      async revision(){return 1},
      async signedConversion(){return signed},
    },
  }
  function unchanged(){
    assert.deepEqual(original.row,expected)
    assert.deepEqual([assigned.version,engine.history.length,engine.units],[4,1,2])
  }
  return {open:(actor=director)=>desk(actor,records).open(dealId),records,reads,channel,conversion,signed,
    price,conditions:posted.conditions,additional,accountingEntry,unchanged,live}
}

test('G05/G07 採用済の同一案件だけを管理者が照合し、費用の訂正は現行の帰属と会計を待つ',async()=>{
  const s=await scenario()
  for(const user of [sales,reviewer]){
    const view=await s.open(user)
    assert.ok(view.state==='adopted'&&view.observation===null&&!('measurement' in view))
  }
  assert.deepEqual(Object.values(s.reads),[0,0,0,0,0])
  const current=await s.open()
  assert.ok(current.state==='adopted'&&current.measurement==='observed'&&current.observation)
  assert.deepEqual(current.observation.values,{grossProfitJpy:733,acquisitionJpy:120,contributionJpy:613})
  assert.deepEqual([current.observation.visits,current.observation.discussions,current.observation.accounting?.caseMinutes],[2,1,30])
  assert.deepEqual(Object.values(s.reads),[1,1,1,1,1])
  s.price.replace({...s.conditions,paidMediaJpy:150})
  s.additional.jpy=170
  assert.equal((await s.open()).state,'hold')
  s.conversion.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.signed.conversion.media.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.accountingEntry.jpy=170
  const corrected=await s.open()
  assert.ok(corrected.state==='adopted'&&corrected.measurement==='observed')
  assert.deepEqual(corrected.observation?.values,{grossProfitJpy:733,acquisitionJpy:170,contributionJpy:563})
  s.unchanged()
})

test('G05/G07 未観測は未確認。別媒体・旧版・同期間でない記録・取得中の取消で効果を出さない',async()=>{
  const s=await scenario()
  const {media}=s.records
  s.records.media=async()=>null
  const missing=await s.open()
  assert.ok(missing.state==='adopted'&&missing.measurement==='hold'&&missing.observation===null)
  s.records.media=media
  s.conversion.costRevision=null
  const partial=await s.open()
  assert.ok(partial.state==='adopted'&&partial.measurement==='hold'&&partial.observation?.values===null)
  assert.equal(s.reads.charges,0)
  s.conversion.costRevision=1
  const original=s.channel.execution
  for(const change of [{medium:'other'},{adoptedVersion:3},{directorId:id(950)},{observedAt:original.observedAt+1}]){
    s.channel.execution={...original,...change}
    assert.equal((await s.open()).state,'hold')
  }
  assert.equal(s.reads.charges,0)
  s.channel.execution=original
  const withdrawn=new AbortController()
  s.channel.invalidated=withdrawn.signal
  s.records.accounting.signedConversion=async()=>{withdrawn.abort();return s.signed}
  assert.equal((await s.open()).state,'hold')
  s.channel.invalidated=new AbortController().signal
  const prior=s.reads.media
  s.live.decision='stopped'
  assert.equal((await s.open()).state,'hold')
  assert.equal(s.reads.media,prior)
  s.unchanged()
})
