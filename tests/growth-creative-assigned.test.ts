import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import type { StaffScope } from '../src/lib/contracts/work'
import { databaseTime } from '../src/lib/growth/clock'
import { AssignedClaimUnconfirmed,bindAssignedDraftPin,bindCreativeDispatch,readAssignedDraftOriginal,type CreativeDispatch } from '../src/lib/growth/creative-assigned'
import type { Transaction } from '../src/lib/growth/crm-save'
import { connectIssuedCreativeService,type CreativeIssuer } from '../src/lib/growth/creative-issuer'
import type { AssignedCreative } from '../src/lib/growth/creative-owner'
import type { RecoveryRoster } from '../src/lib/growth/creative-recovery'
import type { CreativeSession } from '../src/lib/growth/creative-transaction'
import { AgentExercise } from '../src/lib/growth/engine'
import { director,event,id,pilot,reviewer } from './fixtures/growth'
import { pair } from './fixtures/growth-creative'
import { prepareCreativeQuota } from './fixtures/growth-quota-pg'
import { sales } from './fixtures/standard-cup'

const dealId=id(811),campaignId=id(812),requestId=id(813),appointmentId=id(814)
const original={dealId,campaignRevision:1,rootId:requestId,ownerId:sales.actorId,requestId,
  sourceId:campaignId,revision:2,jobId:'1',appointmentId,appointmentRevision:2}

test('専用取得で任命元や原受付が欠けると通常処理に戻らない',async()=>{
  assert.throws(()=>bindCreativeDispatch(dealId,()=>null),/専用担当/)
  assert.throws(()=>connectIssuedCreativeService({} as CreativeSession,dealId,()=>null),/発行元/)
  const invalidated=new AbortController().signal
  const reject=async()=>assert.fail('未照合の取得')
  const source:CreativeDispatch={original:async()=>({...original,invalidated}),pin:reject,claimAssignedDraft:reject}
  const gate=bindCreativeDispatch(dealId,()=>source)
  await assert.rejects(gate.claim({query:reject},{...original,requestId:id(815)}),/専用担当/)
  await assert.rejects(gate.match({query:reject},{...original,jobId:'2'}),/専用担当/)
})

test('別接続で任命元が保持する受付だけを照合し、後着の改稿や撤回後の処理を選ばない',async()=>{
  const stop=new AbortController(),next=new AbortController()
  const originalTicket={...original,invalidated:stop.signal}
  const renewed={...original,appointmentId:id(816),appointmentRevision:3,invalidated:next.signal}
  const {ownerId,revision,jobId}=original
  let reads=0,claims=0,ids=[jobId],withdraw=false
  function connection():Transaction{
    return {async query<T>(sql:string,args:unknown[]=[]){
      reads++
      assert.match(sql,/select id::text from bao_jobs.work/)
      assert.match(sql,/owner_id=auth.uid\(\)/)
      assert.match(sql,/creative_archive @> /)
      assert.doesNotMatch(sql,/claim|update|insert|recover|copy|order by/i)
      assert.deepEqual(args.slice(0,4),[ownerId,requestId,campaignId,revision])
      assert.deepEqual(JSON.parse(String(args[4])),{dealId,writerId:ownerId,campaignId,
        campaignRevision:1,rootId:requestId,requestId,revision})
      if(withdraw)next.abort()
      return {rows:ids.map(id=>({id})) as T[]}
    }}
  }
  const first=connection(),second=connection()
  const deny=async()=>{claims++;throw Error('再取得禁止')}
  const owner=new Map([[first,originalTicket],[second,renewed]])
  const source:CreativeDispatch={claimAssignedDraft:deny,pin:deny,
    original:readAssignedDraftOriginal(async tx=>owner.get(tx)??null)}
  const {match}=bindCreativeDispatch(dealId,()=>source)
  const old=await match(first,original)
  assert.equal(old.appointmentId,appointmentId)
  stop.abort()
  assert.throws(old.current)
  assert.equal((await match(second,original)).appointmentId,renewed.appointmentId)
  await assert.rejects(match(connection(),original))
  assert.equal(reads,2)
  for(const conflicts of [[],['2'],[jobId,'2']]){
    ids=conflicts
    await assert.rejects(match(second,original))
  }
  ids=[jobId]
  withdraw=true
  await assert.rejects(match(second,original))
  assert.deepEqual([reads,claims],[6,0])
})

