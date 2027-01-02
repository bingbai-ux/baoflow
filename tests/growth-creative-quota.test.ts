import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { stableRecord,type Saved } from '../src/lib/growth/archive'
import { checkCreativeCase } from '../src/lib/growth/case-creative'
import type { CreativeDispatch } from '../src/lib/growth/creative-assigned'
import { creativeSelection } from '../src/lib/growth/creative-handoff'
import { connectCreativeService, type AssignedCreative } from '../src/lib/growth/creative-owner'
import { creativeWriter, retainCreativeClaim, trackCreativeSource, type CreativeSession } from '../src/lib/growth/creative-transaction'
import { appointedCreativeQuota, bindCreativeQuota, verifyCreativeQuota, type CreativeQuotaReader } from '../src/lib/growth/creative-quota'
import { creativeTicket } from '../src/lib/growth/creative-receipt'
import { connectCreativeCase, type CreativeHost } from '../src/lib/growth/creative-storage'
import { AgentExercise } from '../src/lib/growth/engine'
import { accepted, director, event, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { archiveFor, pair } from './fixtures/growth-creative'
import { sales } from './fixtures/standard-cup'

type RecordView=NonNullable<Awaited<ReturnType<CreativeQuotaReader>>>[number]

// Only this synthetic host uses the legacy in-memory claim. Restore the
// switch before returning so the ordinary path can be exercised as well.
async function withStack<T>(isolated:boolean,work:()=>Promise<T>){
  const previous=process.env.BAO_TEST_STACK
  if(isolated)process.env.BAO_TEST_STACK='isolated'
  else delete process.env.BAO_TEST_STACK
  try{return await work()}
  finally{
    if(previous===undefined)delete process.env.BAO_TEST_STACK
    else process.env.BAO_TEST_STACK=previous
  }
}

// In-memory images of #11, CRM and an independent pre-existing reservation.
// Neither generating a receipt nor counting units creates cost evidence.
async function exercise(){
  const {left,right,choice}=await pair()
  const live=new MockSales(),at=live.now(),campaignId=id(810),dealId=id(811),intake=id(812)
  const first={...event,eventId:id(813),revision:2,lead:{...event.lead,leadId:id(814),version:2},sourceId:id(814)}
  live.record={...live.record,ref:first.lead}
  const invalidated=new AbortController().signal,source={...archiveFor(live).source,campaignId}
  const target={lead:first.lead,requestId:intake,dealId,evidenceVersion:1}
  const scope={campaignId,target,event:first,source,invalidated}
  const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,
    baseline:left.receipt,trial:right.receipt,choice,original:left.original}
  const plan={campaignId,revision:1,dealId,directorId:director.actorId,medium:'web',
    selectedRequestId:choice[choice.option],permitId:id(834),permitRevision:1,invalidated}
  const permit={id:plan.permitId,revision:1,assignment:'marketing',decision:'allowed',medium:'web',
    sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,use:choice.use,
    brandVersion:choice.brandVersion,validUntil:choice.validUntil,dealId,intakeId:intake,
    clientId:first.lead.clientId,contactId:first.lead.contactId,leadId:first.lead.leadId,evidenceVersion:1,
    authorizationRevision:live.record.authorizationRevision,invalidated} as const
  const planning={plan:async()=>plan,permit:async()=>permit}
  const writerId=sales.actorId,reviewerId=reviewer.actorId
  const job=creativeTicket(first,writerId,campaignId),jobId='7'
  type Row={id:string;data:{authority:string;binding:string;version:number;attempt:number;link:unknown;copy:Saved|null}
    status:string;attempts:number;started:number|null;lease_until:string|null;result_id:string|null}
  let row:Row|null=null,root:Row|null=null
  let commits=0,claims=0
  const db:CreativeHost['db']={
    async transaction(run){
      const original=structuredClone({root,row})
      try{return await run(db)}catch(error){root=original.root;row=original.row;throw error}
    },
    async query<T>(sql:string,args:unknown[]=[]){
      const rows=(...items:unknown[])=>({rows:structuredClone(items) as T[]})
      if(sql.includes('clock_timestamp()'))return rows({at})
      if(sql.includes('from public.profiles'))return rows(...[sales,reviewer,director].map(p=>({id:p.actorId,role:p.role})))
      if(sql.includes('from sales_lead_queue q'))return rows({owner:writerId,intakeOwner:writerId,
        intakeOn:'2027-01-04',permission:live.decision,evidenceVersion:1,recordedAt:event.occurredAt,agreed:false})
      if(sql.includes('creative_archive as data'))return root?rows(root,row):row?rows(row):rows()
      if(sql.includes('bao_jobs.enqueue_draft'))return rows({id:row?'8':jobId})
      if(sql.includes('bao_jobs.write_creative')){
        const input=JSON.parse(String(args[6]))
        if(args[5]==='register'){
          root=row
          row={...creativeTicket(scope.event,writerId,campaignId),id:String(args[0]),status:'queued',attempts:0,started:null,
            lease_until:null,result_id:null,data:{...input,version:root?0:1,link:null,copy:null,units:null}}
        }else{
          assert.ok(row&&args[5]==='produce')
          row.data={...row.data,...input}
        }
        return rows({id:row.id,data:row.data})
      }
      assert.ok(row)
      if(sql.includes('bao_jobs.claim_draft')){
        claims++
        assert.equal(row.status,'queued')
        row={...row,attempts:1,status:'running',started:at,lease_until:new Date(at+300000).toISOString(),
          data:{...row.data,attempt:1}}
        return rows({id:row.id})
      }
      assert.match(sql,/bao_jobs\.finish/)
      commits++
      row={...row,status:'done',lease_until:null,result_id:scope.event.eventId}
      return rows({status:'done'})
    },
  }
  const stop=new AbortController()
  let allocation:RecordView|null=null,runs=0
  const quota=bindCreativeQuota({job,jobId,attempt:1,rootId:first.eventId},async(tx,key)=>{
    assert.equal(tx,db)
    assert.deepEqual(key,{job,jobId,attempt:1})
    return allocation?[allocation]:null
  })
  const host:CreativeHost={db,planning,quota,resolveRecovery:async()=>null,
    resolve:async()=>({actor:sales,writerId,reviewerId,policy:pilot,scope,campaign})}
  const open=()=>connectCreativeCase(host)
  assert.equal(await open().register(),'registered')
  const assigned={writerId,reviewerId,campaign:{...campaign,production:null},version:1,link:null}
  const {series}=await checkCreativeCase({...scope,ownerDb:db,planning:{actor:sales,reader:planning}},assigned)
  const selection=createHash('sha256').update(stableRecord([creativeSelection(assigned),series])).digest('hex')
  const registered=()=>row
  const stored=registered()
  assert.ok(stored)
  stored.data={...stored.data,version:2,link:{selection,stage:'briefed',history:[{}]}}
  const {authority,binding}=stored.data
  const reserved:RecordView={terms:{assignment:'marketing',ownerId:writerId,revision:2,policyVersion:pilot.version,
    validFrom:at-1,validUntil:at+9000,maxJpy:350,perCallJpy:100},policy:pilot,allocatedJpy:100,stopped:false,
    calls:1,units:pilot.unitsPerCall,invalidated:stop.signal,expense:null,appliedTo:null,
    reservation:{id:id(835),revision:1,termsRevision:2,reservedUnits:pilot.unitsPerCall,reservedJpy:100,
      target:{job,jobId,attempt:1,rootId:first.eventId,campaignRevision:1,authority,binding},expense:null}}
  const expense={evidenceId:id(836),revision:1,confirmed:true,jobId,requestId:first.eventId,ownerId:writerId,
    attempt:1,model:pilot.model,units:2,amountJpy:63}
  const settled:RecordView={...reserved,expense,units:2,allocatedJpy:63,appliedTo:first.eventId,
    reservation:{...reserved.reservation,expense}}
  allocation=reserved
  function run(after:RecordView|null=settled,withdraw=false){
    return withStack(true,()=>open().produce(new AgentExercise(pilot),{...mockPlanner,async generate(input,signal){
      runs++
      if(withdraw)stop.abort()
      allocation=after
      return mockPlanner.generate(input,signal)
    }}))
  }
  async function revision(){
    assert.equal(await run(),'recorded')
    const original=registered()
    assert.ok(original?.data.copy?.times)
    const assessment={...accepted,decision:'revise' as const,requestId:first.eventId,reviewerId,at}
    original.data.copy={...original.data.copy,assessment,times:{...original.data.copy.times,recorded:at}}
    original.data.link={selection,stage:'returned',history:[{},{},{}],edition:{requestId:first.eventId},
      assessment:createHash('sha256').update(stableRecord(assessment)).digest('hex')}
    original.data.version=4
    target.lead={...target.lead,version:first.revision+1}
    live.record={...live.record,ref:target.lead}
    scope.event={...first,eventId:id(849),lead:target.lead,revision:target.lead.version}
    assert.equal(await open().register(),'registered')
    const ticket={...await open().quotaRequest(),attempt:1}
    const revised={...expense,requestId:ticket.job.request_id,jobId:ticket.jobId,evidenceId:id(850),amountJpy:42}
    const reservation={...reserved.reservation,id:id(851),target:ticket}
    const held={...reserved,reservation,calls:2,units:expense.units+reservation.reservedUnits,
      allocatedJpy:expense.amountJpy+reservation.reservedJpy}
    const actual={...held,expense:revised,reservation:{...reservation,expense:revised},appliedTo:revised.requestId,
      units:expense.units+revised.units,allocatedJpy:expense.amountJpy+revised.amountJpy}
    let current:RecordView=held
    let changed=false
    const read=bindCreativeQuota(ticket,async()=>{
      if(changed&&root)root.data.binding='別の初稿'
      return [current]
    },{expense,read:quota})
    const worker=connectCreativeCase({...host,quota:read})
    return {held,actual,lookup:worker.lookup,changeOriginal:()=>{changed=true},produce(before:RecordView,after:RecordView){
      current=before
      return withStack(true,()=>worker.produce(new AgentExercise(pilot),{...mockPlanner,async generate(input,signal){
        runs++
        current=after
        return mockPlanner.generate(input,signal)
      }}))
    }}
  }
  // Same CRM and existing creative receipt through the dedicated owner.
  // Only the role, grant and COMMIT acknowledgement are simulated here.
  function connected(mode:'request'|'normal'|'missing'|'changed'|'unknown'|'withdraw',
    receipt?:'current'|'wrong'|'withdrawn'){
    const writer=(async()=>({actor:writerId,db:{from:()=>({
      select(){return this},eq(){return this},single:()=>({data:{role:'sales'}}),
    })}})) as unknown as AssignedCreative['writer']
    const assignment={target,ownerId:writerId,reviewerId,requestId:id(843)}
    const controls={rollback:false,committed:false,discarded:false,held:false,originals:0}
    const registration=new AbortController()
    let owner:object|undefined
    const dispatch:CreativeDispatch={
      async original(tx,deal){
        assert.equal(tx,owner)
        assert.equal(deal,dealId)
        controls.originals++
        return {jobId:receipt==='wrong'?'8':jobId,dealId,campaignRevision:1,rootId:first.eventId,ownerId:writerId,
          sourceId:campaignId,revision:first.revision,requestId:first.eventId,appointmentId:id(844),
          appointmentRevision:1,invalidated:registration.signal}
      },
      pin:async()=>assert.fail('照会で取得任命は使わない'),
      claimAssignedDraft:async()=>assert.fail('照会で取得しない'),
    }
    const session:CreativeSession={
      async query<T>(sql:string,args:unknown[]=[]){
        if(sql.includes('as evidence'))return {rows:[{evidence:live.record.evidence}] as T[]}
        return db.query<T>(sql,args)
      },
      async exec(command){
        controls.rollback=command==='rollback'
        controls.committed=command==='commit'
        if(controls.committed&&mode==='withdraw')stop.abort()
        if(controls.committed&&receipt==='withdrawn')registration.abort()
      },
      discard(){controls.discarded=true},
    }
    const service=connectCreativeService(session,{
      ...(receipt?{dispatch}:{}),
      writer,planning,async current(tx){
        owner=tx
        return {campaign,event:first,record:live.record,policy:pilot,assignment,invalidated,product:live.product}
      },
      async quota(tx,key){assert.notEqual(mode,'request');assert.equal(tx,owner);return quota(db,key)},
      async retain(tx,keys){
        assert.equal(tx,owner)
        if(mode==='request'){
          assert.deepEqual(keys.map(k=>k.kind).sort(),['assignment','rights'])
          controls.held=true
          return {transaction:tx,records:keys,invalidated,confirmed:()=>controls.committed}
        }
        assert.deepEqual(keys.map(k=>k.kind).sort(),['assignment','quota','rights'])
        const amount=keys.find(k=>k.kind==='quota')
        assert.ok(amount&&amount.expenseId===expense.evidenceId&&!('amountJpy' in amount))
        controls.held=true
        if(mode==='missing')return null
        return {transaction:tx,records:mode==='changed'?keys.slice(1):keys,invalidated,
          confirmed:()=>mode==='unknown'?null:controls.committed}
      },
    },dealId,writer)
    return {service,controls}
  }
  const other=()=>connectCreativeCase({...host,
    resolve:async()=>({actor:reviewer,writerId,reviewerId,policy:pilot,scope,campaign})})
  return {open,run,revision,connected,other,claims:()=>claims,reserved,settled,expense,supply:(value:RecordView|null)=>{allocation=value},counts:()=>[runs,commits]}
}

