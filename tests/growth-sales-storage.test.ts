import assert from 'node:assert/strict'
import test from 'node:test'
import type { ArchiveReceipt } from '../src/lib/growth/crm-archive'
import type { Transaction } from '../src/lib/growth/crm-save'
import { reserveSalesQuota, settleSalesQuota, type SalesCharge, type SalesQuota } from '../src/lib/growth/sales-quota'
import { bindIssuedSales, connectAssignedSales, createAssignedSalesCase, type AssignedSales } from '../src/lib/growth/sales-owner'
import { accepted, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { exerciseNow, lead, sales } from './fixtures/standard-cup'

// Interface exercise only. PostgreSQL indexes and row locks need the isolated stack.
test('営業保管 | 未解決額は残し、実費0円を一度確定。原稿・独立審査・引取の再照会で加算しない',async()=>{
  const ownerId=sales.actorId,reviewerId=reviewer.actorId,requestId=id(910),jobId='71'
  const a={ownerId,reviewerId,requestId,target:{lead,requestId:id(911),dealId:id(912),evidenceVersion:1}}
  const at=Date.parse(exerciseNow)
  let saved:(ArchiveReceipt&{charge:SalesCharge})|null=null
  let costReads=0,linked=true,proofJob:string|null=jobId
  let status='running',writes=0,expense:SalesQuota['expense']=null,available=true
  const receipt:ArchiveReceipt={requestId,jobId,attempt:1,clientId:lead.clientId,contactTag:'c'.repeat(64),
    binding:'b'.repeat(64),source:'a'.repeat(64),units:4,state:'reserved',withdrawn:false,
    draft:null,assessment:null,recorded:null,handed:null}
  const tx:Transaction={async query<T>(sql:string,args:unknown[]=[]){
    const one=(row:unknown)=>({rows:[structuredClone(row)] as T[]})
    if(sql.includes('pg_try_advisory_xact_lock'))return one({locked:available})
    if(sql.includes('as reserved')){
      assert.deepEqual(args,[ownerId,requestId,lead.leadId,lead.version,a.target.dealId,a,reviewerId])
      return linked?one({id:jobId,attempts:1,reserved:saved!==null}):{rows:[]}
    }
    if(sql.includes('pin_sales_scope'))return one({id:requestId})
    if(sql.includes('k.payload as assignment'))return one({assignment:a,registered:true})
    if(sql.includes('as unused'))return one({unused:true,jobId})
    if(sql.includes('with prior as')){
      assert.deepEqual(args,[ownerId,requestId,lead.leadId,lead.version,expense?.evidenceId??null])
      return one({jobId,status,saved,attempts:1,held:saved?.state==='held',complete:true,
        calls:saved?2:1,units:4+(saved?.units??0),appliedTo:saved?.charge.expense?requestId:null,
        allocated:100+(saved?.charge.expense?.amountJpy??saved?.charge.reservedJpy??0)})
    }
    if(sql.startsWith('update bao_jobs.work set sales_archive=')){
      assert.deepEqual(args.slice(0,5),[ownerId,requestId,lead.leadId,lead.version,jobId])
      assert.deepEqual(args[6],saved)
      saved=structuredClone(args[5]) as ArchiveReceipt&{charge:SalesCharge}
      if(sql.includes("'recorded'"))saved={...saved,recorded:at}
      if(sql.includes("'handed'"))saved={...saved,handed:at}
      writes++
      return one({id:jobId})
    }
    if(sql.includes('clock_timestamp()'))return one({at})
    assert.fail('想定外の照会')
  }}
  const stop=new AbortController(),active=stop.signal
  const source:AssignedSales={
    ownerId,dealId:a.target.dealId,policy:pilot,planner:mockPlanner,evidence:async()=>null,
    current:()=>active,db:{...tx,transaction:run=>run(tx)},
    async budget(connection,assignment){
      assert.equal(connection,tx)
      assert.deepEqual(assignment,a)
      return {policy:pilot,terms:{ownerId,assignment:'sales',revision:1,policyVersion:pilot.version,
        validFrom:at-1000,validUntil:at+1000,maxJpy:200,perCallJpy:100},stopped:false}
    },
    async expense(connection,ticket){
      assert.equal(connection,tx)
      assert.deepEqual(ticket,{ownerId,requestId,jobId,attempt:1})
      costReads++
      return expense
    },
    async delivery(connection,scope,id){
      assert.equal(connection,tx)
      assert.equal(id,jobId)
      return proofJob?{scope,jobId:proofJob,state:'unsent',evidenceId:'synthetic',invalidated:active}:null
    },
  }
  const issued=bindIssuedSales(a,()=>source)
  const connect=()=>connectAssignedSales(issued)
  const store=connectAssignedSales(source).runtime.storage
  const read=()=>issued.db.transaction(connection=>connect().runtime.storage.lock(connection,a))
  await assert.rejects(connect().runtime.storage.lock(tx,a))
  await assert.rejects(issued.db.transaction(connection=>issued.budget(connection,{...a,requestId:id(927)})))
  assert.throws(()=>bindIssuedSales({...a,reviewerId:ownerId},()=>source))
  assert.throws(()=>bindIssuedSales({...a,ownerId:id(927)},()=>source))
  await assert.rejects(store.lock(tx,{...a,ownerId:id(930)}))
  linked=false
  await assert.rejects(read())
  linked=true
  const before=await read()
  const reserve={kind:'reserve',receipt,charge:reserveSalesQuota(before,receipt)} as const
  assert.equal(costReads,0)
  await store.write(tx,a,reserve)
  const pending=await read()
  assert.equal(pending.quota?.allocatedJpy,200)
  assert.throws(()=>settleSalesQuota(a,pending,2))
  await assert.rejects(store.write(tx,a,reserve))
  const draft={requestId,writerId:ownerId,at,score:null,revision:lead.version,assignment:'sales',text:'合成原稿'} as const
  expense={ownerId,requestId,jobId,attempt:1,evidenceId:id(913),revision:1,confirmed:true,model:pilot.model,
    units:2,amountJpy:0}
  const receive={kind:'receive',draft,used:2,charge:settleSalesQuota(a,await read(),2)} as const
  expense={...expense,amountJpy:null}
  await assert.rejects(store.write(tx,a,receive))
  assert.equal((await read()).quota?.allocatedJpy,200)
  expense={...expense,amountJpy:0}
  await store.write(tx,a,receive)
  status='done'
  await assert.rejects(store.write(tx,a,receive))
  const assessment={...accepted,reviewerId,requestId,at}
  await store.write(tx,a,{kind:'assess',assessment})
  await store.write(tx,a,{kind:'handoff'})
  await assert.rejects(store.write(tx,a,{kind:'handoff'}))
  const row=await read()
  assert.deepEqual([row.calls,row.units,row.quota?.allocatedJpy,row.quota?.appliedTo],[2,6,100,requestId])
  assert.deepEqual(row.receipt,{...receipt,draft,state:'received',units:2,assessment,recorded:at,handed:at})
  const delivery={assignment:a,requestId:id(915),receivedAt:at}
  assert.equal(await connect().follow!.inspect(delivery),'unsent')
  proofJob='72'
  await assert.rejects(connect().follow!.inspect(delivery))
  proofJob=null
  assert.equal(await connect().follow!.inspect(delivery),'unknown')
  await store.write(tx,a,{kind:'withdraw'})
  assert.deepEqual((await read()).quota,row.quota)
  assert.equal(writes,5)
  available=false
  await assert.rejects(read())
  available=true
  const prior=costReads
  await assert.rejects(issued.db.transaction(connection=>issued.expense(connection,
    {ownerId,requestId,jobId:'72',attempt:1})))
  assert.equal(costReads,prior)
  // Replacing the source with a value-identical reader before the owner
  // decides the transaction must invalidate this binding, even without a write.
  await assert.rejects(issued.db.transaction(async connection=>{
    await connect().runtime.storage.lock(connection,a)
    source.expense=source.expense.bind(source)
  }))
  const resumed=bindIssuedSales(a,()=>source)
  stop.abort()
  await assert.rejects(resumed.db.transaction(async()=>true))
  assert.equal(writes,5)
})

test('営業受付 | 担当、費用、未送信を画面から指定できない',async()=>{
  let reads=0
  const submit=createAssignedSalesCase(async()=>{reads++;return null},async()=>{reads++;return null})
  for(const extra of [{ownerId:sales.actorId},{reviewerId:reviewer.actorId},{amountJpy:0},{delivery:'unsent'}]){
    assert.deepEqual(await submit({action:'lookup',dealId:id(912),...extra}),{state:'hold',action:null})
  }
  assert.equal(reads,0)
})