test('制作の取得は同じ未着手の受付・停止版・作業任命を確定応答まで別々に確認する',async()=>{
  const tx:Transaction={query:async()=>assert.fail('取得前の照合でジョブには触れない')}
  const retired=new AbortController(),assigned=new AbortController()
  const stop={...original,transaction:tx,attempt:0 as const,retirementRevision:7,legacyStopped:true,legacyInUse:0,
    invalidated:retired.signal,confirmed:():boolean|null=>true}
  const work={...original,transaction:tx,attempt:0 as const,retirementRevision:7,action:'claim-draft' as const,
    invalidated:assigned.signal,confirmed:()=>true}
  const sources={retirement:async()=>stop,appointment:async()=>work}
  const pin=bindAssignedDraftPin(sources)
  assert.equal(await bindAssignedDraftPin(null)(tx),null)
  assert.equal(await pin({...tx}),null)
  stop.legacyInUse=1
  assert.equal(await pin(tx),null)
  stop.legacyInUse=0
  for(const grant of [null,{...work,action:'lookup' as const},{...work,retirementRevision:6},{...work,requestId:id(816)}]){
    assert.equal(await bindAssignedDraftPin({retirement:async()=>stop,appointment:async()=>grant})(tx),null)
  }
  const live=await pin(tx)
  assert.ok(live?.legacyStopped&&live.confirmed())
  work.appointmentRevision++
  assert.equal(live.legacyStopped,false)
  assert.ok(live.invalidated.aborted)
  const uncertain=await bindAssignedDraftPin({retirement:async()=>({...stop,confirmed:()=>null}),appointment:async()=>work})(tx)
  assert.ok(uncertain?.legacyStopped)
  assert.equal(uncertain.confirmed(),null)
  assert.ok(uncertain.invalidated.aborted)
  const replacement={...sources}
  const replaced=await bindAssignedDraftPin(replacement)(tx)
  replacement.appointment=async()=>work
  assert.equal(replaced?.confirmed(),null)
  assert.ok(replaced?.invalidated.aborted)
  const active=await pin(tx)
  retired.abort()
  assert.ok(active?.invalidated.aborted)
  assert.equal(await pin(tx),null)
})