test('通常の制作は費用枠だけでは取得せず、任命のない接続からは実行しない',async()=>{
  const x=await exercise()
  const engine=new AgentExercise(pilot)
  await withStack(false,async()=>{
    await assert.rejects(x.open().produce(engine,mockPlanner),/制作/)
    const {service,controls}=x.connected('normal')
    await assert.rejects(service.produce(engine,mockPlanner),/制作/)
    assert.ok(!controls.held&&!controls.committed&&!controls.rollback)
    assert.equal((await x.open().lookup()).status,'queued')
  })
  assert.deepEqual([x.claims(),engine.history.length,...x.counts()],[0,0,0,0])
})

test('制作費の照会は営業本人が登録した着手前の受付と版だけ。予約も原稿も作らない',async()=>{
  const x=await exercise()
  const {service,controls}=x.connected('request')
  x.supply(null)
  assert.deepEqual(await service.quotaRequest(),{...x.reserved.reservation.target,attempt:0})
  assert.ok(controls.held&&controls.committed)
  assert.deepEqual(x.counts(),[0,0])
  await assert.rejects(x.other().quotaRequest(),/制作/)
  await assert.rejects(Reflect.apply(service.quotaRequest,null,['other']),/制作/)
})

test('専用の費用照会は同じ取引で任命元の受付を照合。別のジョブと確定応答中の失効は返さない',async()=>{
  const x=await exercise()
  x.supply(null)
  const valid=x.connected('request','current')
  assert.deepEqual(await valid.service.quotaRequest(),{...x.reserved.reservation.target,attempt:0})
  assert.equal(valid.controls.originals,1)
  const wrong=x.connected('request','wrong')
  await assert.rejects(wrong.service.quotaRequest(),/専用担当/)
  assert.ok(wrong.controls.rollback&&!wrong.controls.held)
  const changed=x.connected('request','withdrawn')
  await assert.rejects(changed.service.quotaRequest())
  assert.ok(changed.controls.committed)
  assert.deepEqual([x.claims(),...x.counts()],[0,0,0])
})

