import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import type { Transaction } from '../src/lib/growth/crm-save'
import type { DraftLease } from '../src/lib/growth/engine'
import { draftJob } from '../src/lib/growth/job-store'
import { bindIssuedSales, createAssignedSalesCase, type AssignedSales } from '../src/lib/growth/sales-owner'
import { createSalesRuntime } from '../src/lib/growth/sales-runtime'
import { createSalesWorkflow } from '../src/lib/growth/workflow'
import { id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { exerciseNow, lead, sales } from './fixtures/standard-cup'

// Synthetic results of the scoped SQL calls only. No database or dispatcher.
test('営業 | 原受付の中断だけを復旧担当へ案内し、照会・再ログインで再実行や確定をしない',async()=>{
  const dealId=id(12),owner=sales.actorId,version=3
  const target={dealId,lead:{...lead,version},requestId:id(10),evidenceVersion:1}
  const a={ownerId:owner,target,requestId:id(11),reviewerId:reviewer.actorId}
  let lease:DraftLease={...draftJob(a),status:'queued',attempts:0,lease_until:null,result_id:null}
  let registered=false,enqueued=false,live=false,canRefer=false,lost=false
  let stopped=false,transferred=false,writes=0,assignedJob='42'
  const asked:string[]=[],unexpected:string[]=[],operations:string[]=[]
  const duty=new AbortController(),active=new AbortController().signal
  const forbidden=async():Promise<never>=>{writes++;throw Error('読取専用')}
  const tx={
    async query<T>(sql:string,values?:unknown[]){
      const operation=sql.match(/bao_jobs\.(enqueue|claim|recover)_draft\(/)?.[1]
      if(operation){
        operations.push(operation)
        if(JSON.stringify(values)!==JSON.stringify([owner,a.requestId,lead.leadId,version]))
          unexpected.push('別の受付')
        if(operation==='enqueue'){enqueued=true;return {rows:[{id:'42'}] as T[]}}
        if(operation==='claim'){
          lease={...lease,status:'running',attempts:1,lease_until:exerciseNow}
          live=true
        }else lease={...lease,status:'review',lease_until:null}
        return {rows:[{...lease,id:'42'}] as T[]}
      }
      const rows=sql.includes('k.payload as assignment')?[{assignment:a,registered}]:
        sql.includes('bao_evidence.pin_sales_scope')?[{id:a.requestId}]:
        sql.includes('as draft_id')?[{...lease,lead_id:lead.leadId,client_id:lead.clientId,
        contact_id:lead.contactId,version,intake_id:target.requestId,draft_id:a.requestId,claimed:true}]:
        sql.includes('as lead, o.request_id')?[target]:
        sql.includes('from sales_lead_queue q')?[{owner,evidenceVersion:1,recordedAt:exerciseNow,
          permission:stopped?'stopped':'allowed',agreed:false}]:
        sql.includes('from public.profiles reviewer')?[{}]:
        sql.includes('from bao_jobs.work')?(enqueued?[{...lease,id:'42',started:1,finished:2,live:lease.lease_until?live:null}]:[]):null
      if(!rows){unexpected.push('SQL');throw Error('想定外の取得')}
      return {rows:rows as T[]}
    },
    async transaction<T>(run:(tx:Transaction)=>Promise<T>){
      const result=await run(tx)
      if(lost&&lease.status==='review'){lost=false;throw Error('確定後の合成応答喪失')}
      return result
    },
  }
  const identify=async()=>({actor:owner,db:createClient('https://crm.invalid','synthetic',{
    accessToken:async()=>null,global:{async fetch(input){
      const url=new URL(String(input)),table=url.pathname.split('/').pop()!
      const decision=stopped?'stopped':'allowed'
      if(table==='phase1_lead_growth')return Response.json(decision)
      if(table==='phase1_lead_evidence')return Response.json({leadVersion:version,revision:1,
        contacts:[{id:lead.contactId}],decision})
      const header={headers:{'Content-Range':'0-0/'+version}}
      const params=url.searchParams
      if(table==='sales_lead_events'&&!params.get('deal_id')){
        return params.has('action')?Response.json([{request_id:target.requestId,version:1,actor_id:owner,
          action:'open',created_at:exerciseNow,deal_id:null},{action:'start',version:2,created_at:exerciseNow,deal_id:null}],
          {headers:{'Content-Range':'0-1/2'}}):Response.json([{owner_id:owner,version}],header)
      }
      const sources:Record<string,unknown>={
        profiles:{role:'sales'},sales_lead_deals:{lead_id:lead.leadId,linked_by:owner,linked_at:exerciseNow},
        sales_leads:{version,created_by:owner,created_at:exerciseNow,qualified_at:exerciseNow},
        sales_lead_events:{version,actor_id:owner,action:'project',created_at:exerciseNow},
        sales_lead_queue:{owner_id:transferred?id(20):owner,client_id:lead.clientId,version,phase:'deal',due_on:null},
        deals:{id:dealId,client_id:lead.clientId,contact_id:lead.contactId,sales_user_id:owner},
        sales_lead_cases:{archived:false,mismatched:false,missing_evidence:false,quoted:false,agreed:false,
          linked_at:exerciseNow,term_revision:null,referral_check:null},
      }
      if(!sources[table])unexpected.push(table)
      return Response.json([sources[table]])
    }},
  })})
  function runtime(){
    return createSalesRuntime({jobs:'targeted',ownerDb:async actor=>actor===owner?tx:null,policy:pilot,planner:mockPlanner,
      assignment:async()=>({assignment:a,revoked:active}),evidence:async()=>null,
      storage:{lock:forbidden,write:forbidden,registry:{
        find:async()=>registered?a:null,async register(){registered=true},pin:async()=>active,lockScope:async()=>active,
        async recovery(connection,jobId){
          asked.push(jobId)
          if(connection!==tx)unexpected.push('別接続')
          return {operatorId:id(30),jobId:assignedJob,lease:{...lease},revoked:duty.signal,
            canRefer:canRefer?true:undefined}
        },
      }},
    })
  }
  const work=createSalesWorkflow(runtime(),identify)
  let operatorId=id(30)
  const source:AssignedSales={
    ownerId:owner,dealId,db:tx,policy:pilot,planner:mockPlanner,current:()=>active,
    budget:forbidden,expense:forbidden,delivery:null,evidence:forbidden,
    async recovery(connection,ticket){
      assert.equal(connection,tx)
      assert.deepEqual(ticket,{ownerId:owner,requestId:a.requestId,jobId:'42',attempt:1})
      asked.push(ticket.jobId)
      return {operatorId,jobId:assignedJob,revoked:duty.signal,canRefer:canRefer?true:undefined}
    },
  }
  const reopen=()=>createAssignedSalesCase(async()=>bindIssuedSales(a,()=>source),identify)({dealId,action:'lookup'})
  assert.equal((await work.request(dealId)).state,'queued')
  const claim=await work.claimDraft(dealId)
  assert.equal(claim.state,'claimed')
  assert.equal(claim.lease.request_id,a.requestId)
  assert.deepEqual(asked,[])
  live=false
  const routed={state:'unknown',action:'lookup',next:'recovery'}
  assert.deepEqual(await reopen(),routed)
  assert.equal((await work.processClaim(dealId,lease)).state,'hold')
  lease={...lease,status:'queued',lease_until:null}
  assert.deepEqual(await reopen(),routed)
  assert.deepEqual(await work.request(dealId),{...routed,state:'hold',reason:'result-unknown',canContact:false,canOrder:false})
  assert.deepEqual(asked,['42','42','42'])
  assert.equal((await work.claimDraft(dealId)).state,'hold')
  canRefer=true
  const offered=await work.lookup(dealId)
  assert.ok('version' in offered)
  canRefer=false
  assert.equal((await work.recover(dealId,offered.version)).state,'hold')
  assert.deepEqual(operations,['enqueue','claim'])
  canRefer=true
  lost=true
  assert.equal((await work.recover(dealId,offered.version)).state,'hold')
  assert.equal(lease.status,'review')
  assert.deepEqual(await reopen(),{...routed,recovery:'pending'})
  assert.equal((await work.recover(dealId,offered.version)).state,'hold')
  const count=asked.length
  stopped=true
  assert.deepEqual(await reopen(),{state:'hold',action:null})
  stopped=false
  transferred=true
  assert.deepEqual(await reopen(),{state:'hold',action:null})
  assert.equal(asked.length,count)
  transferred=false
  assignedJob='43'
  assert.equal('next' in await reopen(),false)
  assignedJob='42'
  operatorId=owner
  assert.equal('next' in await reopen(),false)
  operatorId=id(30)
  duty.abort()
  assert.equal('next' in await reopen(),false)
  assert.equal(asked.length,count+3)
  assert.deepEqual(operations,['enqueue','claim','recover'])
  assert.equal(writes,0)
  assert.deepEqual(unexpected,[])
})