// Invoked by the isolated #11 + #16 review with the existing candidate.sql,
// draft.sql and dispatch.mjs exports. No service connection, migration,
// production data or substitution when #11 is unavailable.
export async function verifyAssignedDraft(candidate:string,draft:string,
  claimAssignedDraft:CreativeDispatch['claimAssignedDraft']){
  let db=new PGlite()
  const ownerId=sales.actorId,reviewerId=reviewer.actorId
  const login=(who:StaffScope)=>(async()=>({actor:who.actorId,db:{from:()=>({
    select(){return this},eq(){return this},single:()=>({data:{role:who.role},error:null}),
  })}})) as unknown as AssignedCreative['writer']
  try{
    await db.exec(candidate)
    await db.exec(draft)
    await db.exec(`create schema auth;create function auth.uid() returns uuid language sql as
      $$select current_setting('test.owner',true)::uuid$$`)
    const authenticate=()=>db.query("select set_config('test.owner',$1,false)",[ownerId])
    await authenticate()
    const start=await databaseTime(db)
    const {left,right,choice}=await pair(start)
    const invalidated=new AbortController().signal,permitId=id(816)
    const lead={...event.lead,leadId:id(817),version:2}
    const ticket={...event,eventId:requestId,sourceId:lead.leadId,lead,revision:2,occurredAt:new Date(start).toISOString()}
    const target={dealId,lead,evidenceVersion:1,requestId:id(818)}
    const assignment={ownerId,reviewerId,target,requestId:id(819)}
    const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,
      baseline:left.receipt,trial:right.receipt,choice,original:left.original}
    const plan={campaignId,revision:1,dealId,directorId:director.actorId,medium:'web',
      selectedRequestId:choice.baseline,permitId,permitRevision:1,invalidated}
    const {evidence,...record}=left.live.record
    const permit={id:permitId,revision:1,assignment:'marketing',decision:'allowed',medium:'web',
      sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,use:choice.use,
      brandVersion:choice.brandVersion,validUntil:choice.validUntil,dealId,intakeId:target.requestId,
      clientId:lead.clientId,contactId:lead.contactId,leadId:lead.leadId,evidenceVersion:1,
      authorizationRevision:record.authorizationRevision,invalidated} as const
    type Mode='normal'|'old'|'withdraw'|'unknown'|'wrong'|'replace'|'unverified'|'switched'|'direct'
    let quota:Awaited<ReturnType<typeof prepareCreativeQuota>>|undefined
    let discarded=0,claims=0,unverifiedCosts=0
    function open(actor:StaffScope=sales,mode:Mode='normal'){
      const lookup={dealId,campaignId,campaignRevision:1,rootId:requestId,writerId:ownerId,reviewerId,
        directorId:director.actorId,operator:reviewer,requestId,revision:2,attempt:mode==='unverified'?0:1} as const
      const roster:RecoveryRoster={
        original:async()=>({ticket:lookup,action:'lookup',invalidated}),
        pin:async()=>({id:id(mode==='unverified'?821:820),revision:1,validUntil:null,action:'lookup',
          ticket:lookup,withdrawn:false,revoked:invalidated}),
        // This is the campaign state. It cannot attest to worker retirement.
        stopped:async()=>mode!=='unverified',
      }
      const worker=new AbortController()
      let committed=false,connection:object|undefined
      const session:CreativeSession={
        async query<T>(sql:string,args:unknown[]=[]){
          // CRM identities and grants are synthetic. Job reads, leases,
          // commands and the transaction boundary run on the real fixture.
          const rows=(...items:unknown[])=>({rows:structuredClone(items) as T[]})
          if(sql.includes('pin_sales_scope'))return rows({id:assignment.requestId})
          if(sql.includes('as evidence'))return rows({evidence})
          if(sql.includes('from public.profiles w'))return rows({ok:1})
          if(sql.includes('from public.profiles'))return rows(...[sales,reviewer,director].map(p=>({id:p.actorId,role:p.role})))
          if(sql.includes('from sales_lead_queue q'))return rows({owner:ownerId,intakeOwner:ownerId,
            intakeOn:ticket.occurredAt.slice(0,10),permission:'allowed',evidenceVersion:1,recordedAt:ticket.occurredAt,agreed:false})
          if(sql.includes('bao_jobs.claim_draft'))claims++
          return db.query<T>(sql,args)
        },
        async exec(command){
          if(command.startsWith('begin'))connection=undefined
          await db.exec(command)
          committed=command==='commit'
        },
        discard(){discarded++},
      }
      const dispatch:CreativeIssuer['service']['dispatch']={
        claimAssignedDraft,
        async original(tx){
          connection??=tx
          assert.equal(tx,connection)
          return {...original,invalidated,jobId:mode==='wrong'?'99':original.jobId}
        },
        sources:mode==='unverified'?null:{
          async retirement(tx){
            assert.equal(tx,connection)
            return {jobId:'1',ownerId,requestId,sourceId:campaignId,revision:2,attempt:0,transaction:tx,
              retirementRevision:7,legacyStopped:true,legacyInUse:0,invalidated,confirmed:()=>committed}
          },
          async appointment(tx){
            assert.equal(tx,connection)
            return {...original,transaction:tx,action:'claim-draft',attempt:0,retirementRevision:7,
              appointmentRevision:mode==='old'?1:2,invalidated:worker.signal,confirmed:()=>mode==='unknown'?null:committed}
          },
        },
      }
      const planning={plan:async()=>plan,permit:async()=>permit}
      const service:CreativeIssuer['service']={
        writer:login(sales),dispatch,planning,
        async current(tx){
          // The same permit value returned by a different owner is insufficient.
          if(mode==='replace')planning.permit=async()=>permit
          connection??=tx
          assert.equal(tx,connection)
          return {campaign,event:ticket,assignment,record:{...record,ref:lead},product:left.live.product,invalidated,policy:pilot}
        },
        quota:mode==='unverified'?async()=>{unverifiedCosts++;return null}:quota?.read??(async()=>null),
        async retain(tx,keys){
          assert.equal(tx,connection)
          if(keys.some(k=>k.kind==='quota')){
            assert.deepEqual(keys.map(k=>k.kind).sort(),['assignment','quota','rights'])
            if(mode==='withdraw')worker.abort()
          }
          return {records:keys,transaction:tx,invalidated,confirmed:()=>committed}
        },
      }
      const issued:CreativeIssuer={dealId,service,roster,invalidated}
      if(mode==='direct')Object.assign(dispatch,{pin:bindAssignedDraftPin(dispatch.sources)})
      const connected=connectIssuedCreativeService(session,dealId,()=>issued,login(actor))
      if(mode==='switched')Object.assign(dispatch,{sources:{...dispatch.sources}})
      return connected
    }
    assert.equal(await open().register(),'registered')
    const brief=await open(director).desk.open(dealId)
    assert.ok(brief.state==='selected'&&brief.version)
    assert.equal((await open(director).desk.save(dealId,brief.version,{action:'brief'})).state,'saved')
    quota=await prepareCreativeQuota(open(),start,campaignId,requestId,ticket)
    const queued=await db.dumpDataDir('none')
    const restart=async(loadDataDir:Blob)=>{
      await db.close()
      db=new PGlite({loadDataDir})
      await authenticate()
    }
    await restart(queued)
    const first=new AgentExercise(pilot)
    // A restarted process cannot infer a durable stop from a queued
    // ticket. A separate appointment may read only that original status.
    assert.throws(()=>open(sales,'direct'),/発行元/)
    await assert.rejects(open(sales,'switched').produce(first,quota.planner),/cutover unverified/)
    await assert.rejects(open(sales,'unverified').produce(first,quota.planner),/cutover unverified/)
    const observer=open(reviewer,'unverified')
    assert.deepEqual(await observer.lookupRecovery(),{requestId,revision:2,status:'queued',attempt:0})
    await assert.rejects(observer.recover())
    assert.deepEqual([claims,unverifiedCosts,first.history.length],[0,0,0])
    await assert.rejects(open(sales,'old').produce(first,quota.planner),/cutover unverified/)
    await assert.rejects(open(sales,'replace').produce(first,quota.planner),/発行元/)
    assert.equal(claims,0)
    await assert.rejects(open(sales,'withdraw').produce(first,quota.planner))
    assert.equal(claims,1)
    assert.equal((await open().lookup()).status,'queued')
    await assert.rejects(open(sales,'unknown').produce(first,quota.planner),AssignedClaimUnconfirmed)
    assert.deepEqual([claims,discarded,first.history.length],[2,1,0])
    await restart(await db.dumpDataDir('none'))
    await assert.rejects(open(reviewer,'wrong').lookupRecovery(),/専用担当/)
    assert.deepEqual(await open(reviewer).lookupRecovery(),{requestId,revision:2,status:'running',attempt:1})
    assert.equal(await open().produce(first,quota.planner),'lookup')
    assert.equal(claims,2)
    // Separate branch of the same synthetic initial state, no retry of
    // the unknown receipt. Check the normal quota and expense projection.
    await restart(queued)
    const engine=new AgentExercise(pilot)
    assert.equal(await open().produce(engine,quota.planner),'recorded')
    await quota.verify(()=>open())
    assert.deepEqual([engine.history.length,claims],[1,3])
  }finally{await db.close()}
}
