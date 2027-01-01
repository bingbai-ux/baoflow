import assert from 'node:assert/strict'
import test from 'node:test'
import type {HandoffDetails,Task} from '../src/lib/handoffs/types'
import type {staffForLeads} from '../src/lib/leads/repository'
import {connectOperationsHandoff,type OperationsHandoffOwner} from '../src/lib/growth/operations-inbox'

const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const dealId=id(1),clientId=id(2),salesId=id(3),ownerId=id(4),threadId=id(5),taskId=id(6),requestId=id(7)
const dueAt='2099-01-05T12:00:00Z',openedAt='2026-01-04T12:00:00Z'
type Original=NonNullable<Awaited<ReturnType<OperationsHandoffOwner['current']>>>

function fixture(){
  const current={id:dealId,client_id:clientId,sales_user_id:salesId,updated_at:openedAt,archived_at:null}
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
  const state={actor:ownerId,writes:0,lost:false,pin:()=>{},change,task,details}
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
  return {state,assignment,owner,desk,read,save,set:(patch:Partial<Original>)=>{original={...original,...patch}}}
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

test('不在の元依頼から営業と新担当が同じ移管結果を確認する。移管と受領は別',async()=>{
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
  let unknown=false
  const provider:OperationsHandoffOwner={...f.owner,async replacement(actor,deal){
    assert.equal(deal,dealId)
    assert.ok(actor===salesId||actor===ownerId)
    return unknown?'result-unknown':{link,revoked:revoked.signal}
  }}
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
  unknown=true
  const blocked=await read()
  assert.ok(blocked.status==='hold'&&blocked.reason==='result-unknown')
  unknown=false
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
