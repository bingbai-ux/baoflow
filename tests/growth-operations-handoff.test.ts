import assert from 'node:assert/strict'
import test from 'node:test'
import type {HandoffDetails,Task} from '../src/lib/handoffs/types'
import type {staffForLeads} from '../src/lib/leads/repository'
import {createCaseNext,type CaseOperations} from '../src/lib/growth/operations-sales'
import {connectOperationsHandoff,createOperationsInbox,type OperationsHandoffOwner,
  type PendingReviewSource} from '../src/lib/growth/operations-inbox'

const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const dealId=id(1),clientId=id(2),salesId=id(3),ownerId=id(4),threadId=id(5),taskId=id(6),requestId=id(7)
const dueAt='2099-01-05T12:00:00Z',openedAt='2026-01-04T12:00:00Z'
type Original=NonNullable<Awaited<ReturnType<OperationsHandoffOwner['current']>>>

function fixture(){
  const current={id:dealId,client_id:clientId,sales_user_id:salesId,updated_at:openedAt,archived_at:null}
  const origin={lead_id:id(30),channel:'assisted',term_revision:null,owner_id:salesId,client_id:clientId,
    source:'web',version:5,available:true}
  const head={id:taskId,action:'検収資料を照合',party:'us' as const,ownerId,owner:'作業担当',dueAt,
    priority:4,noticeStatus:null}
  const task:Task={...head,openedAt,closedAt:null,threadId,respondedAt:'2026-01-04T12:03:00Z',blocked:false,
    dependsOn:null,importance:'review',outcome:null,subject:'deal',subjectId:dealId,evidence:null,response:'非公開'}
  const details:HandoffDetails={audience:'staff',readonly:false,dates:[],moreDates:false,dateId:null,
    summary:{desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,etaOn:null,etaFrom:null,
      actualOn:null,proposedOn:null,updatedAt:openedAt,nextUpdateAt:null,risk:false,partial:false,
      planCount:0,receivedCount:0,criteriaClient:clientId,openCount:1,next:head},
    unresolvedParties:[],lastChat:{},proposalNotice:null,tasks:[task],notices:[],scopes:[],
    recent:[{...task,id:threadId,ownerId:salesId,owner:'担当営業',openedAt:'2026-01-03T12:00:00Z',
      closedAt:openedAt,respondedAt:openedAt,evidence:'非公開',outcome:'transfer'}],
    staff:[{id:salesId,name:'担当営業'},{id:ownerId,name:'作業担当'},{id:id(8),name:'交替先'}]}
  const db={
    from(table:string){
      if(table==='sales_lead_deals'||table==='sales_lead_queue'){
        const filters:Record<string,string>={}
        return {select(){return this},eq(key:string,value:string){filters[key]=value;return this},maybeSingle(){
          const same=table==='sales_lead_deals'?filters.deal_id===dealId:
            filters.id===origin.lead_id&&filters.owner_id===origin.owner_id
          return {data:origin.available&&same?structuredClone(origin):null,error:null}
        }}
      }
      assert.ok(['deals','factory_purchase_orders'].includes(table))
      return {select(){return this},eq(){return this},is(){return this},not(){return {count:0,error:null}},
        maybeSingle(){return {data:structuredClone(current),error:null}}}
    },
    rpc(name:string,args:object){
      if(name==='phase1_handoff_details'){
        assert.deepEqual(args,{p_deal_id:dealId,p_audience:'staff',p_before:null})
        return {data:structuredClone(details),error:null}
      }
      assert.equal(name,'phase1_followup_review')
      return {eq(){return this},order(){return this},range(){return {data:[],count:0,error:null}}}
    },
  }
  const change=new AbortController()
  const assignment={dealId,clientId,salesId,ownerId,taskId,threadId,dueAt,requestId,revision:'S1',state:'pending' as const}
  let original:Original={assignment,receipt:'none',revoked:change.signal}
  const state={actor:ownerId,writes:0,lost:false,pin:()=>{},change,task,details,current,origin}
  const owner:OperationsHandoffOwner={
    async current(){return original},
    async transaction(actor,deal,run){
      assert.equal(deal,dealId)
      assert.equal(actor,ownerId)
      state.pin()
      const result=await run({actor:state.actor,original,
        work:{current,details,orderedCount:0,count:0,followups:[]},
        async receive(input){
          assert.deepEqual(input,assignment)
          assert.equal(original.receipt,'none')
          state.writes++
          original={...original,receipt:{...input,state:'taken',takenBy:actor,takenAt:new Date().toISOString()}}
          return 'saved'
        }})
      if(state.lost)throw Error('合成の応答消失')
      return result
    },
  }
  const identify=(async()=>({actor:state.actor,db})) as unknown as typeof staffForLeads
  const desk=(provider=owner)=>connectOperationsHandoff(provider,identify)
  const read=()=>desk().handoff(dealId)
  const save=(version:string,provider=owner)=>desk(provider).confirmHandoff(dealId,{kind:'take',version})
  return {state,assignment,owner,desk,read,save,identify,set:(patch:Partial<Original>)=>{original={...original,...patch}}}
}

