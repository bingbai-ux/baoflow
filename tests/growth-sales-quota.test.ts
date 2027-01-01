import assert from 'node:assert/strict'
import test from 'node:test'
import { bindBrandLibrary, type BrandReader } from '../src/lib/growth/brand-library'
import { bindSalesFollow } from '../src/lib/growth/sales-follow'
import type { SalesRuntime } from '../src/lib/growth/workflow'
import { createCrmArchive, type ArchiveSnapshot, type CrmArchiveStore } from '../src/lib/growth/crm-archive'
import type { Database, Transaction } from '../src/lib/growth/crm-save'
import { AgentExercise } from '../src/lib/growth/engine'
import { createDraftJobs } from '../src/lib/growth/job-store'
import { SalesFlow, type SalesSource, type DraftInput } from '../src/lib/growth/sales'
import { accepted, event, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'

// In-memory responses only. Exercise the existing claimed #11 receipt, CRM
// archive and SalesFlow. This does not prove database locks or provider fees.
function example(change?:'other'|'missing'|'already'|'expired'|'stop'|'absent'|'cap'){
  const live=new MockSales(),now=live.now(),ownerId=sales.actorId,requestId=event.eventId
  const target={requestId:id(841),lead:event.lead,evidenceVersion:1,dealId:id(842)}
  const assigned={ownerId,requestId,reviewerId:reviewer.actorId,target}
  const signal=new AbortController().signal
  let at=now,runs=0
  let library:Awaited<ReturnType<typeof bindBrandLibrary>>|undefined
  const records={sameBrand:true,saves:0}
  let row:ArchiveSnapshot={policy:pilot,stopped:change==='stop',units:0,calls:0,receipt:null,
    quota:change==='absent'?null:{terms:{ownerId:change==='other'?id(846):ownerId,assignment:'sales',
      revision:1,policyVersion:pilot.version,validFrom:now-1,validUntil:now+1000,
      maxJpy:change==='cap'?279:300,perCallJpy:100},
      allocatedJpy:180,charge:null,expense:null,appliedTo:null}}
  const tx:Transaction={async query<T>(sql:string,args?:unknown[]){
    const result=(...rows:unknown[])=>({rows:rows as T[]})
    if(sql.includes('pg_catalog.pg_settings'))return result({locks:args![0],statement:args![0]})
    if(sql.includes('set_config')||sql.startsWith('savepoint'))return result()
    if(sql.includes('d.brand_id is not distinct')){
      assert.deepEqual(args,[target.dealId,ownerId,event.lead.leadId,event.revision,event.lead.clientId,
        event.lead.contactId,'unbranded',target.evidenceVersion])
      return records.sameBrand?result({}):result()
    }
    if(sql.includes('public.save_sales_lead_v1')){
      records.saves++
      return result({result:{lead_id:event.lead.leadId,version:event.revision+1,deal_id:null}})
    }
    if(sql.includes('select e.next_action,e.due_on::text'))
      return result({next_action:'数量を社内で確認',due_on:'2027-01-08'})
    if(sql.includes('sales_lead_queue'))return result({owner:ownerId,evidenceVersion:1,permission:live.decision,
      agreed:false,intakeOwner:ownerId,recordedAt:event.occurredAt})
    if(sql.includes('id::text,owner_id'))return result({...live.lease,id:'42',started:now,finished:now,live:true})
    if(sql.includes('bao_jobs.finish')){
      if(sql.includes("'done'"))live.complete()
      else live.lease={...live.lease!,status:'review',lease_until:null}
      return result()
    }
    if(sql.includes('select request_id from bao_jobs.work')){
      if(change==='expired')at=now+1000
      return result({request_id:requestId})
    }
    if(sql.includes('from public.profiles reviewer')||sql.includes('from public.sales_leads l')||
       sql.includes('select id from bao_jobs.work'))return result({id:'42'})
    if(sql.includes('clock_timestamp()'))return result({at})
    assert.fail('Unexpected projection')
  }}
  const db:Database={async transaction(run){
    const before=structuredClone(row),lease=structuredClone(live.lease)
    try{return await run(tx)}catch(error){row=before;live.lease=lease;throw error}
  }}
  const storage:CrmArchiveStore={
    registry:{find:async()=>assigned,pin:async()=>signal,lockScope:async()=>signal,
      async register(){assert.fail()},async enqueue(){assert.fail()}},
    async lock(){return row},
    async write(_,a,entry){
      assert.deepEqual(a,assigned)
      const q=row.quota!
      if(entry.kind==='reserve'){
        assert.equal(row.receipt,null)
        row={...row,receipt:entry.receipt,units:entry.receipt.units,calls:row.calls+1,
          quota:{...q,charge:entry.charge,allocatedJpy:q.allocatedJpy+entry.charge.reservedJpy}}
      }else if(entry.kind==='receive'){
        assert.equal(row.receipt?.state,'reserved')
        row={...row,units:entry.used,receipt:{...row.receipt!,draft:entry.draft,state:'received',units:entry.used},
          quota:{...q,charge:entry.charge,allocatedJpy:q.allocatedJpy-entry.charge.reservedJpy+
            entry.charge.expense!.amountJpy!,appliedTo:requestId}}
      }else if(entry.kind==='hold'){
        row={...row,receipt:{...row.receipt!,state:'held'},stopped:true}
      }else if(entry.kind==='assess'){
        row={...row,receipt:{...row.receipt!,assessment:entry.assessment,recorded:at}}
      }else if(entry.kind==='handoff'){
        row={...row,receipt:{...row.receipt!,handed:at}}
      }else assert.fail()
    },
  }
  function flow(reviewing=false){
    const source:SalesSource={archive:createCrmArchive(db,storage,assigned,library?.invalidated,library?.guard.pin),crmTarget:target,
      initialAssignment:async()=>signal,reviewAssignment:reviewing?async()=>signal:undefined,
      now:()=>at,authorizationStamp:library?.authorizationStamp??(()=>live.authorizationStamp()),
      current:library?.current??(()=>live.current()),growth:()=>live.growth(),lookup:j=>live.lookup(j)}
    return new SalesFlow(new AgentExercise(pilot),source,{...mockPlanner,async generate(input:DraftInput,abort){
      runs++
      const q=row.quota!
      assert.equal(q.allocatedJpy,280)
      assert.equal(row.units,4)
      row={...row,quota:{...q,appliedTo:change==='already'?id(847):null,
        expense:{evidenceId:id(845),confirmed:true,revision:1,jobId:'42',ownerId,requestId,
          attempt:1,model:pilot.model,units:2,amountJpy:change==='missing'?null:63}}}
      return mockPlanner.generate(input,abort)
    }})
  }
  async function bind(reader:BrandReader,actor:string){
    library=await bindBrandLibrary(reader,actor,assigned,tx,live,event,pilot.knowledge)
    return library
  }
  return {flow,bind,assigned,storage,records,db:{...db,...tx},live,state:()=>({row,runs,status:live.lease!.status}),async first(){
    await createDraftJobs(db,storage.registry,sales).claim(assigned,live.lease!)
    return flow().prepare(event,sales)
  }}
}

test('営業 | 共通受付から担当枠を確保し実費の原本で一度だけ差し替え、同じ原稿を再読',async()=>{
  const sample=example()
  const draft=await sample.first()
  const {row,runs,status}=sample.state()
  assert.deepEqual([runs,status,row.calls,row.units,row.quota?.allocatedJpy],[1,'done',1,2,243])
  assert.equal(row.quota!.charge?.expense?.amountJpy,63)
  assert.equal((await sample.flow().reopen(event,sales)).text,draft.text)
  assert.deepEqual(await sample.flow().prepare(event,sales),draft)
  assert.deepEqual(sample.state(),{row,runs,status})
  const review=sample.flow(true)
  await review.reopen(event,reviewer)
  await review.review(reviewer,event.eventId,accepted)
  const owner=sample.flow()
  await owner.reopen(event,sales)
  assert.deepEqual(await owner.handoff(sales,event.eventId),event.lead)
  assert.deepEqual(sample.state().row.quota,row.quota)
})

test('営業 | 同一の素材版で審査・引取・予定保存。案件のブランド変更と許諾撤回で旧予定を停止',async()=>{
  const sample=example()
  const {assigned,records,db,live,storage}=sample
  const {target,ownerId}=assigned
  const {dealId}=target
  const scope={clientId:event.lead.clientId,brandId:null,guide:live.record.guide,use:'sales'} as const
  const approval=new AbortController()
  const item={...scope,reference:id(875),revision:2,approved:true,validUntil:'2027-01-08T00:00:00Z'}
  const edition={...scope,revision:4,approved:true,forbidden:['無料保証'],materials:[item],examples:[],
    invalidated:approval.signal}
  const reader:BrandReader=async()=>edition
  await assert.rejects(sample.bind(async()=>({...edition,materials:[{...item,clientId:id(876)}]}),ownerId))
  await sample.bind(reader,ownerId)
  await sample.first()
  await sample.bind(reader,reviewer.actorId)
  const review=sample.flow(true)
  await review.reopen(event,reviewer)
  await review.review(reviewer,event.eventId,accepted)
  const kit=await sample.bind(reader,ownerId)
  const owner=sample.flow()
  await owner.reopen(event,sales)
  await owner.handoff(sales,event.eventId)
  const result=await sample.flow().salesResult(event,sales)
  assert.ok(result&&result.receivedAt&&result.rightsUntil===item.validUntil)
  const unused=async():Promise<never>=>assert.fail('照会と予定保存のみ')
  const runtime:SalesRuntime={storage,policy:pilot,planner:mockPlanner,brandLibrary:reader,
    ownerDb:unused,proposed:unused,reviewRequest:unused,materials:unused}
  const login=async()=>({actor:ownerId,db:{} as never})
  let change=false
  const commands=bindSalesFollow(runtime,{
    async inspect(){return 'unsent'},async begin(){
      records.sameBrand=!change
      return new AbortController().signal
    },
  },login,async()=>({db,actor:sales,target}),async()=>({...result,state:'recorded' as const,reason:null,
    action:'brief' as const,next:'sales' as const,dueOn:null,canContact:false,canOrder:false,canReuse:false}),
  unused,()=>kit.guard)
  const form=await commands.followUp(dealId)
  assert.equal(form.state,'ready')
  const save=()=>commands.recordFollowUp(dealId,{version:form.version,nextAction:'数量を社内で確認',dueOn:'2027-01-08'})
  change=true
  assert.equal((await save()).state,'hold')
  assert.equal(records.saves,0)
  change=false
  records.sameBrand=true
  assert.equal((await save()).state,'saved')
  approval.abort()
  assert.equal((await commands.followUp(dealId)).state,'hold')
  assert.equal(records.saves,1)
})

test('営業 | 予算なし、別担当、上限超過、停止は作成前に拒否。期限・費用欠測・他受付で使用済みなら予約維持',async()=>{
  for(const issue of ['absent','other','cap','stop','missing','already','expired'] as const){
    const sample=example(issue)
    await assert.rejects(sample.first())
    const {row,runs,status}=sample.state()
    if(['absent','other','cap','stop'].includes(issue)){
      assert.deepEqual([row.calls,runs,row.receipt],[0,0,null],issue)
      continue
    }
    assert.deepEqual([runs,status,row.calls,row.units,row.quota?.allocatedJpy,row.receipt?.state,row.receipt?.draft],
      [1,'review',1,4,280,'held',null],issue)
    assert.equal(row.quota?.charge?.expense,null)
    await assert.rejects(sample.flow().prepare(event,sales))
    assert.equal(sample.state().runs,1)
  }
})
