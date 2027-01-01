import assert from 'node:assert/strict'
import test from 'node:test'
import { createCommunicationInbox, type CommunicationReader } from '../src/lib/growth/communication'
import { connectAssignedSales } from '../src/lib/growth/sales-owner'
import type { staffForLeads } from '../src/lib/leads/repository'
import { id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { lead, sales } from './fixtures/standard-cup'

type Evidence=NonNullable<Awaited<ReturnType<CommunicationReader['original']>>>
const dealId=id(901),actorId=sales.actorId,receivedAt=Date.now()-60000
const target={dealId,lead:{...lead,version:3},requestId:id(902),evidenceVersion:2}
const key={actorId,target,draftId:id(903),receivedAt,brandVersion:'brand-1'}
const attempt={id:id(904),revision:3}
const date=(offset:number)=>new Date(receivedAt+offset).toISOString()
const client={party:'client',purpose:'growth',language:'ja',recipientId:lead.contactId,attachments:[]} as const
const factory={party:'factory',purpose:'order',language:'zh',recipientId:id(905),orderId:id(906),attachments:[]} as const
const restrictions={canContact:false,canOrder:false,canSend:false,canRetry:false} as const
const empty={link:null,submission:null,arrival:null,reply:null,manual:null}
const denied={...restrictions,state:'hold',next:'担当・利用許可・連絡記録を再確認',history:null}

// Synthetic projections of the existing reads only. There is no sender,
// receipt writer or access to a database in this exercise.
function exercise(){
  const revoked=new AbortController()
  const s={actor:actorId as string,owner:actorId as string,permission:'allowed',handed:true,
    evidence:{key,version:1,invalidated:revoked.signal,permission:'allowed',approved:client,recorded:client,
      linkId:null,attempt:null,arrival:null,reply:null,manual:null} as Evidence,
    submission:null as null|'accepted'|'unknown'|'rejected'|'attempting',authorRole:'staff',
    related:false,reads:0,change:()=>{},sql:[] as string[]}
  const db={
    rpc(name:string){
      if(name==='phase1_talk_status'){
        const data=s.submission?[{party:'client',factoryId:null,revision:attempt.revision,state:s.submission,at:date(10)}]:[]
        return {data,error:null}
      }
      if(name==='phase1_handoff_details')return {error:null,data:{
        audience:'staff',readonly:false,dates:[],moreDates:false,dateId:null,unresolvedParties:[],
        tasks:[],recent:[],staff:[],scopes:[],notices:[],lastChat:{},proposalNotice:null,
        summary:{desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,etaOn:null,etaFrom:null,
          actualOn:null,proposedOn:null,updatedAt:date(0),nextUpdateAt:null,risk:false,partial:false,
          planCount:0,receivedCount:0,criteriaClient:lead.clientId,openCount:0,next:null}}}
      assert.equal(name,'phase1_followup_review')
      return {eq(){return this},order(){return this},range(){return {data:[],count:0,error:null}}}
    },
    from(table:string){
      const rows:Record<string,unknown>={
        deals:{id:dealId,client_id:lead.clientId,sales_user_id:s.owner,updated_at:date(0),archived_at:null},
        factory_purchase_orders:{id:factory.orderId,deal_id:dealId,factory_id:factory.recipientId,status:'ordered'},
        talk_links:{id:id(907),deal_id:dealId,factory_id:factory.recipientId,created_by:actorId,
          created_at:date(1),expires_at:date(3600000),status:'active'},
        phase1_talk_receipts:{...attempt,deal_id:dealId,created_by:actorId,party:'client',factory_id:null,
          status:s.submission,created_at:date(10),finished_at:s.submission==='attempting'?null:date(20),
          communication_id:s.submission==='accepted'?id(908):null},
        deal_communications:{id:id(909),deal_id:dealId,author_user_id:actorId,author_role:s.authorRole,
          channel:'email',occurred_at:date(1),updated_at:date(2),delivery:s.related?{id:attempt.id}:null},
      }
      return {select(fields:string){assert.doesNotMatch(fields,/body|subject|token/);return this},
        eq(){return this},is(){return this},not(){return {error:null,count:0}},
        maybeSingle(){assert.ok(rows[table]);return {error:null,data:rows[table]}}}
    },
  }
  const identify=(async()=>({actor:s.actor,db})) as unknown as typeof staffForLeads
  const ownerDb={
    async query<T>(sql:string){
      s.sql.push(sql)
      const row=sql.includes('as lead, o.request_id')?target:
        sql.includes('from sales_lead_queue q')?{owner:s.owner,permission:s.permission,evidenceVersion:2,
          recordedAt:date(-500),agreed:false}:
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

test('連絡 | 引取、手動、工場用リンク、送信受付、到達はそれぞれ別の記録。未達や不明は再送しない',async()=>{
  const {s,check}=exercise()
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
  s.evidence={...s.evidence,approved:client,recorded:client,linkId:null,attempt}
  for(const submission of ['attempting','rejected','unknown','accepted'] as const){
    s.submission=submission
    assert.deepEqual(await check(),{...denied,next:'再送せず受付・到達と相手の記録を確認',history:{...empty,submission}})
  }
  s.evidence={...s.evidence,arrival:{...attempt,state:'undelivered',at:receivedAt+30}}
  assert.deepEqual(await check(),{...denied,next:'再送せず受付・到達と相手の記録を確認',
    history:{...empty,submission:'accepted',arrival:'undelivered'}})
  s.evidence={...s.evidence,arrival:{...attempt,state:'delivered',at:receivedAt+30}}
  assert.deepEqual(await check(),{...review,history:{...empty,submission:'accepted',arrival:'delivered'}})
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