test('交替後の一次応答は引取と別。新担当だけが同じ作業を引き取り、新しい照会で確認できる',async()=>{
  const f=fixture()
  const original=structuredClone(f.state.details)
  f.state.actor=salesId
  const sales=await f.read()
  assert.equal(sales.status,'pending')
  assert.ok(!('version' in sales)&&!('work' in sales.next))
  f.state.actor=ownerId
  const ready=await f.read()
  assert.equal(ready.status,'take')
  assert.ok(ready.next.reassigned&&ready.next.firstResponseMinutes===3&&ready.next.takenAt===null)
  assert.equal((await f.save(ready.version)).status,'received')
  const result=await f.read()
  assert.equal(result.status,'taken')
  assert.ok(result.next.takenAt&&!result.canContact&&!result.canOrder&&!result.canSend)
  assert.doesNotMatch(JSON.stringify(result),/非公開/)
  assert.equal((await f.save(ready.version)).status,'hold')
  assert.equal(f.state.writes,1)
  assert.deepEqual(f.state.details,original)
})

test('権限・前任記録・直前の作業変更と失効は保存せず、不在時の担当変更は#9で保留する',async()=>{
  const f=fixture()
  f.state.actor=id(8)
  assert.equal((await f.read()).status,'hold')
  f.state.actor=ownerId
  const ready=await f.read()
  assert.equal(ready.status,'take')
  assert.equal((await f.save(ready.version,{current:f.owner.current})).status,'hold')
  f.state.details.recent=[]
  assert.equal((await f.read()).status,'hold')
  for(const mutate of [(g:typeof f)=>{g.state.actor=salesId},(g:typeof f)=>{g.state.task.action='別の作業'},
    (g:typeof f)=>{g.state.change.abort()},(g:typeof f)=>{g.state.details.unresolvedParties=['factory']},
    (g:typeof f)=>g.set({assignment:{...g.assignment,revision:'S2'}})]){
    const g=fixture()
    g.state.pin=()=>mutate(g)
    assert.equal((await g.save(ready.version)).status,'hold')
    assert.equal(g.state.writes,0)
  }
  const g=fixture()
  g.state.actor=salesId
  g.set({assignment:{...g.assignment,state:'absent',operatorId:salesId,transfer:{kind:'transfer',
    taskId,evidence:'合成の不在記録',party:'us',ownerId:id(8),action:'確認を引き継ぐ',dueAt,importance:'review'}}})
  const view=await g.read()
  assert.equal(view.status,'transfer')
  const answer=await g.desk().confirmHandoff(dealId,{kind:'transfer',version:view.version})
  assert.ok(answer.status==='hold'&&answer.reason==='unavailable')
  assert.equal(f.state.writes+g.state.writes,0)
})

