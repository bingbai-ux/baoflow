import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import type { StaffScope } from '../src/lib/contracts/work'
import type { CampaignRecords } from '../src/lib/growth/campaign-records'
import type { CaseCreativeStore } from '../src/lib/growth/case-creative'
import type { CreativeApprovalReader } from '../src/lib/growth/creative-approval'
import type { CreativeAssetReader } from '../src/lib/growth/creative-assets'
import { createCaseCreativeHandoff } from '../src/lib/growth/creative-handoff'
import { creativeTicket } from '../src/lib/growth/creative-receipt'
import { AgentExercise } from '../src/lib/growth/engine'
import { SalesFlow } from '../src/lib/growth/sales'
import { accepted, campaignCosts, director, event, facts, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { archiveFor, measured, pair } from './fixtures/growth-creative'
import { priceBook, sales } from './fixtures/standard-cup'

// All external evidence, CRM and login reads are synthetic. The observations
// go through the actual case handoff, posting, work and cost reconciliation.
async function scenario(revised=false){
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
    if(sql.includes('d.brand_id is not distinct')){
      assert.deepEqual(args,[dealId,ownerId,lead.leadId,lead.version,lead.clientId,lead.contactId,'unbranded',1])
      return {rows:[{} as T]}
    }
    if(sql.includes('as "rootId"')){
      assert.ok(sql.includes('p.id=auth.uid()')&&sql.includes('j.sales_archive is null'))
      assert.deepEqual(args,[dealId,ownerId,campaignId,1,reviewerId,directorId,target.requestId,lead.version,
        lead.leadId,lead.clientId,lead.contactId])
      return {rows:structuredClone(jobs) as T[]}
    }
    const row=sql.includes('bao_jobs.work')?{...job,id:jobs.at(-1)!.id,matched:true,status:'done',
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
  const desk=(actor:StaffScope,records?:CampaignRecords,approval?:CreativeApprovalReader,assets?:CreativeAssetReader)=>{
    const profile={select(){return this},eq(){return this},async single(){return {data:{role:actor.role},error:null}}}
    const invoice={select(){return this},eq(){return this},gte(){return this},lte(){return this},
      async maybeSingle(){return {data:bill,error:null}}}
    const login=async()=>({actor:actor.actorId,db:{from:(table:string)=>table==='profiles'?profile:invoice,
      rpc:async(name:string)=>({error:null,data:name==='phase1_operation_case'?ledger:null})}})
    return createCaseCreativeHandoff(store,login as unknown as Parameters<typeof createCaseCreativeHandoff>[1],records,assets,approval)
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
  const sale={...posted.facts,order}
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
  const signed={creative:structuredClone(creative),signature:'verified' as const,statementRevision:1,invoiceRevision:bill.revision,operationRevision:2,
    invalidated,conversion:{directorId,ownerId,target,ref,media:{...media,costRevision:1}}}
  const additional={id:3,basis:'additional' as const,jpy:100}
  const accountingEntry={...additional}
  const lines=drafts.map(({expenseId,basis},i)=>({id:expenseId,basis,jpy:entries[i].expense.amountJpy}))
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
        return {...price.read(),job,period,day,expenses:[additional,...lines]}
      }}}
    },
    accounting:{
      async ownerDb(id){return id===ownerId?ownerDb:null},
      async history(){return {acquisition:ref,cases:[{target,outcome:sale,purchase:null,recipient:null,
        contracts:null,expenses:[accountingEntry,...structuredClone(lines)]}],invalidated}},
      async agreement(){return order},
      async statement(){reads.posting++;return {directorId,ownerId,ref,creative,period:{from:day,through:day},
        revision:1,invoiceRevision:bill.revision,operationRevision:2,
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
    let lookups=0
    const reader:CreativeApprovalReader={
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
    const stamp={approvalId:id(952),approvalRevision:6,permissionId:id(951),permissionRevision:5}
    const signedStamp={...stamp,mediaRevision:1}
    function issue(){
      for(const row of [channel.execution,conversion.execution,execution])Object.assign(row,{placement:{...stamp}})
      Object.assign(signed.conversion.media,{placement:signedStamp})
    }
    return {read:(actor:StaffScope=director)=>desk(actor,records,reader,assets).reconcile(dealId),
      count:()=>lookups,issue,approval,signedStamp,livePermission,liveAppointment}
  }
  return {placement,usage:(actor:StaffScope=director)=>desk(actor,records).usage(dealId),
    open:(actor=director)=>desk(actor,records).open(dealId),records,reads,channel,conversion,signed,
    price,conditions:posted.conditions,additional,accountingEntry,unchanged,live,entries,lines,creative}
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
  s.additional.jpy=150
  assert.equal((await s.open()).state,'hold')
  s.conversion.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.signed.conversion.media.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.accountingEntry.jpy=150
  const corrected=await s.open()
  assert.ok(corrected.state==='adopted'&&corrected.measurement==='observed')
  assert.deepEqual(corrected.observation?.values,{grossProfitJpy:733,acquisitionJpy:170,contributionJpy:563})
  s.unchanged()
})

test('K01/G07 差戻した初稿は原価内、改稿は追加費。実費不明と確認済みの0円を区別する',async()=>{
  const s=await scenario(true)
  const usage=await s.usage()
  assert.ok(usage.state==='confirmed'&&usage.drafts===2&&usage.amountJpy===20&&!usage.canSpend)
  assert.equal((await s.usage(sales)).state,'hold')
  assert.equal((await s.usage(reviewer)).state,'hold')
  assert.deepEqual(Object.values(s.reads),[0,0,0,0,0])
  const current=await s.open()
  assert.ok(current.state==='adopted'&&current.measurement==='observed')
  assert.deepEqual(current.observation?.values,{grossProfitJpy:733,acquisitionJpy:112,contributionJpy:621})
  const [first,last]=s.entries
  s.entries.pop()
  assert.equal((await s.open()).state,'hold')
  s.entries.push(last)
  last.expense.amountJpy=null
  assert.equal((await s.usage()).state,'hold')
  assert.equal((await s.open()).state,'hold')
  s.lines[1].jpy=last.expense.amountJpy=0
  s.price.replace({...s.conditions,modelJpy:8})
  s.conversion.costRevision=s.signed.conversion.media.costRevision=2
  const free=await s.open()
  assert.ok(free.state==='adopted'&&free.observation?.values?.contributionJpy===633)
  s.creative.drafts[1].evidenceId=s.signed.creative.drafts[1].evidenceId=last.expense.evidenceId=first.expense.evidenceId
  assert.equal((await s.open()).state,'hold')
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

test('G05/G07/K08 掲載時の独立許可から同一媒体版の受注と費用訂正までを案件管理者が再読する',async()=>{
  const s=await scenario(true)
  const {read,count,issue,approval,signedStamp,livePermission}=s.placement()
  const held={state:'hold',canApprove:false,canSpend:false,canOrder:false,canPublish:false,canContact:false,
    observation:null,costs:null}
  for(const user of [sales,reviewer])assert.deepEqual(await read(user),held)
  assert.equal(count(),0)
  // Adoption and current approval cannot supply a missing historic link.
  assert.deepEqual(await read(),held)
  issue()
  approval.approvedAt++
  assert.deepEqual(await read(),held)
  approval.approvedAt--
  approval.revision++
  assert.deepEqual(await read(),held)
  approval.revision--
  assert.equal(s.reads.link,0)
  signedStamp.mediaRevision++
  assert.deepEqual(await read(),held)
  signedStamp.mediaRevision--
  const measured=await read()
  assert.ok(measured.state==='matched'&&!measured.canPublish&&!measured.canApprove&&!measured.canSpend)
  const {visits,discussions,accounting,values}=measured.observation
  assert.deepEqual([visits,discussions,accounting?.bookedJpy,values?.contributionJpy],[2,1,2533,621])
  assert.deepEqual(measured.costs,{productionJpy:20,additionalProductionJpy:12,mediaJpy:100,additionalMediaJpy:100})
  assert.doesNotMatch(JSON.stringify(measured),/approvalId|permissionId|evidenceId|requestId|adoptedSeal|text/)
  const last=s.entries[1].expense
  last.amountJpy=null
  assert.deepEqual(await read(),held)
  last.amountJpy=s.lines[1].jpy=0
  s.additional.jpy=150
  s.price.replace({...s.conditions,modelJpy:8,paidMediaJpy:150})
  s.conversion.costRevision=s.signed.conversion.media.costRevision=2
  assert.deepEqual(await read(),held)
  s.accountingEntry.jpy=150
  const corrected=await read()
  assert.ok(corrected.state==='matched'&&corrected.observation.values?.contributionJpy===583)
  assert.deepEqual(corrected.costs,{productionJpy:8,additionalProductionJpy:0,mediaJpy:150,additionalMediaJpy:150})
  s.records.accounting.signedConversion=async()=>{livePermission.abort();return s.signed}
  assert.deepEqual(await read(),held)
  s.unchanged()
})

test('掲載承認の任命停止後は掲載許可の突合を保留し、観測済みの広告費を消さない',async()=>{
  const s=await scenario(true)
  const {read,issue,liveAppointment}=s.placement()
  issue()
  const observed=await s.open()
  assert.ok(observed.state==='adopted'&&observed.observation?.values)
  const report=await read()
  assert.ok(report.state==='matched'&&report.costs.mediaJpy===100)
  liveAppointment.abort()
  const held=await read()
  assert.deepEqual([held.state,held.observation,held.costs,held.canSpend,held.canPublish],['hold',null,null,false,false])
  assert.deepEqual(await s.open(),observed)
  s.unchanged()
})