test('制作の原受付で一度だけ生成し、別の照会でも独立した実費と利用量を確認する',async()=>{
  const x=await exercise()
  assert.equal(await x.run(),'recorded')
  await assert.rejects(x.open().quotaRequest(),/制作/)
  assert.throws(()=>x.open().reviewStore(),/制作/)
  assert.equal(await x.run(),'lookup')
  const view=await x.open().lookup()
  assert.deepEqual([view.status,view.units,view.amountJpy,...x.counts()],['done',2,63,1,1])
  x.supply({...x.settled,appliedTo:id(879)})
  await assert.rejects(x.open().lookup(),/利用枠/)
})

test('改稿予約 | 同じ枠で初稿の確定分を含める。回数・使用量・金額不足は生成前に保留',async()=>{
  const x=await exercise()
  const {held,actual,produce,lookup,changeOriginal}=await x.revision()
  assert.deepEqual([held.allocatedJpy,actual.allocatedJpy],[163,105])
  for(const row of [{...held,calls:1},{...held,units:held.units-1},{...held,allocatedJpy:162},
    {...held,terms:{...held.terms,revision:3},reservation:{...held.reservation,termsRevision:3}}]){
    await assert.rejects(produce(row,actual),/利用枠/)
    assert.equal((await lookup()).status,'queued')
    assert.deepEqual(x.counts(),[1,1])
  }
  // Extra usage is not another charge for either draft.
  assert.equal(await produce({...held,units:7,allocatedJpy:170},{...actual,units:5,allocatedJpy:112}),'recorded')
  assert.equal((await lookup()).amountJpy,42)
  changeOriginal()
  await assert.rejects(lookup(),/制作/)
  assert.deepEqual(x.counts(),[2,2])
})

