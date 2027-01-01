import assert from 'node:assert/strict'
import test from 'node:test'
import { bindingRecord, type GrowthArchive, type Saved } from '../src/lib/growth/archive'
import type { CreativePlanReader } from '../src/lib/growth/creative-plan'
import type { CaseCreativeStore } from '../src/lib/growth/case-creative'
import type { StaffScope } from '../src/lib/contracts/work'
import { createCaseCreativeHandoff, createCaseCreativeStore } from '../src/lib/growth/creative-handoff'
import { AgentExercise } from '../src/lib/growth/engine'
import { readCreativeTask, type CampaignReceipt, type CreativeChoice } from '../src/lib/growth/marketing'
import { jobFor, SalesFlow, type SalesSource } from '../src/lib/growth/sales'
import { accepted, alternateIdentity, campaignCosts, conditions, director, event, facts, id,
  mockPlanner, MockSales, pilot, referralRecord, reviewer } from './fixtures/growth'
import { paperCup, priceBook, sales } from './fixtures/standard-cup'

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
  const {source,store,stop}=archiveFor(live)
  const engine=new AgentExercise(pilot)
  const flow=new SalesFlow(engine,source,mockPlanner,'marketing')
  await flow.prepare(started,sales)
  await flow.review(reviewer,started.eventId,accepted)
  let expenses=0
  const costs=measured(lead,ref,trial?2:1)
  const receipt:CampaignReceipt={flow,owner:sales,requestId:started.eventId,ref,costs:{revision:costs.revision,read(){
    expenses++
    return {...costs.read(),job}
  }}}
  return {live,engine,receipt,original:{source,policy:pilot},store,expires:Date.parse(live.record.guide.validUntil),
    reads:()=>expenses,stop}
}

