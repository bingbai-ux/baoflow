import assert from 'node:assert/strict'
import test from 'node:test'
import { bindCommunicationRecords,bindFactoryLinkMatch,bindIssuedCommunication,createCommunicationInbox,
  type CommunicationGuard, type CommunicationIssuers, type CommunicationReader, type CommunicationSources,
  type FactoryReplyRecords, type ScheduledContact } from '../src/lib/growth/communication'
import { createSalesCase } from '../src/lib/growth/sales-case'
import { createCaseNext,readCaseSalesRecord, type CaseOperationSource } from '../src/lib/growth/operations-sales'
import { bindSalesFollow } from '../src/lib/growth/sales-follow'
import type { SalesRuntime } from '../src/lib/growth/workflow'
import { bindIssuedSales, connectAssignedSales, createAssignedSalesCase, type AssignedSales } from '../src/lib/growth/sales-owner'
import type { staffForLeads } from '../src/lib/leads/repository'
import { id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { lead, sales } from './fixtures/standard-cup'

type Evidence=NonNullable<Awaited<ReturnType<CommunicationReader['original']>>>
const dealId=id(901),actorId=sales.actorId,receivedAt=Date.now()-60000
const target={dealId,lead:{...lead,version:3},requestId:id(902),evidenceVersion:2}
const key={actorId,target,draftId:id(903),receivedAt,brandVersion:'brand-1'}
const attempt={id:id(904),revision:3,communication_id:id(908)}
const request={id:id(911),receipt_id:attempt.id,provider_id:'synthetic-outbound'}
const arrival=(state:'delivered'|'undelivered')=>({request,
  result:{provider_id:request.provider_id,resultRef:'synthetic-event',state,at:receivedAt+30}})
const date=(offset:number)=>new Date(receivedAt+offset).toISOString()
const outgoing={id:attempt.communication_id,deal_id:dealId,author_user_id:String(actorId),
  author_role:'staff',channel:'email',occurred_at:date(20)}
const reply={id:id(910),updatedAt:date(41),matchedBy:actorId,channel:'email',
  inbound:{id:id(912),email_id:'synthetic-inbound'},receipt_id:attempt.id} as const
const client={party:'client',purpose:'growth',language:'ja',recipientId:lead.contactId,attachments:[]} as const
const factory={party:'factory',purpose:'order',language:'zh',recipientId:id(905),orderId:id(906),attachments:[]} as const
const restrictions={canContact:false,canOrder:false,canSend:false,canRetry:false} as const
const noResend='再送せず受付・到達と相手の記録を確認'
const empty={link:null,submission:null,arrival:null,reply:null,manual:null}
const denied={...restrictions,state:'hold',next:'担当・利用許可・連絡記録を再確認',history:null}
const assignment={ownerId:actorId,reviewerId:reviewer.actorId,target,requestId:key.draftId}
// The existing follow event for this handoff, not the intake or draft ID.
const scheduleId='a9449003-038e-8a05-aef0-a6e18ce83e77'

// Synthetic projections of the existing reads only. There is no sender,
// receipt writer or access to a database in this exercise.
function exercise(scheduled=false){
  const version=scheduled?4:3,dueOn=scheduled?'2027-02-04':null
  const revoked=new AbortController()
  const s={actor:actorId as string,owner:actorId as string,permission:'allowed',role:'sales',evidenceVersion:2,handed:true,
    evidence:{key,version:1,invalidated:revoked.signal,permission:'allowed',approved:client,recorded:client,
      linkId:null,attempt:null,arrival:null,reply:null,manual:null} as Evidence,
    submission:null as null|'accepted'|'unknown'|'rejected'|'attempting',authorRole:'staff',
    customer:{id:dealId,client_id:String(lead.clientId),contact_id:String(lead.contactId),
      sales_user_id:String(actorId),archived_at:null,person:{id:String(lead.contactId),client_id:String(lead.clientId)}},
    mailFactory:null as string|null,newer:null as {revision:number;state:string;at:string}|null,
    handoffSource:null as string|null,recent:[] as {id:string;party:string;ownerId:string|null;subject:string;subjectId:string}[],
    outgoing:{...outgoing} as typeof outgoing|null,link:{expires_at:date(3600000),status:'active'},
    related:false,inbound:reply.inbound.email_id as string,reads:0,change:()=>{},sql:[] as string[]}
  const db={
    rpc(name:string){
      if(name==='phase1_lead_growth')return {data:s.permission,error:null}
      if(name==='phase1_lead_evidence')return {data:{revision:s.evidenceVersion,decision:s.permission,
        leadVersion:version,contacts:[{id:lead.contactId}]},error:null}
      if(name==='phase1_talk_status'){
        const data=s.submission?[{party:s.mailFactory?'factory':'client',factoryId:s.mailFactory,
          revision:attempt.revision,state:s.submission,at:date(10),...s.newer}]:[]
        return {data,error:null}
      }
      if(name==='phase1_handoff_details')return {error:null,data:{
        audience:'staff',readonly:false,dates:[],moreDates:false,dateId:null,unresolvedParties:[],
        tasks:[],recent:s.recent,staff:[],scopes:[],notices:[],lastChat:{},proposalNotice:null,
        summary:{desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,etaOn:null,etaFrom:null,
          actualOn:null,proposedOn:null,updatedAt:date(0),nextUpdateAt:null,risk:false,partial:false,
          planCount:0,receivedCount:0,criteriaClient:lead.clientId,openCount:0,next:null}}}
      assert.equal(name,'phase1_followup_review')
      return {eq(){return this},order(){return this},range(){return {data:[],count:0,error:null}}}
    },
    from(table:string){
      const rows:Record<string,unknown>={
        profiles:{role:s.role},sales_lead_deals:{lead_id:lead.leadId,linked_by:actorId,linked_at:date(-500),
          channel:'assisted',term_revision:null},
        sales_lead_queue:{owner_id:s.owner,client_id:lead.clientId,version,phase:'deal',due_on:dueOn,source:'web'},
        sales_leads:{version,created_by:actorId,created_at:date(-900),qualified_at:date(-700)},
        sales_lead_events:{version:3,actor_id:actorId,action:'project',created_at:date(-500)},
        sales_lead_cases:{archived:false,mismatched:false,missing_evidence:false,quoted:false,agreed:false,
          linked_at:date(-500),term_revision:null,referral_check:null},
        deals:{id:dealId,client_id:lead.clientId,contact_id:lead.contactId,sales_user_id:s.owner,updated_at:date(0),archived_at:null},
        factory_purchase_orders:{id:factory.orderId,deal_id:dealId,factory_id:factory.recipientId,status:'ordered',
          agreement_revision:id(978),spec_revision:id(979)},
        talk_links:{id:id(907),deal_id:dealId,factory_id:factory.recipientId,created_by:actorId,
          created_at:date(1),...s.link},
        phase1_talk_receipts:{...attempt,deal_id:dealId,created_by:actorId,party:s.mailFactory?'factory':'client',factory_id:s.mailFactory,
          handoff_source:s.handoffSource,status:s.submission,created_at:date(10),finished_at:s.submission==='attempting'?null:date(20),
          communication_id:s.submission==='accepted'?id(908):null,outgoing:s.submission==='accepted'?s.outgoing:null},
        inbound_mails:{...reply.inbound,email_id:s.inbound,deal_id:dealId,party:s.mailFactory?'factory':'client',
          communication_id:reply.id,received_at:date(40)},
        deal_communications:s.evidence.reply?{id:id(910),deal_id:dealId,author_user_id:null,
          author_role:s.evidence.reply.channel==='link'||s.mailFactory?'factory':'client',
          channel:s.evidence.reply.channel,occurred_at:date(40),updated_at:date(41),delivery:null}:
          {id:id(909),deal_id:dealId,author_user_id:actorId,author_role:s.authorRole,
          channel:'email',occurred_at:date(1),updated_at:date(2),delivery:s.related?{id:attempt.id}:null},
      }
      return {select(fields:string){
          assert.doesNotMatch(fields,/body|subject|token|address|provider_id/)
          if(table==='phase1_talk_receipts')assert.ok(fields.includes('handoff_source')&&fields.includes(
            'outgoing:deal_communications!communication_id(id,deal_id,author_user_id,author_role,channel,occurred_at)'))
          if(table==='phase1_talk_receipts'&&fields.includes('customer:deals!deal_id(')&&
            fields.includes('person:client_contacts!contact_id(id,client_id)'))
            Object.assign(rows[table] as object,{customer:structuredClone(s.customer)})
          return this
        },
        eq(){return this},is(){return this},in(){return this},gte(){return this},lte(){return this},order(){return this},
        limit(n:number){return n===1?{error:null,count:version,data:[{version,owner_id:s.owner}]}:
          {error:null,count:2,data:[{version:1,action:'open',actor_id:actorId,request_id:target.requestId,
            created_at:date(-900),deal_id:null},{version:2,action:'start',created_at:date(-700),deal_id:null}]}},
        not(){return {error:null,count:0}},
        maybeSingle(){assert.ok(rows[table]);return {error:null,data:rows[table]}}}
    },
  }
  const identify=(async()=>({actor:s.actor,db})) as unknown as typeof staffForLeads
  const ownerDb={
    async query<T>(sql:string){
      s.sql.push(sql)
      const row=sql.includes('as lead, o.request_id')?{...target,lead:{...target.lead,version}}:
        sql.includes('from sales_lead_queue q')?{owner:s.owner,permission:s.permission,evidenceVersion:2,
          recordedAt:date(-500),agreed:false}:
        scheduled&&sql.includes('k.payload as assignment')&&sql.includes("k.result->>'followId'")?
          {assignment,registered:true}:
        scheduled&&sql.includes('j.request_id::text as handoff')?
          {handoff:key.draftId,schedule:scheduleId,handed:receivedAt}:
        scheduled&&sql.includes('select e.next_action,e.due_on')?
          {next_action:'原案件で数量を確認',due_on:dueOn}:
        scheduled?null:
        sql.includes('as draft_id')?{lead_id:lead.leadId,client_id:lead.clientId,contact_id:lead.contactId,
          version:3,intake_id:target.requestId,draft_id:key.draftId,claimed:true,result_id:key.draftId,
          status:'done',attempts:1,lease_until:null}:null
      return {rows:(row?[structuredClone(row)]:[]) as T[]}
    },
  }
  const reader:CommunicationReader={
    ownerDb:async actor=>actor===actorId?ownerDb:null,
    async salesResult(deal){
      assert.equal(deal,dealId)
      return {state:'recorded',revision:3,decision:'recommend',receivedAt:s.handed?receivedAt:null,
        brandVersion:key.brandVersion,recordedAt:receivedAt-1,rightsUntil:date(3600000),unconfirmed:[],
        action:'brief',reason:null,dueOn:null,next:'sales',canReuse:false,canContact:false,canOrder:false}
    },
    async original(scope){
      assert.deepEqual(scope,key)
      s.reads++
      s.change()
      return s.evidence
    },
  }
  const check=()=>createCommunicationInbox(reader,identify).review(dealId)
  return {s,check,reader,revoked,identify,ownerDb}
}

test('営業本人の連絡照会 | 未接続・別のログイン・割当欠落では外部の許可や未送信の証拠を読まない',async()=>{
  const {s,identify,ownerDb,reader}=exercise()
  let writes=0
  const forbidden=async():Promise<never>=>{writes++;throw Error('照会のみ')}
  const bound=(communication?:CommunicationReader['original'])=>connectAssignedSales({
    ownerId:actorId,dealId,db:{...ownerDb,transaction:run=>run(ownerDb)},current:()=>new AbortController().signal,
    policy:pilot,planner:mockPlanner,evidence:forbidden,budget:forbidden,expense:forbidden,delivery:forbidden,
    communication,
  }).communication(identify)
  assert.deepEqual(await bound(),denied)
  s.actor=reviewer.actorId
  assert.deepEqual(await bound(reader.original),denied)
  assert.equal(s.sql.length,0)
  s.actor=actorId
  assert.deepEqual(await bound(reader.original),denied)
  assert.ok(s.sql.some(sql=>sql.includes('k.payload as assignment')))
  assert.deepEqual([s.reads,writes],[0,0])
})

test('営業相談 | 本人の受付から連絡を再照会。社内引取、手動記録、送信受付、到達、返信を区別し停止・移管時は非開示',async()=>{
  const {s,reader,ownerDb,identify}=exercise()
  let writes=0
  const forbidden=async():Promise<never>=>{writes++;throw Error('照会のみ')}
  const source={db:{...ownerDb,transaction:<T>(run:(db:typeof ownerDb)=>Promise<T>)=>run(ownerDb)},
    current:()=>new AbortController().signal,policy:pilot,planner:mockPlanner,
    evidence:forbidden,budget:forbidden,expense:forbidden,delivery:null,communication:reader.original}
  const input={action:'communication',dealId} as const,held={state:'hold',action:null}
  const assigned=createAssignedSalesCase(async()=>source,identify)
  const forged={...input,attempt}
  assert.deepEqual(await assigned(forged),held)
  assert.deepEqual(await assigned(input),denied) // no registered workflow ticket
  assert.equal(s.reads,0)
  // Supply only the synthetic review result for a registered ticket. Use
  // the same session, actual intake, communication reads and restrictions.
  const read=()=>createSalesCase(async()=>({
    ...connectAssignedSales({...source,ownerId:actorId,dealId}),
    communication:(login,edition)=>createCommunicationInbox(reader,login).review(dealId,edition),
  }),identify)(input)
  const review={...restrictions,state:'review',next:'案件の連絡履歴を確認'}
  s.evidenceVersion=3
  assert.deepEqual(await read(),denied)
  assert.equal(s.reads,0)
  s.evidenceVersion=2
  assert.deepEqual(await read(),{...review,history:empty})
  s.evidence={...s.evidence,manual:{id:id(909),updatedAt:date(2)}}
  assert.deepEqual(await read(),{...review,history:{...empty,manual:'recorded'}})
  s.submission='accepted'
  s.evidence={...s.evidence,manual:null,attempt}
  assert.deepEqual(await read(),{...denied,next:noResend,history:{...empty,submission:'accepted'}})
  s.evidence={...s.evidence,arrival:arrival('delivered'),
    reply}
  assert.deepEqual(await read(),{...review,history:{...empty,submission:'accepted',arrival:'delivered',reply:'matched'}})
  s.role='admin'
  assert.deepEqual(await read(),held)
  s.role='sales'
  s.change=()=>s.permission='stopped'
  assert.deepEqual(await read(),denied)
  assert.deepEqual(await read(),held)
  s.permission='allowed'
  s.change=()=>s.owner=reviewer.actorId
  assert.deepEqual(await read(),denied)
  assert.deepEqual(await read(),held)
  assert.equal(writes,0)
})

test('営業の次の一手 | 受付で送信を断定せず、手動・到達・返信の事実だけを案内。同じ内容でも版の更新は保留',async()=>{
  const {reader,identify,s,revoked}=exercise()
  const saved=await reader.salesResult(dealId)
  assert.ok(saved.state==='recorded')
  const inbox=createCommunicationInbox(reader,identify)
  const guards:CommunicationGuard[]=[]
  const check=()=>inbox.guidance(dealId,saved,guard=>guards.push(guard))
  const action='案件の連絡記録を確認してください'
  assert.deepEqual(await check(),{note:'社内引取済み。送信・到達は未確認',action})
  s.evidence={...s.evidence,manual:{id:id(909),updatedAt:date(2)}}
  assert.deepEqual(await check(),{note:'社内引取済み。送信・到達は未確認。手動記録あり',action})
  s.submission='accepted'
  s.evidence={...s.evidence,manual:null,attempt}
  assert.deepEqual(await check(),{note:'社内引取済み。送信受付済み。送信・到達は未確認',action:noResend})
  s.evidence={...s.evidence,arrival:arrival('delivered')}
  assert.deepEqual(await check(),{note:'社内引取済み。送信受付済み。到達確認済み',action})
  s.evidence={...s.evidence,reply}
  assert.deepEqual(await check(),{note:'社内引取済み。送信受付済み。到達確認済み。返信照合済み',
    action:'案件の返信を確認してください'})
  assert.equal(await inbox.guidance(dealId,{...saved,receivedAt:receivedAt-1}),null)
  const guard=guards.at(-1)!
  assert.equal(await guard.reread(),true)
  s.evidence={...s.evidence,version:2}
  assert.equal(await guard.reread(),false)
  assert.equal(guard.current(),false)
  await check()
  const transferred=guards.at(-1)!
  const before=s.reads
  s.owner=reviewer.actorId
  assert.equal(await transferred.reread(),false)
  assert.equal(s.reads,before)
  revoked.abort()
  assert.equal(transferred.current(),false)
  assert.equal(await check(),null)
})

test('連絡 | 引取、手動、工場用リンク、送信受付、到達はそれぞれ別の記録。未達や不明は再送しない',async()=>{
  const {s,check,reader,identify}=exercise()
  const handoff=await reader.salesResult(dealId)
  assert.ok(handoff.state==='recorded')
  const inbox=createCommunicationInbox(reader,identify)
  const guidance=()=>inbox.guidance(dealId,handoff)
  s.handed=false
  assert.deepEqual(await check(),denied)
  assert.equal(s.reads,0)
  s.handed=true
  const review={...restrictions,state:'review',next:'案件の連絡履歴を確認'}
  assert.deepEqual(await check(),{...review,history:empty})
  s.evidence={...s.evidence,manual:{id:id(909),updatedAt:date(2)}}
  assert.deepEqual(await check(),{...review,history:{...empty,manual:'recorded'}})
  s.authorRole='factory'
  assert.deepEqual(await check(),denied)
  s.authorRole='staff'
  s.related=true
  assert.deepEqual(await check(),denied)
  s.evidence={...s.evidence,manual:null,approved:factory,recorded:factory,linkId:id(907)}
  assert.deepEqual(await check(),{...review,history:{...empty,link:'created'}})
  assert.equal((await guidance())?.action,'案件の連絡記録を確認してください')
  s.link.status='cancelled'
  assert.equal((await guidance())?.action,noResend)
  s.link={expires_at:date(50),status:'active'}
  assert.equal((await guidance())?.action,noResend)
  s.evidence={...s.evidence,approved:client,recorded:client,linkId:null,attempt}
  for(const submission of ['attempting','rejected','unknown','accepted'] as const){
    s.submission=submission
    s.evidence={...s.evidence,attempt:submission==='accepted'?attempt:{...attempt,communication_id:null}}
    assert.deepEqual(await check(),{...denied,next:noResend,history:{...empty,submission}})
    assert.equal((await guidance())?.action,noResend)
  }
  s.evidence={...s.evidence,arrival:arrival('undelivered')}
  assert.deepEqual(await check(),{...denied,next:noResend,
    history:{...empty,submission:'accepted',arrival:'undelivered'}})
  assert.equal((await guidance())?.action,noResend)
  s.evidence={...s.evidence,arrival:arrival('delivered')}
  assert.deepEqual(await check(),{...review,history:{...empty,submission:'accepted',arrival:'delivered'}})
  assert.equal((await guidance())?.action,'案件の連絡記録を確認してください')
  s.evidence={...s.evidence,arrival:null,reply}
  assert.deepEqual(await guidance(),{note:'社内引取済み。送信受付済み。送信・到達は未確認。返信照合済み',action:noResend})
  s.permission='stopped'
  assert.equal(await guidance(),null)
  s.permission='allowed'
  s.owner=reviewer.actorId
  assert.equal(await guidance(),null)
})

test('連絡 | 本人・担当・停止・原本の取消・対象の差替えで履歴も保留',async()=>{
  for(const change of ['login','owner','consent','revoked','permission','draft','files','recipient']){
    const {s,check,revoked}=exercise()
    s.change=()=>{
      if(s.reads!==1)return
      if(change==='login')s.actor=reviewer.actorId
      if(change==='owner')s.owner=id(910)
      if(change==='consent')s.permission='stopped'
      if(change==='revoked')revoked.abort()
      if(change==='permission')s.evidence={...s.evidence,permission:'unknown'}
      if(change==='draft')s.evidence={...s.evidence,key:{...key,draftId:id(912)}}
      if(change==='files')s.evidence={...s.evidence,recorded:{...client,attachments:[id(913)]}}
      if(change==='recipient')s.evidence={...s.evidence,recorded:{...client,recipientId:id(914)}}
    }
    assert.deepEqual(await check(),denied,change)
    assert.ok(s.reads>0)
  }
})

test('受付と送信記録 | 原本の欠測・別の担当や案件・異なるメールは保留し再照会でも照合する',async()=>{
  const {reader,s,check}=exercise()
  s.submission='accepted'
  s.evidence={...s.evidence,attempt}
  reader.original=bindCommunicationRecords({attribution:reader.original})
  assert.deepEqual((await check()).history,{...empty,submission:'accepted'})
  s.outgoing=null
  assert.deepEqual(await check(),denied)
  for(const replacement of [{id:id(954)},{deal_id:id(955)},{author_user_id:reviewer.actorId},
    {author_role:'client'},{channel:'phone'},{occurred_at:date(20).replace('Z','001Z')}]){
    s.outgoing={...outgoing,...replacement}
    assert.deepEqual(await check(),denied)
  }
  s.outgoing={...outgoing}
  s.evidence={...s.evidence,reply}
  let reads=0
  s.change=()=>{if(++reads===2)s.outgoing=null}
  assert.deepEqual(await check(),denied)
  assert.equal(reads,2)
})

test('連絡原本 | 発行元不明は受付まで。原受付・配信番号・受信記録の一致だけを本人に返す',async()=>{
  const {reader,identify,s}=exercise()
  s.submission='accepted'
  s.evidence={...s.evidence,attempt}
  const attribution=reader.original
  const check=()=>createCommunicationInbox(reader,identify).review(dealId)
  reader.original=bindCommunicationRecords({attribution})
  const accepted={...empty,submission:'accepted'}
  assert.deepEqual((await check()).history,accepted)
  const receipt=arrival('delivered')
  const revoked=new AbortController()
  let evidence:typeof receipt|null=null,reads=0
  reader.original=bindCommunicationRecords({attribution,async delivery(scope,row){
    reads++
    assert.deepEqual(scope,key)
    assert.deepEqual(row,attempt)
    return evidence&&{...evidence,invalidated:revoked.signal}
  }})
  assert.deepEqual((await check()).history,accepted)
  evidence={...receipt,request:{...request,receipt_id:id(950)}}
  assert.deepEqual(await check(),denied)
  evidence={...receipt,result:{...receipt.result,provider_id:'unrelated'}}
  assert.deepEqual(await check(),denied)
  evidence=receipt
  s.evidence={...s.evidence,reply:{...reply,receipt_id:id(951)}}
  assert.deepEqual(await check(),denied)
  s.evidence={...s.evidence,reply}
  s.inbound='unrelated'
  assert.deepEqual(await check(),denied)
  s.inbound=reply.inbound.email_id
  const valid=await check()
  assert.deepEqual(valid.history,{...accepted,arrival:'delivered',reply:'matched'})
  assert.doesNotMatch(JSON.stringify(valid),/synthetic|receipt_id|provider_id|email_id|20000000/)
  const before=reads
  s.owner=reviewer.actorId
  assert.deepEqual(await check(),denied)
  s.owner=actorId
  s.permission='stopped'
  assert.deepEqual(await check(),denied)
  assert.equal(reads,before)
  s.permission='allowed'
  revoked.abort()
  assert.deepEqual(await check(),denied)
})

function salesDesk({reader,ownerDb,identify}:ReturnType<typeof exercise>,communication:AssignedSales['communication'],
  current?:AssignedSales['current']){
  const assigned=new AbortController()
  const forbidden=async():Promise<never>=>assert.fail('受付の照会だけ')
  const source:AssignedSales={
    ownerId:actorId,dealId,db:{...ownerDb,transaction:run=>run(ownerDb)},current:current??(()=>assigned.signal),
    policy:pilot,planner:mockPlanner,evidence:forbidden,budget:forbidden,expense:forbidden,delivery:null,
    communication,
  }
  const {runtime}=connectAssignedSales(bindIssuedSales(assignment,()=>source))
  const original=runtime.communication!
  // Only the registered handoff is synthetic. Read attribution through the
  // assigned owner's runtime and constrain the lookup to the intake edition.
  const inbox=(login:typeof identify)=>createCommunicationInbox({...reader,original},login)
  const desk=createSalesCase(async()=>({runtime,follow:null,
    communication:(login,edition)=>inbox(login).review(dealId,edition)}),identify)
  const read=()=>desk({action:'communication',dealId})
  return {read,original,assigned,inbox}
}

test('営業受付 | 担当の発行元を直接接続。受付だけでは到達・返信は保留、停止・任命失効後は非開示',async()=>{
  const session=exercise(),{reader,s,identify}=session
  const {read,original,assigned,inbox}=salesDesk(session,{attribution:reader.original})
  s.submission='accepted'
  s.evidence={...s.evidence,attempt}
  assert.equal(await original({...key,actorId:reviewer.actorId}),null)
  assert.equal(s.reads,0)
  assert.deepEqual(await read(),{...denied,next:noResend,
    history:{...empty,submission:'accepted'}})
  assert.equal(s.reads,2)
  s.permission='stopped'
  assert.deepEqual(await read(),{state:'hold',action:null})
  assert.equal(s.reads,2)
  s.permission='allowed'
  const saved=await reader.salesResult(dealId)
  assert.ok(saved.state==='recorded')
  const guards:CommunicationGuard[]=[]
  await inbox(identify).guidance(dealId,saved,guard=>guards.push(guard))
  assert.equal(guards[0].current(),true)
  assigned.abort()
  assert.equal(guards[0].current(),false)
  assert.deepEqual(await read(),denied)
  assert.equal(s.reads,4)
})

test('G04/K06 | 最終引取照会で最初の任命が失効したら、同じ版に復帰していても受付を伏せる',async()=>{
  const session=exercise(),{reader,s}=session
  s.submission='accepted'
  s.evidence={...s.evidence,attempt}
  const grants:AbortController[]=[]
  const handoff=reader.salesResult
  reader.salesResult=async deal=>{
    const result=await handoff(deal)
    // The original server binding and second read are still active.
    if(s.reads===2)grants[1]?.abort()
    return result
  }
  const {read}=salesDesk(session,{attribution:reader.original},()=>{
    const grant=new AbortController()
    grants.push(grant)
    return grant.signal
  })
  assert.deepEqual(await read(),denied)
  assert.deepEqual(grants.map(row=>row.signal.aborted),[false,true,false])
  const fresh=await read()
  assert.ok('history' in fresh)
  assert.deepEqual(fresh.history,{...empty,submission:'accepted'})
})

test('G04/K06 | 発行元が未登録なら担当本人の受付と送信記録を照合。権限・版・登録の変更時は非開示',async()=>{
  const {reader,s,check,revoked}=exercise()
  s.submission='accepted'
  s.evidence={...s.evidence,attempt}
  const source={attribution:reader.original}
  reader.original=bindIssuedCommunication(source)
  const held={...restrictions,state:'hold',next:noResend,
    history:{...empty,submission:'accepted'}}
  s.owner=reviewer.actorId
  assert.deepEqual(await check(),denied)
  assert.equal(s.reads,0)
  s.owner=actorId
  assert.deepEqual(await check(),held)
  assert.equal(s.reads,2)
  reader.original=bindIssuedCommunication({attribution:async()=>({key,version:1,invalidated:revoked.signal,
    permission:'allowed',approved:client,recorded:client,attempt,linkId:null,manual:null})})
  assert.deepEqual(await check(),held)
  s.outgoing=null
  assert.deepEqual(await check(),denied)
  s.outgoing=outgoing
  for(const evidence of [{reply},{arrival:arrival('delivered')},{permission:'stopped' as const}]){
    reader.original=bindIssuedCommunication({attribution:async()=>({...s.evidence,...evidence})})
    assert.deepEqual(await check(),denied)
  }
  reader.original=bindIssuedCommunication({attribution:async()=>null})
  assert.deepEqual(await check(),denied)
  reader.original=bindIssuedCommunication(source)
  const second=s.reads+2
  s.change=()=>{if(s.reads===second)s.evidence={...s.evidence,version:2}}
  assert.deepEqual(await check(),denied)
  s.change=()=>{Object.assign(source,{match:undefined})}
  assert.deepEqual(await check(),denied)
  reader.original=bindIssuedCommunication(source)
  assert.deepEqual(await check(),denied)
  reader.original=bindIssuedCommunication({attribution:source.attribution})
  s.change=()=>revoked.abort()
  assert.deepEqual(await check(),denied)
})

test('G04/K06 | 連絡済み、未達、停止や照会失効時は別の未送信許可で対応予定を作れない',async()=>{
  const {reader,identify,s,ownerDb,revoked}=exercise()
  const assignment={ownerId:actorId,reviewerId:reviewer.actorId,target,requestId:key.draftId}
  const original=reader.original,provider=new AbortController(),match=new AbortController()
  const issued={key,attributionVersion:1,revision:1,attempt}
  let delivered:'delivered'|'undelivered'|null=null,checks=0,starts=0
  reader.original=bindIssuedCommunication({
    async attribution(k){
      const row=await original(k)
      return row&&{...row,reply:null}
    },
    async dispatch(){return {...issued,invalidated:provider.signal,request}},
    async outcome(){return delivered?{revision:1,invalidated:provider.signal,result:arrival(delivered).result}:null},
    async match(){return s.evidence.reply?{...issued,invalidated:match.signal,matchedBy:actorId,
      mail:{...reply.inbound,communication_id:reply.id},updatedAt:reply.updatedAt}:null},
  })
  const unused=async():Promise<never>=>assert.fail('未送信証明の照合だけ')
  const runtime:SalesRuntime={
    policy:pilot,planner:mockPlanner,communication:reader.original,
    ownerDb:unused,proposed:unused,reviewRequest:unused,materials:unused,
    storage:{registry:{find:async()=>assignment,register:unused,lockScope:unused,pin:unused,enqueue:unused},
      lock:unused,write:unused},
  }
  const active=bindSalesFollow(runtime,{
    async inspect(){checks++;return 'unsent'},
    async begin(){starts++;return null},
  },identify,async()=>({actor:{actorId,role:'sales'},db:{...ownerDb,transaction:run=>run(ownerDb)},target}),
  reader.salesResult,createCommunicationInbox(reader,identify).review)
  const form=await active.followUp(dealId)
  assert.equal(form.state,'ready')
  assert.equal(checks,1)
  const record=()=>active.recordFollowUp(dealId,{version:form.version,nextAction:'元の相談を社内で確認',dueOn:'2027-01-08'})
  s.submission='accepted'
  // Even missing attribution must not override #9's recorded acceptance.
  assert.equal((await record()).state,'hold')
  s.evidence={...s.evidence,attempt}
  for(const result of [null,'undelivered','delivered'] as const){
    delivered=result
    assert.equal((await active.followUp(dealId)).state,'hold')
    assert.equal((await record()).state,'hold')
  }
  s.evidence={...s.evidence,reply}
  assert.equal((await record()).state,'hold')
  s.submission=null
  s.evidence={...s.evidence,attempt:null,reply:null,permission:'stopped'}
  assert.equal((await record()).state,'hold')
  s.evidence={...s.evidence,permission:'allowed'}
  s.permission='stopped'
  assert.equal((await record()).state,'hold')
  s.permission='allowed'
  s.owner=reviewer.actorId
  assert.equal((await record()).state,'hold')
  s.owner=actorId
  assert.equal(checks,1)
  s.evidence={...s.evidence,version:2}
  assert.equal((await record()).state,'hold')
  const retained:Array<()=>boolean>=[]
  const fresh=await active.followUp(dealId,pin=>retained.push(pin))
  assert.equal(fresh.state,'ready')
  assert.notEqual(fresh.version,form.version)
  assert.equal(retained[0](),true)
  revoked.abort()
  assert.equal(retained[0](),false)
  assert.equal(starts,0)
  assert.ok(!s.sql.some(sql=>sql.includes('save_sales_lead_v1')))
})

test('G04/K06 | 受付・配信結果・担当の受信照合は別々に再読。旧版、別人と配信元の失効は保留',async()=>{
  const {reader,s,identify,check,revoked}=exercise()
  s.submission='accepted'
  s.evidence={...s.evidence,attempt,reply}
  const original=reader.original
  const sent=new AbortController(),outcome=new AbortController(),linked=new AbortController()
  const selected={key,attributionVersion:1,attempt,revision:1}
  const dispatch={...selected,invalidated:sent.signal,request}
  const event={revision:1,invalidated:outcome.signal,result:arrival('delivered').result}
  const match={...selected,matchedBy:actorId,invalidated:linked.signal,updatedAt:reply.updatedAt,
    mail:{...reply.inbound,communication_id:reply.id}}
  let results=0,matches=0
  const source:CommunicationIssuers={
    async attribution(k){
      const record=await original(k)
      assert.ok(record)
      return {...record,reply:null}
    },
    async dispatch(k){assert.deepEqual(k,key);return dispatch},
    async outcome(id){results++;assert.equal(id,request.provider_id);return event},
    async match(k){matches++;assert.deepEqual(k,key);return match},
  }
  const read=(changes:Partial<CommunicationIssuers>={})=>{
    reader.original=bindIssuedCommunication({...source,...changes})
    return check()
  }
  const accepted={...empty,submission:'accepted'}
  s.owner=reviewer.actorId
  assert.deepEqual(await read(),denied)
  assert.equal(s.reads,0)
  s.owner=actorId
  for(const change of [{key:{...key,actorId:reviewer.actorId}},{attempt:{...attempt,revision:2}},
    {request:{...request,receipt_id:id(961)}},{attributionVersion:2},{revision:0}]){
    assert.deepEqual(await read({dispatch:async()=>({...dispatch,...change})}),denied)
  }
  assert.deepEqual([results,matches],[0,0])
  assert.deepEqual(await read({dispatch:async()=>{throw Error('配信元を参照できません')}}),denied)
  assert.deepEqual((await read({dispatch:async()=>null,match:async()=>null})).history,accepted)
  assert.equal(results,0)
  assert.deepEqual(await read({match:async()=>undefined as never}),denied)
  assert.deepEqual((await read({outcome:async()=>null})).history,{...accepted,reply:'matched'})
  assert.deepEqual((await read({match:async()=>null})).history,{...accepted,arrival:'delivered'})
  assert.deepEqual(await read({outcome:async()=>({...event,result:{...event.result,provider_id:'other'}})}),denied)
  for(const change of [{matchedBy:reviewer.actorId},{attributionVersion:2},{attempt:{...attempt,communication_id:id(960)}},
    {updatedAt:date(42)},{mail:{...match.mail,email_id:request.provider_id}},{mail:{...match.mail,communication_id:id(960)}}]){
    assert.deepEqual(await read({match:async()=>({...match,...change})}),denied)
  }
  const result=await read()
  assert.deepEqual(result.history,{...accepted,arrival:'delivered',reply:'matched'})
  assert.doesNotMatch(JSON.stringify(result),/synthetic|dispatchRevision|outcomeRevision|replyRevision|20000000/)
  const review=await reader.salesResult(dealId)
  assert.ok(review.state==='recorded')
  const guards:CommunicationGuard[]=[]
  const observe=()=>createCommunicationInbox(reader,identify).guidance(dealId,review,g=>guards.push(g))
  assert.ok(await observe())
  event.revision++
  assert.equal(await guards[0].reread(),false)
  assert.ok(await observe())
  dispatch.revision++
  assert.equal(await guards[1].reread(),false)
  assert.ok(await observe())
  outcome.abort()
  assert.equal(guards[2].current(),false)
  assert.deepEqual(await read(),denied)
  const before=results
  assert.deepEqual(await read({dispatch:async()=>{revoked.abort();return dispatch}}),denied)
  assert.equal(results,before)
})

test('営業受付 | 工場への送信受付に明示した引継ぎだけを発注まで再照合。受付は到達や返信を証明しない',async()=>{
  const {s,reader,check}=exercise()
  reader.original=bindIssuedCommunication({attribution:reader.original})
  s.mailFactory=factory.recipientId
  s.submission='accepted'
  s.evidence={...s.evidence,approved:factory,recorded:factory,attempt}
  const task={id:id(971),party:'factory',ownerId:null,subject:'order',subjectId:factory.orderId}
  s.handoffSource=task.id
  s.recent=[{...task,id:id(972),subjectId:id(973)},task]
  assert.deepEqual(await check(),{...restrictions,state:'hold',next:noResend,
    history:{...empty,submission:'accepted'}})
  for(const change of [{subjectId:id(973)},{party:'client'},{subject:'deal'},{ownerId:reviewer.actorId}]){
    s.recent=[{...task,...change}]
    assert.deepEqual(await check(),denied)
  }
  s.recent=Array.from({length:20},(_,i)=>({...task,id:id(980+i)}))
  assert.deepEqual(await check(),denied)
  const second=s.reads+2
  s.recent=[task]
  s.change=()=>{if(s.reads===second)s.handoffSource=null}
  assert.deepEqual(await check(),denied)
})

test('営業受付 | 予定の確認前は現行引取の返信のみ。別の受付・連絡先移管・失効で保留',async()=>{
  const {s,reader,identify,revoked}=exercise()
  s.submission='accepted'
  s.evidence={...s.evidence,attempt,reply}
  let oldScheduleReads=0
  const inbox=createCommunicationInbox(reader,identify,async()=>{oldScheduleReads++;return null})
  const retained:CommunicationGuard[]=[]
  const read=(handoffId=key.draftId)=>inbox.review(dealId,{leadVersion:3,evidenceVersion:2},
    {handoffId,scheduleId:null,retain:guard=>retained.push(guard)})
  assert.deepEqual(await read(id(953)),denied)
  assert.equal(s.reads,0)
  assert.deepEqual(await read(),{...restrictions,state:'hold',next:noResend,
    history:{...empty,submission:'accepted',reply:'matched'}})
  s.customer.person.client_id=id(954)
  assert.deepEqual(await read(),denied)
  s.customer.person.client_id=lead.clientId
  revoked.abort()
  assert.equal(retained.length,1)
  assert.equal(retained[0].current(),false)
  assert.deepEqual(await read(),denied)
  assert.equal(oldScheduleReads,0)
})

test('営業受付 | 予定と同じ顧客メールだけで受付・到達・返信を区別し、連絡先の会社変更や撤回で履歴を伏せる',async()=>{
  const {s,ownerDb,identify,reader}=exercise(true)
  const assigned=new AbortController(),linked=new AbortController(),sent=new AbortController()
  const closed=async():Promise<never>=>assert.fail('照会のみ')
  let clientMail:ScheduledContact['clientMail']
  const source:AssignedSales={ownerId:actorId,dealId,db:{...ownerDb,transaction:run=>run(ownerDb)},
    policy:pilot,planner:mockPlanner,current:()=>assigned.signal,evidence:closed,budget:closed,expense:closed,delivery:null,
    communication:{attribution:reader.original}}
  const resolve=async()=>bindIssuedSales(assignment,()=>source)
  const record=()=>readCaseSalesRecord(dealId,()=>resolve,identify)
  const saved=await record()
  assert.ok(saved.state==='recorded'&&saved.schedule.requestId===scheduleId&&saved.handoff.requestId===key.draftId)
  assert.equal(saved.history,null)
  assert.ok(!('action' in saved))
  const page=()=>createCaseNext(null,identify,{includeOrigin:true,assignment:()=>resolve})(dealId)
  const summary=await page()
  assert.equal(summary.next?.action,'相談に記録した次の対応を確認')
  assert.equal(summary.next?.dueOn,saved.dueOn)
  source.scheduledContact=async ids=>{
    assert.deepEqual(ids,{actorId,dealId,handoffId:key.draftId,scheduleId})
    return {key,revision:1,scheduleId,rightsUntil:date(3600000),invalidated:linked.signal,clientMail}
  }
  assert.deepEqual(await record(),{...saved,history:empty})
  s.submission='accepted'
  s.evidence={...s.evidence,attempt}
  assert.deepEqual(await record(),saved)
  const matched={attributionVersion:1,attempt,handoffSource:null}
  for(const change of [{attempt:{...attempt,id:id(976)}},{attempt:{...attempt,revision:4}},
    {attempt:{...attempt,communication_id:id(977)}},{attributionVersion:2},{handoffSource:id(978)}]){
    clientMail={...matched,...change}
    assert.deepEqual(await record(),saved)
  }
  clientMail=matched
  s.newer={revision:attempt.revision+1,state:'accepted',at:date(50)}
  assert.deepEqual(await record(),{...saved,history:{...empty,submission:'accepted'},action:noResend})
  assert.deepEqual(await page(),{...summary,next:{...summary.next,action:noResend,reason:'相談記録'}})
  const issued={key,attributionVersion:1,revision:2,attempt,invalidated:sent.signal}
  s.evidence={...s.evidence,reply}
  source.communication={
    async attribution(k){const row=await reader.original(k);return row&&{...row,reply:null}},
    async dispatch(){return {...issued,request}},
    async outcome(){return {revision:3,invalidated:sent.signal,result:arrival('delivered').result}},
    async match(){return {...issued,matchedBy:actorId,updatedAt:reply.updatedAt,
      mail:{...reply.inbound,communication_id:reply.id}}},
  }
  const found={...saved,history:{...empty,submission:'accepted',arrival:'delivered',reply:'matched'}}
  assert.deepEqual(await record(),found)
  assert.deepEqual(await page(),summary)
  const last=s.reads+2
  s.change=()=>{if(s.reads===last)s.customer.person.client_id=id(979)}
  assert.deepEqual(await record(),saved)
  assert.equal(s.reads,last)
  s.customer.person.client_id=lead.clientId
  assert.deepEqual(await record(),found)
  linked.abort()
  assert.deepEqual(await record(),saved)
  assert.deepEqual(await page(),summary)
})

test('営業受付 | 予定保存後も元の引取と発注だけで受付・到達・返信を再読。担当、許諾、対応版の変化で保留',async()=>{
  const {s,ownerDb,identify,reader}=exercise(true)
  s.mailFactory=factory.recipientId
  s.submission='accepted'
  s.evidence={...s.evidence,approved:factory,recorded:factory,attempt,reply}
  const task={id:id(971),party:'factory',ownerId:null,subject:'order',subjectId:factory.orderId}
  s.handoffSource=task.id
  s.recent=[task]
  const assigned=new AbortController(),linked=new AbortController(),sent=new AbortController()
  const issued={key,attributionVersion:1,revision:2,attempt,invalidated:sent.signal}
  let revision=2,observed=scheduleId,forbidden=0
  const closed=async():Promise<never>=>{forbidden++;throw Error('照会のみ')}
  const source:AssignedSales={ownerId:actorId,dealId,db:{...ownerDb,transaction:run=>run(ownerDb)},
    policy:pilot,planner:mockPlanner,current:()=>assigned.signal,evidence:closed,budget:closed,expense:closed,delivery:closed,
    communication:{
      async attribution(k){const row=await reader.original(k);return row&&{...row,reply:null}},
      async dispatch(){return {...issued,request}},
      async outcome(){return {revision:3,invalidated:sent.signal,result:arrival('delivered').result}},
      async match(){return {...issued,matchedBy:actorId,updatedAt:reply.updatedAt,
        mail:{...reply.inbound,communication_id:reply.id}}},
    }}
  const resolve=async()=>bindIssuedSales(assignment,()=>source)
  const consult=createAssignedSalesCase(resolve,identify)
  const read=()=>consult({action:'communication',dealId})
  const route:CaseOperationSource=(actor,selected)=>actor===actorId&&selected===dealId?resolve:null
  const record=()=>readCaseSalesRecord(dealId,route,identify)
  const page=()=>createCaseNext(null,identify,{includeOrigin:true,assignment:route})(dealId)
  const summary={status:'review',canSend:false,canContact:false,canOrder:false,reminder:null,
    section:{kind:'sales',channel:'assisted',source:'web'},next:{party:'us',action:'相談に記録した次の対応を確認',
      reason:'営業担当が記録した次の対応',dueOn:'2027-02-04',zone:'Asia/Tokyo',path:'/leads/'+lead.leadId}}
  const hidden={state:'hold',action:null}
  const saved={...restrictions,state:'recorded',leadId:lead.leadId,leadVersion:4,dueOn:'2027-02-04',
    handoff:{state:'saved',requestId:key.draftId},schedule:{state:'saved',requestId:scheduleId},history:null}
  assert.deepEqual(await readCaseSalesRecord(dealId,()=>'ordinary',identify),hidden)
  assert.deepEqual(await record(),saved)
  assert.deepEqual(await page(),summary)
  assert.deepEqual(await read(),denied)
  assert.equal(s.reads,0)
  const matchedOrder={orderId:factory.orderId,factoryId:factory.recipientId,agreementRevision:id(978),
    specRevision:id(979),attributionVersion:1,handoffSource:task.id,attempt,linkId:null}
  let order:typeof matchedOrder|undefined
  source.scheduledContact=async ids=>{
    assert.deepEqual(ids,{actorId,dealId,handoffId:key.draftId,scheduleId})
    return {key,revision,scheduleId:observed,rightsUntil:date(3600000),invalidated:linked.signal,order}
  }
  const found={...restrictions,state:'review',next:'案件の連絡履歴を確認',
    history:{...empty,submission:'accepted',arrival:'delivered',reply:'matched'}}
  // The same draft can have more than one correspondence. A schedule
  // alone does not select the later mail, order edition or completed task.
  assert.deepEqual(await record(),saved)
  for(const change of [{specRevision:id(982)},{agreementRevision:id(983)},{handoffSource:id(984)},
    {attempt:{...attempt,revision:4}},{attributionVersion:2}]){
    order={...matchedOrder,...change}
    assert.deepEqual(await record(),saved)
  }
  order=matchedOrder
  assert.deepEqual(await read(),found)
  assert.deepEqual(await record(),{...saved,history:found.history})
  const before=s.reads
  // Use the verified record on the case, without giving the summary any
  // receipt IDs, contact history, personal instructions or second action.
  assert.deepEqual(await page(),summary)
  assert.ok(s.reads>before)
  observed=id(980)
  assert.deepEqual(await read(),denied)
  assert.deepEqual(await record(),saved)
  observed=scheduleId
  s.recent=[{...task,subjectId:id(981)}]
  assert.deepEqual(await read(),denied)
  s.recent=[task]
  for(const [change,expected] of [[()=>s.owner=reviewer.actorId,hidden],
    [()=>s.permission='stopped',hidden],[()=>revision++,saved]] as const){
    const last:number=s.reads+2
    s.change=()=>{if(s.reads===last)change()}
    assert.deepEqual(await record(),expected)
    assert.equal(s.reads,last)
    Object.assign(s,{owner:actorId,permission:'allowed'})
  }
  for(const change of [()=>revision++,()=>s.owner=reviewer.actorId,()=>s.permission='stopped',()=>s.role='admin',
    ()=>linked.abort()]){
    const second:number=s.reads+2
    s.change=()=>{if(s.reads===second)change()}
    assert.deepEqual(await read(),denied)
    assert.equal(s.reads,second)
    Object.assign(s,{owner:actorId,permission:'allowed',role:'sales'})
  }
  assert.deepEqual(await consult({action:'receipts',dealId}),{state:'receipts',
    handoff:{state:'saved',requestId:key.draftId},schedule:{state:'saved',requestId:scheduleId}})
  assert.deepEqual(await record(),saved)
  assert.deepEqual(await page(),summary)
  assigned.abort()
  assert.deepEqual(await record(),hidden)
  assert.equal((await page()).next,null)
  assert.equal(forbidden,0)
  assert.ok(s.sql.every(sql=>!/(?:for update|insert into|update bao|save_sales_lead|->'draft')/i.test(sql)))
})

test('営業予定 | 工場が同じリンクで返信しても、発注・投稿と対応版を照合できた本人だけに返す',async()=>{
  const {s,ownerDb,identify}=exercise(true)
  const linkId=id(907),assigned=new AbortController(),posted=new AbortController()
  const message={id:reply.id,updatedAt:reply.updatedAt,matchedBy:actorId,channel:'link',linkId} as const
  s.evidence={...s.evidence,approved:factory,recorded:factory,linkId,reply:message}
  const order={orderId:factory.orderId,factoryId:factory.recipientId,agreementRevision:id(978),
    specRevision:id(979),attributionVersion:1,handoffSource:null,attempt:null,linkId}
  const issued={key,attributionVersion:1,revision:2,invalidated:assigned.signal,matchedBy:actorId,
    orderId:factory.orderId,factoryId:factory.recipientId,linkId,communication_id:message.id,updatedAt:message.updatedAt}
  const attribution=async()=>({...s.evidence,reply:null})
  const closed=async():Promise<never>=>assert.fail('照会のみ')
  const source:AssignedSales={ownerId:actorId,dealId,db:{...ownerDb,transaction:run=>run(ownerDb)},
    policy:pilot,planner:mockPlanner,current:()=>assigned.signal,evidence:closed,budget:closed,expense:closed,delivery:null,
    scheduledContact:async()=>({key,revision:1,scheduleId,rightsUntil:date(3600000),invalidated:assigned.signal,order}),
    communication:{attribution,linkMatch:async()=>issued}}
  const resolve=async()=>bindIssuedSales(assignment,()=>source)
  const record=()=>readCaseSalesRecord(dealId,()=>resolve,identify)
  const read=createAssignedSalesCase(resolve,identify)
  const saved=await record()
  assert.ok(saved.state==='recorded'&&saved.schedule.requestId===scheduleId)
  assert.equal(saved.history,null) // public message and order without the private post
  source.communication=async()=>({...s.evidence,reply:{...message,postId:id(975)}})
  assert.deepEqual(await record(),saved) // no independently issued match edition
  let orderId=factory.orderId,revision=issued.revision,replace=false
  source.communication={attribution,linkMatch:bindFactoryLinkMatch({
    async order(scope){
      assert.deepEqual(scope,key)
      return {...issued,orderId,revision}
    },
    async post(scope,communicationId){
      assert.deepEqual([scope,communicationId],[key,message.id])
      if(replace)revision++
      return {id:id(975),link_id:linkId,deal_id:dealId,message:message.id,invalidated:posted.signal}
    },
  })}
  const history={...empty,link:'created',reply:'matched'}
  assert.deepEqual(await record(),{...saved,history})
  assert.deepEqual(await read({dealId,action:'communication'}),{...restrictions,state:'review',
    next:'案件の連絡履歴を確認',history})
  orderId=id(976)
  assert.deepEqual(await record(),saved)
  orderId=factory.orderId
  replace=true
  assert.deepEqual(await record(),saved)
  replace=false
  posted.abort()
  assert.deepEqual(await record(),saved)
  assigned.abort()
  assert.deepEqual(await record(),{state:'hold',action:null})
})

test('営業受付 | 同一案件・同じ宛先への別メールがあっても、原稿に帰属した受付だけで到達・返信を照合',async()=>{
  for(const audience of [client,factory]){
    const session=exercise(),{s,reader}=session
    const original=audience.party==='factory'?audience.recipientId:null
    s.mailFactory=original
    s.submission='accepted'
    s.newer={revision:attempt.revision+1,state:'accepted',at:date(35)}
    s.evidence={...s.evidence,approved:audience,recorded:audience,attempt,reply}
    const linked=new AbortController()
    const retained={key,attributionVersion:1,revision:1,attempt,invalidated:linked.signal}
    let match:typeof attempt|null=null
    const {read}=salesDesk(session,{
      async attribution(k){return {...(await reader.original(k))!,reply:null}},
      async dispatch(){return {...retained,request}},
      async outcome(provider){assert.equal(provider,request.provider_id)
        return {revision:1,invalidated:linked.signal,result:arrival('delivered').result}},
      async match(){return match&&{...retained,attempt:match,matchedBy:actorId,updatedAt:reply.updatedAt,
        mail:{...reply.inbound,communication_id:reply.id}}},
    })
    const sent={...restrictions,state:'review',next:'案件の連絡履歴を確認',
      history:{...empty,submission:'accepted',arrival:'delivered'}}
    assert.deepEqual(await read(),sent)
    match={id:id(989),revision:s.newer.revision,communication_id:id(990)}
    assert.deepEqual(await read(),denied)
    match=attempt
    assert.deepEqual(await read(),{...sent,history:{...sent.history,reply:'matched'}})
    s.mailFactory=original?null:factory.recipientId
    assert.deepEqual(await read(),denied)
    s.mailFactory=original
    s.newer.state='unknown'
    assert.deepEqual(await read(),denied)
    s.newer.state='accepted'
    const second=s.reads+2
    s.change=()=>{if(s.reads===second)s.newer!.revision++}
    assert.deepEqual(await read(),denied)
    s.change=()=>{s.owner=reviewer.actorId}
    assert.deepEqual(await read(),denied)
    s.owner=actorId
    s.change=()=>{s.permission='stopped'}
    assert.deepEqual(await read(),denied)
  }
})

test('受信原本 | 受付と別の発行元から本人の返信だけを照合。対応なしなら配信結果まで、訂正・移管・撤回後は再確認',async()=>{
  const {reader,s,identify}=exercise()
  const receipt=reader.original,stop=new AbortController(),delivery=new AbortController()
  s.submission='accepted'
  s.evidence={...s.evidence,attempt,reply}
  const match={key,attributionVersion:1,revision:1,invalidated:stop.signal,reply}
  let incoming:Awaited<ReturnType<NonNullable<CommunicationSources['incoming']>>>=null
  let reads=0,inline=false
  const sent={...empty,submission:'accepted',arrival:'delivered'}
  const sources:CommunicationSources={
    async attribution(k){
      const record=await receipt(k)
      assert.ok(record)
      return {...record,reply:inline?reply:null}
    },
    async delivery(k,r){
      assert.deepEqual([k,r],[key,attempt])
      return {...arrival('delivered'),invalidated:delivery.signal}
    },
    async incoming(k){
      assert.deepEqual(k,key)
      reads++
      return incoming
    },
  }
  reader.original=bindCommunicationRecords(sources)
  const inbox=createCommunicationInbox(reader,identify)
  const read=()=>inbox.review(dealId)
  assert.deepEqual((await read()).history,sent)
  inline=true
  assert.deepEqual(await read(),denied)
  inline=false
  for(const change of [{key:{...key,target:{...target,dealId:id(950)}}},{attributionVersion:2},
    {reply:{...reply,receipt_id:id(951)}},{reply:{...reply,matchedBy:reviewer.actorId}}]){
    incoming={...match,...change}
    assert.deepEqual(await read(),denied)
  }
  incoming=match
  s.inbound='別の受信番号'
  assert.deepEqual(await read(),denied)
  s.inbound=reply.inbound.email_id
  const view=await read()
  assert.deepEqual(view.history,{...sent,reply:'matched'})
  assert.doesNotMatch(JSON.stringify(view),/synthetic|receipt_id|provider_id|email_id|replyRevision|matchedBy/)
  const handoff=await reader.salesResult(dealId)
  assert.ok(handoff.state==='recorded')
  const guards:CommunicationGuard[]=[]
  const observe=()=>inbox.guidance(dealId,handoff,g=>guards.push(g))
  assert.ok(await observe())
  incoming={...match,revision:2}
  assert.equal(await guards[0].reread(),false)
  assert.ok(await observe())
  const before=reads
  s.owner=reviewer.actorId
  assert.equal(await guards[1].reread(),false)
  assert.deepEqual(await read(),denied)
  assert.equal(reads,before)
  s.owner=actorId
  assert.ok(await observe())
  stop.abort()
  assert.equal(guards[2].current(),false)
  assert.deepEqual(await read(),denied)
})

test('営業受付 | 工場リンクと発注・投稿を独立照合。対応元なしはリンクのみ、版の変更や撤回時は非開示',async()=>{
  const session=exercise(),{s}=session
  const linkId=id(907),revoked=new AbortController()
  // The public message alone does not identify its originating link.
  s.evidence={...s.evidence,approved:factory,recorded:factory,linkId,
    reply:{channel:'link',id:id(910),updatedAt:date(41),matchedBy:actorId,linkId}}
  const attribution=async()=>({...s.evidence,reply:null})
  const issued={key,attributionVersion:1,revision:3,invalidated:revoked.signal,matchedBy:actorId,
    orderId:id(906),factoryId:id(905),linkId:id(907),communication_id:id(910),updatedAt:date(41)}
  const link={...restrictions,state:'review',next:'案件の連絡履歴を確認',history:{...empty,link:'created'}}
  assert.deepEqual(await salesDesk(session,{attribution}).read(),link)
  s.evidence={...s.evidence,recorded:{...factory,orderId:id(979)}}
  assert.deepEqual(await salesDesk(session,{attribution}).read(),denied)
  s.evidence={...s.evidence,recorded:factory}
  let record:Awaited<ReturnType<NonNullable<CommunicationIssuers['linkMatch']>>>=null,reads=0
  const source:Pick<CommunicationIssuers,'attribution'|'linkMatch'>={attribution,linkMatch:async scope=>{
    assert.deepEqual(scope,key)
    reads++
    return record
  }}
  const {read}=salesDesk(session,source)
  assert.deepEqual(await read(),link)
  // Synthetic projections from the private reply holder and the separate
  // order issuer. Neither one alone certifies a factory reply.
  const stop=new AbortController()
  const posted={id:id(971),link_id:linkId,deal_id:dealId,message:id(910),invalidated:stop.signal}
  let post:Awaited<ReturnType<FactoryReplyRecords['post']>>=posted,lookups=0,replace=false
  const linkMatch=bindFactoryLinkMatch({
    order:source.linkMatch!,
    async post(scope,message){
      assert.deepEqual([scope,message],[key,id(910)])
      lookups++
      return replace?{...posted,id:id(971+lookups)}:post
    },
  })
  const joined=salesDesk(session,{attribution,linkMatch})
  assert.deepEqual(await joined.read(),link)
  assert.equal(lookups,0)
  record=issued
  post=null
  assert.deepEqual(await joined.read(),link)
  post={...posted,message:null}
  assert.deepEqual(await joined.read(),link)
  for(const change of [{message:id(972)},{link_id:id(973)},{deal_id:id(974)}]){
    post={...posted,...change}
    assert.deepEqual(await joined.read(),denied)
  }
  post=posted
  replace=true
  assert.deepEqual(await joined.read(),denied)
  replace=false
  assert.deepEqual(await joined.read(),{...link,history:{...link.history,reply:'matched'}})
  const review=await session.reader.salesResult(dealId)
  assert.ok(review.state==='recorded')
  const guards:CommunicationGuard[]=[]
  assert.ok(await joined.inbox(session.identify).guidance(dealId,review,g=>guards.push(g)))
  stop.abort()
  assert.equal(guards[0].current(),false)
  assert.deepEqual(await joined.read(),denied)
  assert.deepEqual(await read(),{...link,history:{...link.history,reply:'matched'}})
  const before=reads
  s.owner=reviewer.actorId
  assert.deepEqual(await read(),{state:'hold',action:null})
  assert.deepEqual(await joined.read(),{state:'hold',action:null})
  assert.equal(reads,before)
  s.owner=actorId
  for(const change of [{orderId:id(921)},{factoryId:id(922)},{linkId:id(923)},{communication_id:id(924)},
    {key:{...key,draftId:id(925)}},{matchedBy:reviewer.actorId},{updatedAt:date(42)},{attributionVersion:2}]){
    record={...issued,...change}
    assert.deepEqual(await read(),denied)
  }
  record=issued
  s.link.status='cancelled'
  assert.deepEqual(await read(),denied)
  s.link={expires_at:date(50),status:'active'}
  assert.deepEqual(await read(),denied)
  s.link.expires_at=date(3600000)
  let revision=issued.revision
  const changing=salesDesk(session,{attribution,linkMatch:async()=>({...issued,revision:revision++})})
  assert.deepEqual(await changing.read(),denied)
  revoked.abort()
  assert.deepEqual(await read(),denied)
})

test('受信原本 | 工場の返信リンクは同じ案件・発注先の対応記録が必要。メールの到達は推定しない',async()=>{
  const {s,reader,check}=exercise()
  const linkId=id(907)
  const post={id:reply.id,updatedAt:reply.updatedAt,matchedBy:actorId,channel:'link',linkId} as const
  s.evidence={...s.evidence,approved:factory,recorded:factory,linkId,reply:post}
  const signal=new AbortController().signal
  let linked=linkId
  reader.original=bindCommunicationRecords({
    async attribution(){return {...s.evidence,reply:null}},
    async delivery(){return assert.fail('リンクから配信番号を照会しない')},
    async incoming(){return {key,attributionVersion:1,revision:1,invalidated:signal,reply:{...post,linkId:linked}}},
  })
  assert.deepEqual((await check()).history,{...empty,link:'created',reply:'matched'})
  linked=id(952)
  assert.deepEqual(await check(),denied)
})