test('保存応答が消えたら元の引取記録を再照会し、記録不明や別の作業では再登録しない',async()=>{
  const f=fixture()
  const ready=await f.read()
  assert.equal(ready.status,'take')
  f.state.lost=true
  const result=await f.save(ready.version)
  assert.ok(result.status==='hold'&&result.reason==='result-unknown')
  assert.equal((await f.read()).status,'taken')
  f.set({receipt:'unknown'})
  assert.equal((await f.save(ready.version)).status,'hold')
  f.set({receipt:{...f.assignment,state:'taken',taskId:id(9),takenAt:new Date().toISOString(),takenBy:ownerId}})
  assert.equal((await f.read()).status,'hold')
  assert.equal(f.state.writes,1)
})

function replacementFixture(){
  const f=fixture()
  const {state,assignment}=f
  const old=state.details.recent[0]
  old.ownerId=id(8)
  old.owner='前任者'
  const revoked=new AbortController()
  const absent={...assignment,state:'absent',ownerId:id(8),taskId:threadId,requestId:taskId,
    operatorId:salesId,revision:'absence-1',transfer:{kind:'transfer',taskId:threadId,evidence:'非公開',
      party:'us',ownerId,action:state.task.action,dueAt,importance:state.task.importance}} as const
  const link={absent,recipient:assignment}
  const result={unknown:false}
  const provider:OperationsHandoffOwner={...f.owner,async replacement(actor,deal){
    assert.equal(deal,dealId)
    assert.ok(actor===salesId||actor===ownerId)
    return result.unknown?'result-unknown':{link,revoked:revoked.signal}
  }}
  return {f,provider,link,old,revoked,result}
}

test('不在の移管版は通常の引取にも必須。前任記録の差し替えや失効時は保存しない',async()=>{
  for(const change of ['missing','revised','revoked','history','unknown','after','received']){
    const {f,provider,link,old,revoked,result}=replacementFixture()
    const desk=f.desk(provider)
    const offer=await desk.handoff(dealId)
    assert.equal(offer.status,'take')
    assert.deepEqual(offer,await desk.lookupReplacement(dealId))
    if(change==='revised')Object.assign(link.absent,{revision:'absence-2'})
    if(change==='revoked')f.state.pin=()=>revoked.abort()
    if(change==='history')f.state.pin=()=>{old.evidence='他の理由'}
    if(change==='unknown')result.unknown=true
    if(change==='after')f.state.pin=()=>{result.unknown=true}
    const answer=await f.save(offer.version,change==='missing'?f.owner:provider)
    if(change==='after'||change==='unknown'){
      assert.ok(answer.status==='hold'&&answer.reason==='result-unknown')
      result.unknown=false
    }else assert.equal(answer.status,change==='received'?'received':'hold',change)
    const saved=change==='after'||change==='received'
    if(saved){
      assert.equal((await desk.lookupReplacement(dealId)).status,'taken')
      assert.equal((await f.save(offer.version,provider)).status,'hold')
    }
    assert.equal(f.state.writes,saved?1:0,change)
  }
})

test('不在の元依頼から営業と新担当が同じ移管結果を確認する。移管と受領は別',async()=>{
  const {f,provider,link,old,revoked,result:origin}=replacementFixture()
  const {state,assignment}=f
  const {absent}=link
  const read=()=>f.desk(provider).lookupReplacement(dealId)
  const unavailable=await f.desk().lookupReplacement(dealId)
  assert.ok(unavailable.status==='hold'&&unavailable.reason==='unavailable')
  state.actor=id(8)
  assert.equal((await read()).status,'hold')
  state.actor=salesId
  const pending=await read()
  assert.equal(pending.status,'pending')
  assert.ok(pending.next.reassigned&&pending.next.takenAt===null&&pending.next.firstResponseMinutes===3)
  assert.doesNotMatch(JSON.stringify(pending),/非公開|前任者|検収資料/)
  state.actor=ownerId
  const ready=await read()
  assert.equal(ready.status,'take')
  assert.equal(state.writes,0)
  state.lost=true
  const saved=await f.save(ready.version,provider)
  assert.ok(saved.status==='hold'&&saved.reason==='result-unknown')
  state.actor=salesId
  const result=await read()
  assert.equal(result.status,'taken')
  assert.ok(result.next.takenAt&&result.next.reassigned)
  assert.doesNotMatch(JSON.stringify(result),/非公開|前任者|検収資料/)
  origin.unknown=true
  const blocked=await read()
  assert.ok(blocked.status==='hold'&&blocked.reason==='result-unknown')
  origin.unknown=false
  for(const changed of [{...link,recipient:{...assignment,requestId:id(15)}},
    {...link,absent:{...absent,requestId:id(16)}}]){
    const desk=f.desk({...provider,replacement:async()=>({link:changed,revoked:revoked.signal})})
    assert.equal((await desk.lookupReplacement(dealId)).status,'hold')
  }
  old.evidence='他の理由'
  assert.equal((await read()).status,'hold')
  old.evidence='非公開'
  revoked.abort()
  assert.equal((await read()).status,'hold')
  assert.equal(state.writes,1)
})