function archiveFor(live:MockSales){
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

function measured(lead:typeof event.lead,ref:CampaignReceipt['ref'],index:number){
  const outcome={...facts,ref,lead,costJpy:index===2?1700:1800,
    order:{...facts.order,...ref,offerId:index===1?facts.order.offerId:index===2?id(757):id(763)},
    link:{...facts.link,lead_id:lead.leadId,lead_version:lead.version,client_id:lead.clientId,deal_id:ref.dealId,
      agreement_id:ref.agreementId,term_revision:null,referral_check:null},
    allocations:[],...referralRecord({kind:'none',evidenceId:index===1?id(759):index===2?id(758):id(764),lead,ref})}
  const costs=campaignCosts(outcome,{...conditions,agreementId:ref.agreementId})
  return {revision:costs.revision,read:()=>({...costs.read(),day:'2027-01-05',
    expenses:[{id:index,basis:'additional' as const,jpy:120}]})}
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

// The original request stores the link as JSON. Only the signed-in profiles,
// owner query results, transaction and already supplied observation are simulated.
test('案件から依頼・差戻し・改版・独立採用を再読。費用は同期間の管理者だけ、履歴欠落や停止で保留',async()=>{
  const {left,right,choice}=await pair()
  const live=new MockSales()
  const {archive,source,store:archived}=archiveFor(live)
  const at=live.now(),campaignId=id(810),dealId=id(811),intake=id(812)
  const first={...event,eventId:id(813),revision:2,lead:{...event.lead,leadId:id(814),version:2},sourceId:id(814)}
  const ref={...facts.ref,dealId,agreementId:id(815)}
  const invalidated=new AbortController().signal
  let draft=first
  live.record={...live.record,ref:first.lead}
  const target=()=>({lead:draft.lead,requestId:intake,dealId,evidenceVersion:1})
  const ownerDb={async query<T>(sql:string){
    const row=sql.includes('select l.source,ld.channel')?{source:'web',channel:'assisted'}:
      sql.includes('as "requestId"')?target():sql.includes('bao_jobs.work')?
      {lead_id:draft.lead.leadId,client_id:ref.clientId,contact_id:draft.lead.contactId,version:draft.revision,
        intake_id:intake,draft_id:draft.eventId,claimed:true,status:'done',attempts:1,result_id:draft.eventId,lease_until:null}:
      {owner:sales.actorId,intakeOwner:sales.actorId,intakeOn:'2027-01-04',permission:live.decision,
        evidenceVersion:1,recordedAt:event.occurredAt,agreed:true,agreementId:ref.agreementId,seq:ref.seq,wonOn:facts.wonOn}
    return {rows:[row as T]}
  }}
  type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
  let link:Assignment['link']=null,work:Assignment['campaign']['production']=null,version=1
  let report:Awaited<ReturnType<NonNullable<CaseCreativeStore['report']>>>=null
  let measuredCase:Awaited<ReturnType<NonNullable<CaseCreativeStore['measurement']>>>=null
  let loseReply=false,expenseReads=0
  // Simulate #9's existing agreement time filter and a corrected work entry.
  const line={quote_id:priceBook.tiers[0].quoteId,price_revision:priceBook.priceRevision,
    quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533}
  const bill={id:ref.agreementId,deal_id:dealId,seq:ref.seq,revision:id(850),lines:[line],subtotal:2533,tax:254,total:2787}
  const day=facts.wonOn
  let agreedAt=at
  const posting={...line,bookedJpy:2533,returnedNetJpy:0,costJpy:1800}
  const workCost={kind:'reconcile',complete:'yes',actual:'1710',additional:'110',storage:'20'}
  const ledger={revision:3,day,firstDay:day,readOnly:false,legacy:false,complete:true,costs:workCost,
    minutes:30,history:[
      {id:id(851),day,revision:3,kind:'reconcile',fields:workCost},
      {id:id(852),day,revision:2,kind:'work',fields:{kind:'work'},minutes:30,prior:1,replaced:null},
      {id:id(853),day,revision:1,kind:'work',fields:{kind:'work'},minutes:90,prior:null,replaced:2},
    ]}
  const reader:Omit<CaseCreativeStore,'commit'>={
    async resolve(_,id){return id!==dealId?null:{ownerDb,target:target(),event:draft,source,campaignId,invalidated}},
    async current(_,id){
      return id!==campaignId?null:{campaign:{id,revision:1,directorId:director.actorId,invalidated,
        baseline:left.receipt,trial:right.receipt,choice,original:left.original,production:work},
        writerId:sales.actorId,reviewerId:reviewer.actorId,version,link:structuredClone(link)}
    },
    async report(){return report},
    async measurement(actor,deal,evidence){
      assert.deepEqual([actor,deal,evidence],[director,dealId,id(819)])
      expenseReads++
      return measuredCase
    },
  }
  // A single in-memory transaction image. Neither write is visible to a
  // reopened session until the entire callback returns successfully.
  let operator:StaffScope=director
  let changed=false,conflict=false
  const tx={async query<T>(sql:string){
    if(sql.startsWith('select floor(extract(epoch'))return {rows:[{at} as T]}
    return ownerDb.query<T>(sql)
  }}
  let staged:{version:number;link:Assignment['link'];row:Saved|null}
  const plan={campaignId,revision:1,dealId,directorId:director.actorId,medium:'web',
    selectedRequestId:choice.baseline,permitId:id(834),permitRevision:1,invalidated}
  const permit={id:plan.permitId,revision:1,assignment:'marketing',decision:'allowed',medium:'web',
    sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,use:choice.use,
    brandVersion:choice.brandVersion,validUntil:choice.validUntil,dealId,intakeId:intake,
    clientId:ref.clientId,contactId:first.lead.contactId,leadId:first.lead.leadId,evidenceVersion:1,
    authorizationRevision:live.record.authorizationRevision,invalidated} as const
  let permission:Awaited<ReturnType<CreativePlanReader['permit']>>=null
  let stopOnSave=false
  const store=createCaseCreativeStore(reader,{
    async transaction(run){
      staged=structuredClone({version,link,row:archived.row})
      const result=await run(tx)
      link=staged.link
      version=staged.version
      archived.row=staged.row
      if(loseReply)throw Error('模擬応答喪失')
      return result
    },
    async pin(connection,deal,id){
      assert.equal(connection,tx)
      const scope=await reader.resolve(operator,deal)
      const assigned=await reader.current(operator,id)
      assert.ok(scope&&assigned)
      const production=assigned.campaign.production
      const pinned={...source,archive:{...archive,async read(key:Parameters<typeof archive.read>[0]){
        return await archive.read(key)?structuredClone(staged.row):null
      }}}
      return {actor:operator,scope:{...scope,source:pinned},
        assigned:{...assigned,link:staged.link,version:staged.version,
          writerId:changed?ref.clientId:assigned.writerId,campaign:{...assigned.campaign,
            production:production&&{...production,source:pinned}}}}
    },
    async assess(connection,review){
      assert.equal(connection,tx)
      const row=staged.row
      if(!row?.times||row.assessment||row.attempt!==review.attempt||!await archive.read(review.binding))return 0
      staged.row={...row,assessment:review.assessment,times:{...row.times,recorded:at}}
      return 1
    },
    async replace(connection,id,fromVersion,next){
      assert.equal(connection,tx)
      if(conflict||id!==campaignId||fromVersion!==staged.version)return 0
      staged.link=structuredClone(next)
      staged.version++
      return 1
    },
  },{
    async plan(connection,actor,deal,id){
      assert.ok(connection===ownerDb||connection===tx)
      assert.deepEqual([actor,deal,id],[operator,dealId,campaignId])
      return plan
    },
    async permit(connection,actor,id){
      assert.deepEqual([actor,id],[operator,permit.id])
      return stopOnSave&&connection===tx?{...permit,decision:'stopped'}:permission
    },
  })
  function desk(actor:typeof director){
    operator=actor
    const profile={select(){return this},eq(){return this},async single(){return {error:null,data:{role:actor.role}}}}
    const invoice={select(){return this},eq(){return this},inWindow:false,
      gte(key:string,d:string){this.inWindow=key==='agreed_at'&&agreedAt>=Date.parse(d);return this},
      lte(key:string,d:string){this.inWindow&&=key==='agreed_at'&&agreedAt<=Date.parse(d);return this},
      async maybeSingle(){return {data:this.inWindow?bill:null,error:null}}}
    const login=async()=>({actor:actor.actorId,db:{from:(table:string)=>table==='profiles'?profile:invoice,
      rpc:async(name:string)=>({error:null,data:name==='phase1_operation_case'?ledger:null})}})
    return createCaseCreativeHandoff(store,login as unknown as Parameters<typeof createCaseCreativeHandoff>[1])
  }
  async function save(actor:typeof director,command:Parameters<ReturnType<typeof desk>['save']>[2]){
    const current=await desk(actor).open(dealId)
    assert.ok('version' in current&&current.version,command.action)
    const answer=await desk(actor).save(dealId,current.version,command)
    assert.equal(answer.state,loseReply?'unconfirmed':'saved')
    assert.equal('text' in answer,false)
    return current.version
  }
  const flow=()=>new SalesFlow(new AgentExercise(pilot),source,mockPlanner,'marketing')
  const assign=async(previous:string|null)=>{
    const author=flow()
    if(previous)await author.prepare(first,sales) // restore the archived return
    draft=previous?{...first,revision:3,eventId:id(816),lead:{...first.lead,version:3}}:first
    live.record={...live.record,ref:draft.lead}
    live.lease={...new MockSales().lease!,...jobFor(draft,sales)}
    await author.prepare(draft,sales)
    return {basedOn:choice,owner:sales,event:draft,source,policy:pilot,previous,outcome:null}
  }
  // CRM permission and the internal guide alone do not grant a medium.
  assert.equal((await desk(director).open(dealId)).state,'hold')
  for(const mismatch of [{medium:'email'},{clientId:id(840)},{purpose:'MANAGE' as const},
    {validUntil:new Date(at).toISOString()},{revision:2}]){
    permission={...permit,...mismatch}
    assert.equal((await desk(director).open(dealId)).state,'hold')
  }
  permission=permit
  const brief=await desk(director).open(dealId)
  assert.ok('medium' in brief&&brief.medium==='web'&&brief.action==='brief'&&brief.version)
  assert.equal('permitId' in brief,false)
  stopOnSave=true
  assert.equal((await desk(director).save(dealId,brief.version,{action:'brief'})).state,'hold')
  assert.equal(version,1)
  stopOnSave=false
  await save(director,{action:'brief'})
  work=await assign(null)
  const stale=await save(sales,{action:'submit'})
  assert.equal((await desk(sales).save(dealId,stale,{action:'adopt',review:accepted})).state,'hold')
  await save(reviewer,{action:'return',review:{...accepted,decision:'revise'}})
  work=await assign(first.eventId)
  const revised=await desk(sales).open(dealId)
  assert.ok(revised.state==='returned'&&revised.draftRevision===3&&revised.submittedRevision===2)
  await save(sales,{action:'resubmit'})
  const review=await desk(reviewer).open(dealId)
  assert.ok('version' in review&&review.version)
  const approve=()=>desk(reviewer).save(dealId,review.version!,{action:'adopt',review:accepted})
  changed=true // old owner passed open(), but has changed by the time the writer pins the row
  assert.equal((await approve()).state,'hold')
  changed=false
  conflict=true // lose the conditional request update after staging the review
  assert.equal((await approve()).state,'unconfirmed')
  assert.equal(archived.row?.assessment,null)
  assert.equal((await desk(reviewer).open(dealId)).state,'submitted')
  conflict=false
  loseReply=true
  const token=await save(reviewer,{action:'adopt',review:accepted})
  assert.equal((await desk(reviewer).save(dealId,token,{action:'adopt',review:accepted})).state,'hold')
  assert.equal(version,6)
  // Both sources changing coherently must not rebind an adopted draft.
  plan.medium='email'
  permission={...permit,medium:'email'}
  assert.equal((await desk(director).open(dealId)).state,'hold')
  plan.medium='web'
  permission=permit
  const restored=flow()
  await restored.prepare(draft,sales)
  const costs=measured(draft.lead,ref,3)
  const period={executedAt:at,observedAt:at}
  const saved=(await store.current(sales,campaignId))!.link!
  assert.ok(saved.stage==='adopted')
  const adoptedSeal=saved.edition.seal
  const corrected=new AbortController()
  const order={...facts.order,...ref,source:'record' as const,offerId:id(763)}
  const sale={...costs.read().facts,order,bookedJpy:2533,returnedNetJpy:0}
  const expenses=[{id:3,basis:'additional' as const,jpy:120},{id:4,basis:'inGross' as const,jpy:20}]
  const signed={signature:'verified' as const,statementRevision:1,invoiceRevision:bill.revision,operationRevision:3,
    invalidated,conversion:{directorId:director.actorId,ownerId:sales.actorId,target:target(),ref,
      media:{campaignId,revision:1,requestId:draft.eventId,draftRevision:3,evidenceId:id(819),
        adoptedVersion:version,adoptedSeal,costRevision:1,...period}}}
  let verified=true
  reader.accounting={
    async ownerDb(owner){return owner===sales.actorId?ownerDb:null},
    async statement(){return {directorId:director.actorId,ownerId:sales.actorId,period:{from:day,through:day},
      revision:1,invoiceRevision:bill.revision,operationRevision:3,ref,lines:[posting],invalidated}},
    async revision(){return 1},
    async agreement(){return order},
    async history(){return {acquisition:ref,cases:[{target:target(),outcome:sale,purchase:null,
      recipient:null,contracts:null,expenses}],invalidated}},
    async signedConversion(){return verified?signed:null},
  }
  const financial={...sale}
  measuredCase={campaignId,revision:1,evidenceId:id(819),adoptedVersion:version,adoptedSeal,
    invalidated:corrected.signal,receipt:{owner:sales,flow:restored,ref,requestId:draft.eventId,costs:{
      revision:costs.revision,read:()=>({...costs.read(),job:jobFor(draft,sales),period,facts:financial,
        expenses:[{id:3,basis:'additional',jpy:120},{id:4,basis:'inGross',jpy:20}]})}}}
  const pending=await desk(director).open(dealId)
  assert.ok(pending.state==='adopted'&&pending.measurement==='hold'&&pending.observation===null)
  assert.equal(expenseReads,0)
  report={campaignId,revision:1,requestId:draft.eventId,draftRevision:3,evidenceId:id(819),...period,
    impressions:28,clicks:2,invalidated,attribution:{target:target(),adoptedVersion:version,adoptedSeal,costRevision:1,
      visits:2,discussions:1,wonOn:facts.wonOn}}
  const current=await desk(director).open(dealId)
  assert.ok(current.state==='adopted'&&current.history)
  assert.deepEqual(current.history.map(row=>[row.stage,row.revision,row.role]),[
    ['briefed',null,'director'],['submitted',2,'writer'],['returned',2,'reviewer'],
    ['resubmitted',3,'writer'],['adopted',3,'reviewer']])
  assert.equal(current.adoptedRevision,3)
  assert.equal(current.measurement,'observed')
  assert.deepEqual(current.observation?.values,{grossProfitJpy:733,acquisitionJpy:120,contributionJpy:613})
  assert.equal('text' in current,false)
  assert.equal(JSON.stringify(current).includes(accepted.note),false)
  for(const actor of [sales,reviewer]){
    const other=await desk(actor).open(dealId)
    assert.ok(other.state==='adopted'&&other.observation===null&&!('measurement' in other))
  }
  assert.equal(expenseReads,1)
  assert.deepEqual(current.observation?.accounting,{returnedNetJpy:0,bookedJpy:2533,costJpy:1800,
    caseMinutes:30,humanSeconds:null})
  const hold=async()=>{
    const result=await desk(director).open(dealId)
    assert.ok(result.state==='hold'&&!('observation' in result))
  }
  const reported=report
  report={...reported,attribution:{...reported.attribution!,discussions:null}}
  await hold()
  report=reported
  verified=false
  await hold()
  verified=true
  agreedAt-- // same Japan day, before the media execution
  await hold()
  agreedAt=at
  signed.conversion.media.evidenceId=id(840)
  await hold()
  signed.conversion.media.evidenceId=id(819)
  expenses[0].id=8 // same amount, different expense
  await hold()
  expenses[0].id=3
  ledger.complete=false
  await hold()
  ledger.complete=true
  for(const record of [sale,posting])Object.assign(record,{bookedJpy:2433,returnedNetJpy:100})
  await hold() // the cost source still references the original amount
  Object.assign(financial,{bookedJpy:2433,returnedNetJpy:100})
  const returned=await desk(director).open(dealId)
  assert.ok(returned.state==='adopted'&&returned.measurement==='observed')
  assert.deepEqual(returned.observation?.accounting,{returnedNetJpy:100,bookedJpy:2433,costJpy:1800,
    caseMinutes:30,humanSeconds:null})
  assert.deepEqual(returned.observation?.values,{grossProfitJpy:633,acquisitionJpy:120,contributionJpy:513})
  const original=measuredCase
  for(const change of [{adoptedVersion:version-1},{adoptedSeal:'変更前の版'},{evidenceId:id(820)},
    {receipt:{...original.receipt,ref:{...ref,dealId:id(821)}}}]){
    measuredCase={...original,...change}
    assert.equal((await desk(director).open(dealId)).state,'hold')
  }
  measuredCase=null
  assert.equal((await desk(director).open(dealId)).state,'hold')
  measuredCase=original
  period.executedAt-- // only the cost source covers a different interval
  assert.equal((await desk(director).open(dealId)).state,'hold')
  period.executedAt=at
  // Invalidation after the cost read must still win on the way back to the director.
  measuredCase={...original,receipt:{...original.receipt,costs:{revision:costs.revision,read:()=>{
    const row=original.receipt.costs.read()
    corrected.abort()
    return row
  }}}}
  assert.equal((await desk(director).open(dealId)).state,'hold')
  link={...saved,history:saved.history!.filter(step=>step.step.stage!=='returned')}
  assert.equal((await desk(sales).open(dealId)).state,'hold')
  link=saved
  live.decision='stopped'
  assert.equal((await desk(sales).open(dealId)).state,'hold')
})