test('改稿精算 | 改稿単体の実費を超えていても、初稿と合わせた実費を下回れば確定しない',async()=>{
  const x=await exercise()
  const {held,actual,produce,lookup}=await x.revision()
  await assert.rejects(produce(held,{...actual,allocatedJpy:104}),/利用枠/)
  assert.equal(await produce(held,actual),'lookup')
  assert.equal((await lookup()).status,'running')
  assert.deepEqual(x.counts(),[2,1])
})

test('改稿審査 | 初稿と改稿を同じ取引で別々に照合。同額別版・別処理・欠測・確定中の撤回は保留',async()=>{
  const {settled,expense:first}=await exercise()
  const {target:root}=settled.reservation
  const campaign={campaignId:root.job.source_id,campaignRevision:root.campaignRevision}
  const next={...first,jobId:'8',requestId:id(851),evidenceId:id(852),amountJpy:42}
  const revised={...root,jobId:next.jobId,job:{...root.job,request_id:next.requestId,revision:root.job.revision+1},
    binding:'separate-revision'}
  const row={...settled,expense:next,appliedTo:next.requestId,calls:2,units:first.units+next.units,
    allocatedJpy:first.amountJpy+next.amountJpy,
    reservation:{...settled.reservation,id:id(853),target:revised,expense:next}}
  const at=settled.terms.validFrom+1
  assert.throws(()=>bindCreativeQuota(revised,async()=>[row]),/利用枠/)
  async function review(mode:string){
    const reserving=mode==='claim'
    const stop=new AbortController(),operations:string[]=[]
    const lease:CreativeSession={
      async query<T>(sql:string){assert.match(sql,/clock_timestamp/);return {rows:[{at}] as T[]}},
      async exec(command){
        operations.push(command)
        if(command==='commit'&&mode==='ack')stop.abort()
      },
      discard(){operations.push('discard')},
    }
    let transaction:object|undefined
    const writer=creativeWriter(lease,async(tx,keys)=>{
      assert.equal(transaction,tx)
      assert.deepEqual(keys.filter(k=>k.kind==='quota').map(k=>[k.requestId,k.expenseId,k.expenseRevision,k.initialFor]),
        [[first.requestId,first.evidenceId,first.revision,next.requestId],
          [next.requestId,reserving?null:next.evidenceId,reserving?null:next.revision,undefined]])
      if(mode==='withdraw')stop.abort()
      return {transaction:tx,records:keys,invalidated:row.invalidated,confirmed(){
        if(mode==='confirm')stop.abort()
        return operations.at(-1)==='commit'
      }}
    })
    const decide=writer.transaction(async tx=>{
      transaction=tx
      trackCreativeSource(tx,{...campaign,kind:'assignment',requestId:next.requestId,revision:revised.job.revision,
        salesRequestId:id(854),dealId:id(811)})
      if(reserving){
        trackCreativeSource(tx,{...campaign,kind:'rights',permitId:id(834),permitRevision:1,validUntil:'2027-02-01T00:00:00Z'})
        assert.ok(retainCreativeClaim(tx,{dealId:id(811),sourceId:campaign.campaignId,campaignRevision:campaign.campaignRevision,
          requestId:next.requestId,revision:revised.job.revision},{invalidated:row.invalidated,
          beforeCommit(){assert.ok(!row.invalidated.aborted)},confirmed:()=>operations.at(-1)==='commit'}))
      }
      const original=bindCreativeQuota(root,async(owner,ticket)=>{
        assert.equal(owner,tx)
        assert.deepEqual(ticket,{job:root.job,jobId:first.jobId,attempt:first.attempt})
        if(mode==='missing')return null
        const expense=mode==='revision'?{...first,revision:first.revision+1}:first
        return [{...settled,invalidated:stop.signal,expense,reservation:{...settled.reservation,expense}}]
      })
      const linked=bindCreativeQuota(revised,async(owner,ticket)=>{
        assert.equal(owner,tx)
        assert.deepEqual(ticket,{job:revised.job,jobId:next.jobId,attempt:next.attempt})
        if(reserving)return [{...row,expense:null,appliedTo:null,units:first.units+row.reservation.reservedUnits,
          allocatedJpy:first.amountJpy+row.reservation.reservedJpy,reservation:{...row.reservation,expense:null}}]
        return [mode==='calls'?{...row,calls:1}:mode==='units'?{...row,units:3}:
          mode==='short'?{...row,allocatedJpy:104}:mode==='terms'?{...row,terms:{...row.terms,maxJpy:400}}:row]
      },{expense:first,read:original})
      const read=reserving?linked:appointedCreativeQuota(linked,campaign.campaignId,first,next)
      const initial=mode==='job'?{...root,jobId:'9'}:mode==='attempt'?{...root,attempt:2}:
        mode==='old-first'?{...root,job:{...root.job,revision:root.job.revision-1}}:root
      const current=mode==='old-update'?{...revised,job:{...revised.job,revision:root.job.revision}}:revised
      await verifyCreativeQuota(read,tx,current,pilot,reserving?null:next.units,{target:initial,units:first.units})
    })
    if(mode==='normal'||reserving)await decide
    else if(mode==='ack'||mode==='confirm')await assert.rejects(decide,{next:'lookup'})
    else if(mode==='withdraw')await assert.rejects(decide,{reason:'unavailable'})
    else await assert.rejects(decide,/利用枠/)
    return operations.slice(1)
  }
  assert.deepEqual(await review('claim'),['commit'])
  assert.deepEqual(await review('normal'),['commit'])
  for(const mode of ['job','attempt','old-first','old-update','revision','missing','calls','units','short','terms','withdraw'])
    assert.deepEqual(await review(mode),['rollback'],mode)
  assert.deepEqual(await review('ack'),['commit','discard'])
  assert.deepEqual(await review('confirm'),['commit','discard'])
})