function caseRead(f:ReturnType<typeof fixture>,operations:CaseOperations|null){
  return createCaseNext(async()=>assert.fail('専用の担当照会から営業予定を参照しない'),f.identify,
    {includeOrigin:true,operations})(dealId)
}

function pendingFixture(){
  const {state,identify}=fixture()
  const {task,details}=state
  state.actor=salesId
  const work={ownerId:salesId,owner:'担当営業',action:'納期確認・非公開メモ'}
  Object.assign(task,work,{threadId:task.id,respondedAt:null})
  Object.assign(details.summary.next!,work)
  details.recent=[]
  const appointment={actorId:salesId,dealId,clientId,leadId:id(30),leadVersion:5,requestId,revision:2,state:'held' as const,
    taskId,selectedBy:salesId,dependency:'independent' as const,invalidated:state.change.signal}
  let issued:Awaited<ReturnType<PendingReviewSource>>=appointment
  const pendingReview:PendingReviewSource=async()=>issued
  const page=()=>createCaseNext(null,identify,{assignment:(actorId,dealId)=>({actorId,dealId,pendingReview})})(dealId)
  const inbox=()=>createOperationsInbox({pendingReview},identify).next(dealId)
  function completed(){
    details.summary.next=null
    details.summary.openCount=0
    details.tasks=[]
    details.recent=[{...task,outcome:'complete',closedAt:'2026-01-04T12:30:00Z',evidence:'非公開'}]
  }
  return {state,appointment,page,inbox,identify,completed,issue:(row:typeof issued)=>{issued=row}}
}

test('専任審査の保留中 | 本人指定の独立作業だけを案件と一覧から確認。完了後は同じ相談に戻る',async()=>{
  const f=pendingFixture()
  const pending=await f.page()
  assert.deepEqual(pending,await f.inbox())
  assert.deepEqual(pending.next,{party:'us',action:'引き継ぎ内容を確認',reason:'確認・連絡',dueAt,
    path:'/deals/'+dealId+'#handoff-'+dealId})
  assert.equal(pending.status,'review')
  f.state.task.respondedAt='2026-01-04T12:03:00Z'
  assert.equal((await f.page()).next?.action,'回答後の残作業を確認')
  f.completed()
  const history=structuredClone(f.state.details.recent)
  const done=await f.inbox()
  assert.deepEqual(done,await f.page())
  assert.deepEqual(done.next,{party:'us',action:'元の受付を確認',reason:'通常作業は完了・専任審査は保留中',
    path:'/leads/'+f.appointment.leadId})
  assert.deepEqual(f.state.details.recent,history)
  assert.equal(f.state.writes,0)
})

