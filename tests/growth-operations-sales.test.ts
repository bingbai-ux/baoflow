import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import type { Transaction } from '../src/lib/growth/crm-save'
import { createOperationsInbox } from '../src/lib/growth/operations-inbox'
import { bindSalesOperation, type SalesOperationSource } from '../src/lib/growth/operations-sales'
import { id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { exerciseNow, lead, sales } from './fixtures/standard-cup'

const owner=sales.actorId,dealId=id(320),dueOn='2027-02-04',nextAction='元の案件で紙カップの数量を確認'
const target={dealId,lead:{...lead,version:3},requestId:id(321),evidenceVersion:1}
const assignment={ownerId:owner,target,requestId:id(322),reviewerId:reviewer.actorId}
const version=4

// Synthetic projections only. No actual account, writer or queue.
function example(){
  const live=new AbortController()
  const state={owner:owner as string,actor:owner as string,unresolved:false,stop:false,history:true,
    dealId,reads:0,snapshots:0,changed:()=>{},unexpected:[] as string[]}
  const client=createClient('https://operations.invalid','synthetic',{
    accessToken:async()=>null,global:{async fetch(input){
      const url=new URL(String(input)),table=url.pathname.split('/').pop()!,params=url.searchParams
      const decision=state.stop?'stopped':'allowed'
      if(table==='phase1_handoff_details'){
        if(++state.snapshots===2)state.changed()
        return Response.json({audience:'staff',readonly:false,dates:[],moreDates:false,dateId:null,
          unresolvedParties:state.unresolved?['client']:[],tasks:[],recent:[],staff:[],scopes:[],notices:[],
          lastChat:{},proposalNotice:null,summary:{desiredOn:null,firstForecastOn:null,originalOn:null,
            agreedOn:null,etaOn:null,etaFrom:null,actualOn:null,proposedOn:null,updatedAt:exerciseNow,
            nextUpdateAt:null,risk:false,partial:false,planCount:0,receivedCount:0,criteriaClient:lead.clientId,
            openCount:0,next:null}})
      }
      if(table==='phase1_followup_review'||table==='factory_purchase_orders')
        return Response.json([],{headers:{'Content-Range':'*/0'}})
      if(table==='phase1_lead_growth')return Response.json(decision)
      if(table==='phase1_lead_evidence')return Response.json({leadVersion:version,revision:1,
        contacts:[{id:lead.contactId}],decision})
      if(table==='sales_lead_events'&&!params.get('deal_id')){
        return params.has('action')?Response.json([{request_id:target.requestId,version:1,actor_id:owner,
          action:'open',created_at:exerciseNow,deal_id:null},{action:'start',version:2,created_at:exerciseNow,deal_id:null}],
          {headers:{'Content-Range':'0-1/2'}}):Response.json([{owner_id:owner,version}],{headers:{'Content-Range':'0-0/4'}})
      }
      const rows:Record<string,unknown>={
        profiles:{role:'sales'},sales_lead_deals:{lead_id:lead.leadId,linked_by:owner,linked_at:exerciseNow},
        sales_leads:{version,created_by:owner,created_at:exerciseNow,qualified_at:exerciseNow},
        sales_lead_events:{version:3,actor_id:owner,action:'project',created_at:exerciseNow},
        sales_lead_queue:{owner_id:state.owner,client_id:lead.clientId,version,phase:'deal',due_on:dueOn},
        deals:{id:dealId,client_id:lead.clientId,contact_id:lead.contactId,sales_user_id:owner,
          updated_at:exerciseNow,archived_at:null},
        sales_lead_cases:{archived:false,mismatched:false,missing_evidence:false,quoted:false,agreed:false,
          linked_at:exerciseNow,term_revision:null,referral_check:null},
      }
      if(!rows[table])state.unexpected.push(table)
      return Response.json([rows[table]])
    }},
  })
  const db={
    async query<T>(sql:string,args:unknown[]=[]){
      const one=(row:unknown)=>({rows:[structuredClone(row)] as T[]})
      if(sql.includes('k.payload as assignment')){
        assert.deepEqual(args,[owner,dealId])
        return sql.includes("k.result->>'followId'")&&state.owner===owner&&state.dealId===dealId
          ?one({assignment,registered:true}):{rows:[]}
      }
      if(sql.includes('as lead, o.request_id'))return one({...target,lead:{...lead,version}})
      if(sql.includes('from sales_lead_queue q'))return one({owner:state.owner,evidenceVersion:1,
        recordedAt:exerciseNow,permission:state.stop?'stopped':'allowed',agreed:false})
      if(sql.includes('select e.next_action,e.due_on::text')){
        assert.deepEqual(args.slice(1,4),[owner,lead.leadId,version])
        return state.history?one({next_action:nextAction,due_on:dueOn}):{rows:[]}
      }
      state.unexpected.push('SQL')
      throw Error('対象外の操作')
    },
    transaction<T>(run:(tx:Transaction)=>Promise<T>){return run(db)},
  }
  const forbidden=async():Promise<never>=>{state.unexpected.push('受付・原稿');throw Error('照会専用')}
  const resolve:SalesOperationSource=async(staff,selected)=>{
    state.reads++
    assert.deepEqual([staff.actor,selected],[owner,dealId])
    return {db,policy:pilot,planner:mockPlanner,current:()=>live.signal,budget:forbidden,
      evidence:forbidden,expense:forbidden,delivery:forbidden}
  }
  const login=async()=>({actor:state.actor,db:client})
  return {state,live,read:()=>createOperationsInbox({sales:bindSalesOperation(resolve)},login).next(dealId),
    ordinary:()=>createOperationsInbox({},login).next(dealId)}
}

test('営業が保存した次の対応を元の相談と期限で再照会。重複受付なし、未解決の引継ぎを優先',async()=>{
  const f=example()
  assert.equal((await f.ordinary()).status,'clear')
  const expected={status:'review',canContact:false,canSend:false,canOrder:false,reminder:null,next:{
    party:'us',path:'/leads/'+lead.leadId,action:nextAction,reason:'営業担当が記録した次の対応',dueOn,zone:'Asia/Tokyo'}}
  assert.deepEqual(await f.read(),expected)
  assert.deepEqual(await f.read(),expected)
  f.state.unresolved=true
  const held=await f.read()
  assert.equal(held.status,'hold')
  assert.equal(held.next?.reason,'送信結果不明')
  assert.equal(f.state.reads,2)
  assert.deepEqual(f.state.unexpected,[])
})

test('担当外・別案件・元履歴欠測・照会中の停止と移管では対応や期限を開示しない',async()=>{
  type Setup=(f:ReturnType<typeof example>)=>void
  const changes:Setup[]=[f=>{f.state.actor=id(324)},f=>{f.state.dealId=id(325)},f=>{f.state.history=false},
    f=>{f.state.stop=true},f=>{f.state.owner=id(326)},f=>{f.state.changed=()=>{f.state.owner=id(326)}},
    f=>{f.state.changed=()=>{f.state.stop=true}},f=>{f.state.changed=()=>f.live.abort()}]
  for(const change of changes){
    const f=example()
    change(f)
    const result=await f.read()
    assert.equal(result.status,'hold')
    assert.equal(result.next,null)
    assert.deepEqual(f.state.unexpected,[])
  }
})