test('枠が不明・上限超過・別担当・別指示・停止では原稿を作らない',async()=>{
  const {supply,run,reserved:r,counts,open}=await exercise()
  for(const row of [null,{...r,allocatedJpy:351},{...r,calls:pilot.maxCalls+1},{...r,units:pilot.maxUnits+1},
    {...r,terms:{...r.terms,ownerId:id(870)}},{...r,policy:{...pilot,prompt:'other'}},{...r,stopped:true}]){
    supply(row)
    await assert.rejects(run(),/利用枠/)
  }
  assert.deepEqual(counts(),[0,0])
  assert.equal((await open().lookup()).status,'queued')
})

test('生成中の取消・未確定費・別版は確定も再実行もせず同じ受付を照会する',async()=>{
  for(const reason of ['withdraw','unknown','revision']){
    const {run,settled:s,counts,open}=await exercise()
    const actual=reason==='revision'?{...s,reservation:{...s.reservation,revision:2}}:reason==='unknown'?null:s
    await assert.rejects(run(actual,reason==='withdraw'))
    assert.equal(await run(),'lookup')
    const view=await open().lookup()
    assert.deepEqual([view.status,view.amountJpy,view.units,...counts()],['running',null,null,1,0])
  }
})

test('専用接続 | 権利・原受付・確定費を同じ接続で保持。不明は保留し、応答後の失効は再照会',async()=>{
  const x=await exercise()
  assert.equal(await x.run(),'recorded')
  for(const mode of ['missing','changed','unknown','normal','withdraw'] as const){
    const {service,controls}=x.connected(mode)
    if(mode==='normal')assert.equal((await service.lookup()).amountJpy,63)
    else if(mode==='missing'||mode==='changed'){
      await assert.rejects(service.lookup())
      assert.ok(controls.rollback&&!controls.committed&&!controls.discarded)
    }else{
      await assert.rejects(service.lookup(),{next:'lookup'})
      assert.ok(controls.committed&&controls.discarded&&!controls.rollback)
      await assert.rejects(service.lookup(),/接続/)
    }
    assert.ok(controls.held)
  }
  assert.deepEqual(x.counts(),[1,1])
})