test('専任審査の保留中 | 同じ未承認原稿に依存する作業は元受付だけ。本人の明示がなければ案内なし',async()=>{
  const f=pendingFixture()
  f.issue({...f.appointment,dependency:'same-draft'})
  const held=await f.inbox()
  assert.deepEqual(await f.page(),held)
  assert.deepEqual(held,{status:'hold',reason:'stopped',canContact:false,canSend:false,canOrder:false,reminder:null,
    next:{party:'us',action:'元の受付を確認',reason:'同じ原稿の審査を保留中',path:'/leads/'+f.appointment.leadId}})
  for(const grant of [null,{...f.appointment,selectedBy:ownerId},{...f.appointment,taskId:id(66)}]){
    f.issue(grant)
    assert.equal((await f.page()).next,null)
  }
  f.issue(f.appointment)
  f.state.details.unresolvedParties=['factory']
  f.state.origin.available=false
  assert.equal((await f.inbox()).next?.reason,'送信結果不明')
  assert.equal(f.state.writes,0)
})

test('専任審査の保留中 | 元相談の案件紐付・会社・営業本人・相談版が照合できないとリンクを出さない',async()=>{
  const f=pendingFixture()
  f.issue({...f.appointment,dependency:'same-draft'})
  const original={...f.state.origin}
  for(const change of [{available:false},{lead_id:id(31)},{client_id:id(33)},{owner_id:ownerId},{version:6}]){
    Object.assign(f.state.origin,original,change)
    assert.equal((await f.page()).next,null)
  }
  Object.assign(f.state.origin,original)
  f.completed()
  let reads=0
  const pendingReview:PendingReviewSource=async()=>{
    if(++reads===2)f.state.origin.version++
    return f.appointment
  }
  assert.equal((await createOperationsInbox({pendingReview},f.identify).next(dealId)).next,null)
  assert.equal(reads,2)
  assert.equal(f.state.writes,0)
})

test('担当交代 | 旧担当と読取中の元受付・版変更は非開示。既に完了した通常作業を再開しない',async()=>{
  const f=pendingFixture()
  f.completed()
  const history=structuredClone(f.state.details.recent)
  for(const changed of [{requestId:id(32)},{revision:3},{actorId:ownerId}]){
    let reads=0
    const pendingReview:PendingReviewSource=async()=>++reads===1?f.appointment:{...f.appointment,...changed}
    assert.equal((await createOperationsInbox({pendingReview},f.identify).next(dealId)).next,null)
  }
  f.state.current.sales_user_id=ownerId
  f.state.change.abort()
  assert.equal((await f.page()).next,null)
  f.state.actor=ownerId
  assert.equal((await f.inbox()).next,null)
  f.issue({...f.appointment,actorId:ownerId,invalidated:new AbortController().signal})
  assert.equal((await f.page()).next,null)
  f.state.origin.owner_id=ownerId
  f.state.origin.version++
  f.issue({...f.appointment,actorId:ownerId,leadVersion:6,revision:3,invalidated:new AbortController().signal})
  const next=await f.page()
  assert.equal(next.next?.path,'/leads/'+f.appointment.leadId)
  assert.doesNotMatch(JSON.stringify(next),/非公開|ownerId|requestId|revision|taskId/)
  assert.deepEqual(f.state.details.recent,history)
  f.state.details.recent[0].outcome='transfer'
  assert.equal((await f.inbox()).next,null)
  assert.equal(f.state.writes,0)
})

