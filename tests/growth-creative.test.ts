import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import type { Saved } from '../src/lib/growth/archive'
import type { CreativePlanReader } from '../src/lib/growth/creative-plan'
import type { CreativeAssetReader } from '../src/lib/growth/creative-assets'
import type { CaseCreativeStore } from '../src/lib/growth/case-creative'
import type { StaffScope } from '../src/lib/contracts/work'
import { createCaseCreativeHandoff, createCaseCreativeStore, type KeepReviewCheck } from '../src/lib/growth/creative-handoff'
import { caseRecheck } from '../src/lib/growth/creative-recheck'
import { creativeTicket } from '../src/lib/growth/creative-receipt'
import { AgentExercise } from '../src/lib/growth/engine'
import { readCreativeTask } from '../src/lib/growth/marketing'
import { jobFor, SalesFlow, type SalesSource } from '../src/lib/growth/sales'
import { accepted, director, event, facts, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { archiveFor, measured, pair } from './fixtures/growth-creative'
import { paperCup, priceBook, sales } from './fixtures/standard-cup'

const limits={canPublish:false,canContact:false,canOrder:false}
const held={...limits,state:'hold',next:null}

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

test('制作 | 隔離試験の比較用見本は固定日から独立し、指定時点の合成資料だけで照合する',async()=>{
  for(const at of [Date.UTC(2027,0,1),Date.UTC(2027,2,1)]){
    const {left,right,read}=await pair(at)
    assert.equal((await read()).state,'brief')
    for(const sample of [left,right]){
      assert.equal(sample.store.row?.times?.recorded,at)
      assert.ok(sample.expires>at)
    }
  }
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

test('制作 | 再開時に原本と許諾を再読し、読取中の取消・審査変更・再許諾を保留する',async()=>{
  for(const change of ['なし','取消','審査変更','同版差替え','再許諾','保存先変更','期限到来','時刻逆転']){
    const live=new MockSales(),campaignId=id(820)
    const {source,archive,store,stop}=archiveFor(live)
    live.lease={...live.lease!,...creativeTicket(event,sales.actorId,campaignId)}
    const writer=new SalesFlow(new AgentExercise(pilot),{...source,campaignId},mockPlanner,'marketing')
    const original=await writer.prepare(event,sales)
    await writer.review(reviewer,event.eventId,accepted)
    assert.ok(store.row?.assessment)
    const engine=new AgentExercise(pilot)
    let reads=0,grant=1
    const reopened:SalesSource={...source,campaignId,authorizationStamp:()=>source.authorizationStamp()+':'+grant,
      archive:{...archive,async read(key){
        const row=await archive.read(key)
        if(++reads===1){
          assert.ok(row?.assessment)
          if(change==='取消')stop()
          if(change==='審査変更')store.row={...row,assessment:{...row.assessment,decision:'hold'}}
          if(change==='同版差替え')store.row={...row,draft:{...row.draft,text:'差替え'}}
          if(change==='再許諾')grant++
        }else if(row?.times){
          if(change==='保存先変更')reopened.archive=archive
          const read=change==='期限到来'?Date.parse(live.record.guide.validUntil):
            row.times.read+(change==='時刻逆転'?-1:1)
          return {...row,times:{...row.times,read}}
        }
        return row
      }}}
    const reader=new SalesFlow(engine,reopened,mockPlanner,'marketing')
    if(change==='なし'){
      assert.deepEqual(await reader.prepare(event,sales),original)
      assert.deepEqual(reader.reviews,writer.reviews)
    }else{
      await assert.rejects(reader.prepare(event,sales),/保存済み|利用許可|再審査/,change)
      assert.deepEqual(reader.reviews,[],change)
    }
    assert.deepEqual([reads,engine.history.length,engine.units],[2,0,0],change)
  }
})

// The original request stores the link as JSON. Only the signed-in profiles,
// owner query results, transaction and already supplied observation are simulated.
test('案件から依頼・差戻し・改版・独立採用を再読。費用は同期間の管理者だけ、履歴欠落や停止で保留',t=>exerciseCase(t))
for(const result of ['adopted','held','unknown'] as const)
  test('G06 改稿の独立審査から同じ版の確定結果を再照会 '+result,t=>exerciseCase(t,result))
test('G06 費用の撤回で確定せず、最終照合中の本文期限切れは非開示、保存後の撤回は結果不明',t=>exerciseCase(t,'withdrawn'))

async function exerciseCase(t:TestContext,result?:'adopted'|'held'|'unknown'|'withdrawn'){
  const {left,right,choice}=await pair()
  const live=new MockSales()
  const {archive,source:base,store:archived}=archiveFor(live)
  const at=live.now(),campaignId=id(810),dealId=id(811),intake=id(812)
  const source={...base,campaignId}
  const first={...event,eventId:id(813),revision:2,lead:{...event.lead,leadId:id(814),version:2},sourceId:id(814)}
  const ref={...facts.ref,dealId,agreementId:id(815)}
  const invalidated=new AbortController().signal
  let draft=first
  live.record={...live.record,ref:first.lead}
  const target=()=>({lead:draft.lead,requestId:intake,dealId,evidenceVersion:1})
  // The same CRM lead and version can already have a sales draft. Only
  // the physical campaign receipt carries the approved creative linkage.
  let receipts:'both'|'only-sales'|'foreign'|'wrong-attempt'|'unmatched'|'duplicate'='both'
  let assetTime=at,brandMatches=true
  const ownerDb={async query<T>(sql:string,args:unknown[]=[]){
    if(sql.startsWith('select floor(extract(epoch'))return {rows:[{at:assetTime} as T]}
    if(sql.includes('d.brand_id is not distinct')){
      assert.deepEqual(args,[dealId,sales.actorId,draft.lead.leadId,draft.revision,ref.clientId,
        draft.lead.contactId,'unbranded',1])
      assert.match(sql,/p.id=auth.uid\(\)/)
      return {rows:brandMatches?[{} as T]:[]}
    }
    if(sql.includes('bao_jobs.work')){
      assert.deepEqual(args,[dealId,sales.actorId,draft.eventId,campaignId,draft.revision,1,reviewer.actorId,
        director.actorId,draft.lead.leadId,ref.clientId,draft.lead.contactId,intake])
      assert.ok(sql.includes('j.sales_archive is null')&&sql.includes('p.id=auth.uid()'))
      for(const key of ['campaignId','campaignRevision','dealId','intakeId','leadId','clientId','contactId',
        'requestId','revision','writerId','reviewerId','directorId','attempt'])
        assert.ok(sql.includes(`creative_archive->>'${key}'`))
      const completed={status:'done',lease_until:null,attempts:1}
      const salesDraft={...completed,...jobFor({...draft,eventId:id(822)},sales),id:'1',result_id:id(822),matched:false}
      const creative={...completed,...creativeTicket(draft,sales.actorId,campaignId),id:'2',result_id:draft.eventId,
        matched:receipts!=='unmatched',attempts:receipts==='wrong-attempt'?2:1}
      if(receipts==='foreign')creative.owner_id=id(831)
      const jobs=[salesDraft]
      if(receipts!=='only-sales')jobs.push(creative)
      if(receipts==='duplicate')jobs.push({...creative,id:'3'})
      return {rows:jobs.filter(j=>j.owner_id===args[1]&&
        (j.request_id===args[2]||j.source_id===args[3]&&j.revision===args[4])) as T[]}
    }
    const row=sql.includes('select l.source,ld.channel')?{source:'web',channel:'assisted'}:
      sql.includes('as "requestId"')?target():
      {owner:sales.actorId,intakeOwner:sales.actorId,intakeOn:'2027-01-04',permission:live.decision,
        evidenceVersion:1,recordedAt:event.occurredAt,agreed:true,agreementId:ref.agreementId,seq:ref.seq,wonOn:facts.wonOn}
    return {rows:[row as T]}
  }}
  type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
  let link:Assignment['link']=null,work:Assignment['campaign']['production']=null,version=1
  let reviewEvidence:Assignment['reviewEvidence']
  let lockedEvidence:Assignment['reviewEvidence'],withdrawExpense:AbortController|undefined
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
    async current(actor,id){
      return id!==campaignId?null:{campaign:{id,revision:1,directorId:director.actorId,invalidated,
        baseline:left.receipt,trial:right.receipt,choice,original:left.original,production:work},
        ...(actor.actorId===reviewer.actorId&&reviewEvidence?{reviewEvidence}:{}),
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
  const tx={async query<T>(sql:string,args:unknown[]=[]){
    if(sql.startsWith('select floor(extract(epoch'))return {rows:[{at} as T]}
    return ownerDb.query<T>(sql,args)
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
          reviewEvidence:lockedEvidence??assigned.reviewEvidence,
          writerId:changed?ref.clientId:assigned.writerId,campaign:{...assigned.campaign,
            production:production&&{...production,source:pinned}}}}
    },
    async assess(connection,review){
      assert.equal(connection,tx)
      const row=staged.row
      if(!row?.times||row.assessment||row.attempt!==review.attempt||!await archive.read(review.binding))return 0
      staged.row={...row,assessment:review.assessment,times:{...row.times,recorded:at}}
      withdrawExpense?.abort()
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
  function desk(actor:typeof director,assets?:CreativeAssetReader,keep?:KeepReviewCheck){
    operator=actor
    const profile={select(){return this},eq(){return this},async single(){return {error:null,data:{role:actor.role}}}}
    const invoice={select(){return this},eq(){return this},inWindow:false,
      gte(key:string,d:string){this.inWindow=key==='agreed_at'&&agreedAt>=Date.parse(d);return this},
      lte(key:string,d:string){this.inWindow&&=key==='agreed_at'&&agreedAt<=Date.parse(d);return this},
      async maybeSingle(){return {data:this.inWindow?bill:null,error:null}}}
    const login=async()=>({actor:actor.actorId,db:{from:(table:string)=>table==='profiles'?profile:invoice,
      rpc:async(name:string)=>({error:null,data:name==='phase1_operation_case'?ledger:null})}})
    return createCaseCreativeHandoff(store,login as unknown as Parameters<typeof createCaseCreativeHandoff>[1],undefined,assets,undefined,keep)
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
    live.lease={...new MockSales().lease!,...creativeTicket(draft,sales.actorId,campaignId)}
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
  for(const mismatch of ['only-sales','foreign','wrong-attempt','unmatched','duplicate'] as const){
    receipts=mismatch
    assert.equal((await desk(sales).open(dealId)).state,'hold',mismatch)
  }
  receipts='both'
  const stale=await save(sales,{action:'submit'})
  const blocked={state:'blocked'}
  assert.deepEqual(await desk(reviewer).recheck(dealId),blocked)
  assert.equal((await desk(sales).save(dealId,stale,{action:'adopt',review:accepted})).state,'hold')
  const previous='利用時期を先に示してください。'
  const oldVersion=await save(reviewer,{action:'return',review:{...accepted,note:previous,decision:'revise'}})
  work=await assign(first.eventId)
  const revised=await desk(sales).open(dealId)
  assert.ok(revised.state==='returned'&&revised.draftRevision===3&&revised.submittedRevision===2)
  assert.deepEqual(await desk(reviewer).recheck(dealId),blocked)
  await save(sales,{action:'resubmit'})
  // The review store supplies one opaque version for both verified receipts.
  const evidence=(initial:number,revised:number)=>({
    version:createHash('sha256').update(JSON.stringify([first.eventId,initial,draft.eventId,revised])).digest('hex'),
    current(){assert.equal(live.decision,'allowed')},
  })
  if(!result){
    // No review owner was bound to the ordinary desk. Its own current
    // token must not substitute for a reviewer's two verified receipts.
    const ordinary=await desk(reviewer).open(dealId)
    assert.ok('version' in ordinary&&ordinary.version)
    assert.deepEqual(await desk(reviewer).recheck(dealId),blocked)
    assert.equal((await desk(reviewer).save(dealId,ordinary.version,{action:'adopt',review:accepted})).state,'hold')
    assert.equal(version,5)
    assert.equal(archived.row?.assessment,null)
  }
  reviewEvidence=evidence(1,1)
  const review=await desk(reviewer).open(dealId)
  assert.ok('version' in review&&review.version)
  const opened=await desk(reviewer).recheck(dealId)
  assert.equal(opened.state,'review')
  const {stamp,version:tokenV2}=opened
  assert.match(stamp,/^[a-f0-9]{64}$/)
  assert.ok(opened.text.trim())
  assert.notEqual(stamp,tokenV2)
  assert.deepEqual(opened,{state:'review',stamp,version:review.version,text:archived.row?.draft.text,previous})
  assert.equal(review.history?.length,4)
  const decide=(input=accepted)=>desk(reviewer).decideRevision(dealId,stamp,tokenV2,input)
  if(result==='withdrawn'){
    // The read before opening the writer has its own withdrawal signal.
    // An equal-version copy retained by the writer cannot revive it.
    const stopped=new AbortController()
    withdrawExpense=stopped
    lockedEvidence=evidence(1,1)
    reviewEvidence={...lockedEvidence,current(){stopped.signal.throwIfAborted()}}
    assert.deepEqual(await decide(),{state:'unknown'})
    assert.ok(stopped.signal.aborted)
    assert.equal(version,5)
    assert.equal(archived.row?.assessment,null)
    reviewEvidence=lockedEvidence
    lockedEvidence=undefined
    withdrawExpense=undefined
    const revoked=new AbortController()
    permission={...permit,invalidated:revoked.signal}
    let afterRead=()=>{}
    const actor=reviewer.actorId
    const login=async()=>({actor,db:{from(table:string){
      return {select(){return this},eq(){return this},single(){
        if(table==='profiles')return {data:{id:actor,role:'admin'}}
        assert.equal(table,'deals')
        afterRead()
        return {data:{id:dealId,client_id:ref.clientId,sales_user_id:sales.actorId,archived_at:null}}
      }}
    }}})
    const route=caseRecheck(dealId,actor,async(_,selected,keep)=>desk(reviewer,undefined,verify=>{
      keep?.((viewer,owner)=>viewer===actor&&owner===sales.actorId&&selected===dealId,verify)
    }),login as unknown as Parameters<typeof caseRecheck>[3])
    assert.deepEqual(await route.lookup(),opened)
    let reads=0
    afterRead=()=>{if(++reads===2)assetTime=Date.parse(permit.validUntil)}
    assert.deepEqual(await route.lookup(),blocked)
    assert.equal(reads,2)
    assetTime=at
    afterRead=()=>{if(version===6)revoked.abort()}
    assert.deepEqual(await route.submit(stamp,tokenV2,accepted),{state:'unknown'})
    assert.ok(revoked.signal.aborted)
    assert.deepEqual(await route.lookup(),blocked)
    assert.equal(version,6)
    return
  }
  if(result){
    loseReply=result==='unknown'
    const input=result==='held'?{...accepted,decision:'hold' as const,note:'権利表記を確認するまで保留。'}:accepted
    const final={state:result==='held'?'held':'adopted',stamp}
    assert.deepEqual(await decide(input),loseReply?{state:'unknown'}:final)
    assert.deepEqual(await desk(reviewer).recheck(dealId),final)
    assert.deepEqual(await desk(director).recheck(dealId),blocked)
    assert.deepEqual(await decide(input),blocked)
    if(result==='unknown'){
      // Both the appointment and the receipts have been reissued together.
      // The same text and history cannot identify the old acknowledgement.
      for(const current of [evidence(2,1),evidence(1,2)]){
        reviewEvidence=current
        const changed=await desk(reviewer).recheck(dealId)
        assert.equal(changed.state,'adopted')
        assert.notEqual(changed.stamp,stamp)
        assert.deepEqual(Object.keys(changed).sort(),['stamp','state'])
      }
    }
    const saved=await desk(reviewer).open(dealId)
    assert.ok('history' in saved&&saved.history?.length===5&&saved.state===final.state&&
      !saved.action&&!saved.canPublish&&!saved.canContact&&!saved.canSpend&&!saved.canOrder)
    assert.equal(version,6)
    return
  }
  for(const other of [sales,director,{role:'admin' as const,actorId:id(858)}]){
    assert.deepEqual(await desk(other).recheck(dealId),blocked)
    assert.deepEqual(await desk(other).decideRevision(dealId,stamp,tokenV2,accepted),blocked)
  }
  assert.deepEqual(await desk(reviewer).recheck(id(859)),blocked)
  assert.deepEqual(await desk(reviewer).decideRevision(dealId,stamp,oldVersion,accepted),blocked)
  assert.deepEqual(await desk(reviewer).decideRevision(dealId,tokenV2,tokenV2,accepted),blocked)
  for(const invalid of [{...accepted,decision:'revise' as const},{...accepted,note:' '},
    {...accepted,reviewerId:reviewer.actorId},{...accepted,scores:{...accepted.scores,extra:null}},
    {...accepted,checks:{...accepted.checks,publish:true}},{...accepted,checks:{...accepted.checks,rights:false}}])
    assert.deepEqual(await decide(invalid),blocked)
  for(const mismatch of [{clientId:id(860)},{validUntil:new Date(at).toISOString()},{decision:'stopped' as const}]){
    permission={...permit,...mismatch}
    assert.deepEqual(await desk(reviewer).recheck(dealId),blocked)
    assert.deepEqual(await decide(),blocked)
  }
  permission=permit
  stopOnSave=true
  assert.deepEqual(await decide(),blocked)
  stopOnSave=false
  assert.equal(version,5)
  assert.deepEqual(await desk(reviewer).recheck(dealId),opened)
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
  assert.deepEqual(await desk(reviewer).recheck(dealId),{state:'adopted',stamp})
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
  await t.test('G06/K02 採用した改稿と同じ企画で、写真・動画・3Dの社内審査権を版ごとに照合',async()=>{
    const subject={sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,
      brandVersion:choice.brandVersion,clientId:ref.clientId,brandId:null,dealId,medium:plan.medium,
      campaignId,revision:plan.revision,directorId:director.actorId,writerId:sales.actorId,
      reviewerId:reviewer.actorId,requestId:draft.eventId,draftRevision:draft.revision,adoptedVersion:version,adoptedSeal}
    const files=(['photo','video','3d'] as const).map((kind,i)=>({kind,reference:'private-'+kind,
      revision:i+2,permissionRevision:2,sha256:createHash('sha256').update(kind).digest('hex')}))
    const expires=new Date(at+3000).toISOString()
    const grants=files.map(item=>({...item,use:'internal-review' as const,approved:true,
      validUntil:item.kind==='video'?expires:choice.validUntil}))
    const rights={subject:structuredClone(subject),materials:grants,invalidated,actorId:reviewer.actorId}
    const library={subject:structuredClone(subject),materials:structuredClone(files).reverse(),invalidated}
    let reads=0
    const reader:CreativeAssetReader={
      async permissions(actor,deal,id){
        assert.deepEqual([actor,deal,id],[operator,dealId,campaignId])
        return rights
      },
      async originals(){reads++;return library},
      async content(actor,source,item){
        assert.deepEqual(actor,reviewer)
        assert.equal(source,library)
        return (async function*(){yield Buffer.from(item.kind)})()
      },
    }
    const open=(user=reviewer,source=reader)=>desk(user,source).materials(dealId)
    const unavailable={...limits,canSpend:false,canPrint:false,canReuse:false,state:'hold'}
    assert.deepEqual(await desk(reviewer).materials(dealId),unavailable)
    assert.deepEqual(await open({...reviewer,actorId:id(860)}),unavailable)
    assert.deepEqual(await open(sales),unavailable)
    assert.deepEqual(await open(director),unavailable)
    const wrong={...grants[0],use:'internal-text'}
    const textOnly={...reader,permissions:async()=>({...rights,materials:[wrong]})} as unknown as CreativeAssetReader
    assert.deepEqual(await open(reviewer,textOnly),unavailable)
    for(const change of [{clientId:id(860)},{brandId:id(861)},{reviewerId:id(862)},{writerId:id(863)},
      {adoptedVersion:3},{adoptedSeal:'0'.repeat(64)},{medium:'banner'},{requestId:first.eventId}]){
      const stale={...rights,subject:{...subject,...change}}
      assert.deepEqual(await open(reviewer,{...reader,permissions:async()=>stale}),unavailable)
    }
    assert.equal(reads,0)
    const result=await open()
    assert.ok(result.state==='available'&&result.use==='internal-review'&&result.validUntil===expires&&
      result.adoptedRevision===3&&!result.canPublish&&!result.canPrint&&!result.canSpend&&!result.canReuse)
    assert.deepEqual(result.materials,[{kind:'3d',revision:4},{kind:'video',revision:3},{kind:'photo',revision:2}])
    assert.doesNotMatch(JSON.stringify(result),/private-|sha256|adoptedSeal|actorId|campaignId|https?:|\btext\b/)
    assert.deepEqual(await open(reviewer,{...reader,originals:async()=>null}),unavailable)
    for(const change of [{sha256:'f'.repeat(64)},{revision:5},{permissionRevision:1},{reference:files[0].reference}]){
      const replaced=structuredClone(library.materials)
      Object.assign(replaced[0],change)
      assert.deepEqual(await open(reviewer,{...reader,originals:async()=>({...library,materials:replaced})}),unavailable)
    }
    const stop=new AbortController()
    assert.deepEqual(await open(reviewer,{...reader,content:async()=>null}),unavailable)
    assert.deepEqual(await open(reviewer,{...reader,permissions:async()=>({...rights,invalidated:stop.signal}),
      originals:async()=>{stop.abort();return library}}),unavailable)
    assert.deepEqual(await open(reviewer,{...reader,originals:async()=>{assetTime=at+3000;return library}}),unavailable)
    assetTime=at
    assert.deepEqual(await open(reviewer,{...reader,originals:async()=>{brandMatches=false;return library}}),unavailable)
    brandMatches=true
    assert.deepEqual([expenseReads,version],[0,6])
    assert.deepEqual((await store.current(reviewer,campaignId))?.link,saved)
  })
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
      revision:costs.revision,read:()=>({...costs.read(),job:creativeTicket(draft,sales.actorId,campaignId),period,facts:financial,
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
  assert.deepEqual(await desk(reviewer).recheck(dealId),blocked)
}