test('通常案件の主操作 | 営業の通常確認と後任本人の照会を分け、移管と引取を区別する',async()=>{
  const f=fixture()
  const {state,assignment,owner,identify}=f
  state.actor=salesId
  const ordinary=await createCaseNext(null,identify,{includeOrigin:true})(dealId)
  assert.equal(ordinary.next?.reason,'別の担当者に割当済み')
  const grant={...owner,actorId:ownerId,dealId,stopped:false}
  assert.equal((await caseRead(f,grant)).next,null)
  state.actor=ownerId
  assert.equal((await caseRead(f,grant)).next,null) // no independent predecessor
  state.details.recent[0].ownerId=id(8)
  const absent={...assignment,state:'absent',ownerId:id(8),taskId:threadId,requestId:taskId,
    operatorId:salesId,revision:'absence-1',transfer:{kind:'transfer',taskId:threadId,evidence:'非公開',
      party:'us',ownerId,action:state.task.action,dueAt,importance:state.task.importance}} as const
  const link={absent,recipient:assignment}
  const provider:CaseOperations={...grant,replacement:async()=>({link,revoked:state.change.signal})}
  const waiting=await caseRead(f,provider)
  assert.deepEqual(waiting,{status:'review',canSend:false,canContact:false,canOrder:false,reminder:null,next:{
    party:'us',path:'/deals/'+dealId+'#handoff-'+dealId,dueAt,
    reason:'一次応答済み・引取未確認',action:'担当作業と引取記録を確認'}})
  let reads=0
  const appointed=createCaseNext(null,identify,{includeOrigin:true,assignment(actor,deal){
    reads++
    assert.deepEqual([actor,deal],[state.actor,dealId])
    return provider
  }})
  assert.deepEqual(await appointed(dealId),waiting)
  assert.equal(reads,1)
  f.set({receipt:{...assignment,state:'taken',takenBy:ownerId,takenAt:new Date().toISOString()}})
  const received=await caseRead(f,provider)
  assert.equal(received.next?.reason,'移管先が引取済み')
  assert.doesNotMatch(JSON.stringify(received),/非公開|検収資料|作業担当|担当営業|交替先|S1|version/)
  state.actor=salesId
  assert.equal((await appointed(dealId)).next,null)
  const sales={...provider,actorId:salesId}
  assert.deepEqual(await caseRead(f,sales),received)
  state.details.unresolvedParties=['factory']
  assert.equal((await caseRead(f,sales)).next?.reason,'送信結果不明')
  state.actor=ownerId
  assert.equal((await caseRead(f,provider)).next,null)
  assert.equal(state.writes,0)
})

test('通常案件の主操作 | 不在時は現在の期限だけ。担当交替・停止・確認不能で旧案内を消す',async()=>{
  const f=fixture()
  const {state,assignment,owner}=f
  state.actor=salesId
  const expired=new Date(Date.now()-60000).toISOString()
  state.task.dueAt=expired
  state.details.summary.next!.dueAt=expired
  f.set({assignment:{...assignment,dueAt:expired,state:'absent',operatorId:salesId,transfer:{kind:'transfer',
    taskId,evidence:'非公開',party:'us',ownerId:id(8),action:'非公開',dueAt,importance:'review'}}})
  const grant={...owner,actorId:salesId,dealId,stopped:false}
  const result=await caseRead(f,grant)
  assert.equal(result.next?.reason,'担当者不在・期限超過')
  assert.equal(result.next?.dueAt,expired)
  assert.doesNotMatch(JSON.stringify(result),/2099|非公開|交替先の名前|作業担当/)
  for(const change of ['transfer','stop','revoked','login','date']){
    const x=fixture()
    x.state.actor=salesId
    const duty={...grant,stopped:false,async current(actor:string,deal:string){
      if(++calls===2){
        if(change==='transfer')x.set({assignment:{...x.assignment,ownerId:id(8)}})
        if(change==='stop')duty.stopped=true
        if(change==='revoked')x.state.change.abort()
        if(change==='login')x.state.actor=ownerId
        if(change==='date')x.state.task.dueAt=expired
      }
      return x.owner.current(actor,deal)
    }}
    let calls=0
    x.state.details.recent[0].outcome='return'
    const held=await createCaseNext(null,x.identify,{includeOrigin:true,assignment:()=>duty})(dealId)
    assert.equal(calls,2,change)
    assert.equal(held.status,'hold')
    assert.equal(held.next,null)
    assert.equal(held.section,undefined)
    assert.equal(x.state.writes,0)
  }
  f.set({receipt:'unknown'})
  const unknown=await caseRead(f,grant)
  assert.ok(unknown.status==='hold'&&unknown.reason==='result-unknown'&&unknown.next===null)
  const missing=await caseRead(f,null)
  assert.ok(missing.status==='hold'&&missing.reason==='unavailable'&&missing.next===null)
  assert.equal(state.writes,0)
})
