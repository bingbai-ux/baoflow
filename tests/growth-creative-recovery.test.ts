import assert from 'node:assert/strict'
import test from 'node:test'
import type { Database, Transaction } from '../src/lib/growth/crm-save'
import type { CreativeSession } from '../src/lib/growth/creative-transaction'
import { connectAssignedCreative, connectCreativeService, type AssignedCreative } from '../src/lib/growth/creative-owner'
import { connectCreativeRecovery, CreativeRecoveryUnconfirmed, type CreativeRecoveryAuthority,
  type CreativeRecoveryDuty } from '../src/lib/growth/creative-recovery'

const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const registration={dealId:id(9),campaignId:id(1),campaignRevision:4,rootId:id(2),writerId:id(3),
  directorId:id(4),reviewerId:id(5),requestId:id(6),revision:9}
type State='queued'|'running'|'done'|'review'|'failed'

// Transaction simulator only. It supplies no production duty. Keep the
// lower-level state transitions separate from the authenticated owner tests.
function example(initial:State){
  const controller=new AbortController()
  const attempt=initial==='queued'?0:1
  const duty:CreativeRecoveryDuty={...registration,attempt,operator:{role:'admin',actorId:id(7)},
    revoked:controller.signal,canRefer:true,stopped:true,jobId:'21'}
  let status=initial,writes=0,expired=false,lost=false,revoke=false
  const flags={skip:false,before:()=>{},after:()=>{},writer:registration.writerId,operator:id(7),
    dbWriter:registration.writerId,absent:false,overrides:{} as Partial<CreativeRecoveryDuty>,
    current:{} as Partial<CreativeRecoveryDuty>,guards:0,pins:0}
  const guards=new WeakMap<Transaction,()=>Promise<void>>()
  const db:Database&Transaction={
    async query(){throw Error('取引外の照会は許可しない')},
    async transaction(run){
      let staged=status
      const tx:Transaction={async query<T>(sql:string,args?:unknown[]){
        // Check only status and lease expiry leave the DB. The WHERE clause
        // must also reject a partial completion without returning the copy.
        let restricted=sql
        if(sql.includes('from bao_jobs.work')){
          assert.equal(sql.slice(0,sql.indexOf('from bao_jobs.work')).trim(),
            "select status,(status='running' and lease_until<=clock_timestamp()) as expired")
          const complete="jsonb_typeof(creative_archive->'copy')='object'"
          const empty=`creative_archive @> '{"copy":null,"units":null}'`
          assert.ok(sql.includes(complete)&&sql.includes(empty))
          restricted=sql.replace(complete,'').replace(empty,'')
        }
        assert.doesNotMatch(restricted,/sales_leads|contact|client_id|copy|assessment|select\s+\*|enqueue|claim_draft|finish\(/i)
        function reply(rows:unknown[]){return {rows:rows as T[]}}
        if(sql.includes('from public.profiles')){
          assert.match(sql,/w.id=auth.uid\(\) and w.role='sales'/)
          assert.match(sql,/p.id=\$2 and p.role::text=\$3 and p.id<>w.id/)
          return reply(args?.[0]===flags.dbWriter&&args[1]===id(7)&&args[2]==='admin'?[{}]:[])
        }
        if(sql.includes('from bao_jobs.work')){
          assert.match(sql,/creative_archive @> \$7::jsonb/)
          assert.match(sql,/sales_archive is null/)
          const key=['21',registration.writerId,registration.requestId,registration.campaignId,registration.revision,attempt]
          assert.deepEqual(args?.slice(0,6),key)
          assert.deepEqual(JSON.parse(String(args?.[6])),{...registration,attempt})
          return reply([{status:staged,expired:staged==='running'&&expired}])
        }
        if(sql.includes('update bao_jobs.work')){
          assert.equal(staged,'queued')
          assert.deepEqual(args,['21'])
          assert.match(sql,/status='queued' and attempts=0/)
        }else{
          assert.match(sql,/from bao_jobs.recover_draft/)
          assert.equal(staged,'running')
          assert.ok(expired)
          assert.deepEqual(args,[registration.writerId,registration.requestId,registration.campaignId,registration.revision])
        }
        staged='review'
        writes++
        if(revoke)controller.abort()
        return reply([{id:'21',status:staged}])
      }}
      const result=await run(tx)
      flags.before()
      const guard=guards.get(tx)
      if(guard&&!flags.skip){flags.guards++;await guard()}
      status=staged
      flags.after()
      if(lost){lost=false;throw Error('synthetic lost reply')}
      return result
    },
  }
  function pin(tx:Transaction,change:Partial<CreativeRecoveryDuty>={}){
    const snapshot={...duty,...flags.overrides,...change}
    return {duty:snapshot,async current(owner:Transaction){
      assert.equal(owner,tx)
      return {...snapshot,...flags.current}
    },beforeCommit(owner:Transaction,guard:()=>Promise<void>){
      assert.equal(owner,tx)
      assert.equal(guards.has(tx),false)
      guards.set(owner,guard)
    }}
  }
  const service=(change:Partial<CreativeRecoveryDuty>={})=>connectCreativeRecovery(db,async tx=>pin(tx,change))
  const recovery:CreativeRecoveryAuthority={async pin(tx,request){
    flags.pins++
    assert.deepEqual(request.writer,{actorId:flags.writer,role:'sales'})
    assert.deepEqual(request.operator,{actorId:flags.operator,role:'admin'})
    assert.equal(request.dealId,registration.dealId)
    return flags.absent?null:pin(tx)
  }}
  const login=(role:'sales'|'admin')=>(async()=>({
    actor:role==='sales'?flags.writer:flags.operator,db:{from(table:string){
      assert.equal(table,'profiles')
      return {select(){return this},eq(){return this},single:()=>({data:{role},error:null})}
    }},
  })) as unknown as AssignedCreative['writer']
  const disabled=async():Promise<never>=>{throw Error('復旧に企画・本文・連絡先は不要')}
  const assigned=(provider:CreativeRecoveryAuthority|null=recovery)=>connectAssignedCreative({
    db,recovery:provider??undefined,writer:login('sales'),current:disabled,planning:{plan:disabled,permit:disabled},
  },registration.dealId,login('admin'))
  return {service,assigned,flags,controller,writes:()=>writes,state:()=>status,expire:()=>{expired=true},
    lose:()=>{lost=true},revoke:()=>{revoke=true}}
}

test('停止済みの未取得だけを明示保留。応答喪失後は本文を読まず同じ受付を照会',async()=>{
  const f=example('queued')
  const view={requestId:registration.requestId,revision:9,attempt:0,status:'queued'}
  assert.deepEqual(await f.service({canRefer:undefined}).lookup(),view)
  await assert.rejects(f.service({canRefer:undefined}).recover())
  await assert.rejects(f.service({operator:{actorId:id(8),role:'admin'}}).recover())
  assert.deepEqual(await f.service({stopped:false}).recover(),view)
  assert.equal(f.writes(),0)
  f.lose()
  await assert.rejects(f.service().recover(),CreativeRecoveryUnconfirmed)
  assert.deepEqual(await f.service().lookup(),{...view,status:'review'})
  assert.deepEqual(await f.service().recover(),{...view,status:'review'})
  assert.equal(f.writes(),1)
})

test('有効な処理と確定済みは維持。期限切れは再実行せず保留し、職務取消ならロールバック',async()=>{
  const f=example('running')
  assert.equal((await f.service().recover()).status,'running')
  f.expire()
  assert.equal((await f.service().lookup()).status,'running')
  assert.equal(f.writes(),0)
  assert.equal((await f.service({stopped:false}).recover()).status,'review')
  assert.equal((await f.service().lookup()).attempt,1)
  assert.equal(f.writes(),1)
  for(const status of ['failed','review','done'] as const){
    const kept=example(status)
    assert.equal((await kept.service().lookup()).status,status)
    assert.equal((await kept.service().recover()).status,status)
    assert.equal(kept.writes(),0)
  }
  const revoked=example('queued')
  revoked.revoke()
  await assert.rejects(revoked.service().recover())
  assert.equal(revoked.state(),'queued')
})

test('担当接続 | 復旧の独立原本、本人とDBの主体、確定直前の実行をすべて照合',async()=>{
  const f=example('queued'),worker=f.assigned()
  assert.equal((await worker.lookupRecovery()).status,'queued')
  assert.equal((await worker.recover()).status,'review')
  assert.equal((await f.assigned().lookupRecovery()).status,'review')
  assert.deepEqual([f.writes(),f.flags.guards],[1,3])
  const missing=example('queued')
  await assert.rejects(missing.assigned(null).lookupRecovery())
  await assert.rejects(missing.assigned(null).recover())
  assert.deepEqual([missing.flags.pins,missing.writes()],[0,0])
  for(const problem of ['no-duty','writer','db','operator','same-person','changed','withdrawn','switched',
    'skip','another-signal','refer-denied']){
    const trial=example('queued'),{flags}=trial
    if(problem==='no-duty')flags.absent=true
    if(problem==='writer')flags.writer=id(11)
    if(problem==='db')flags.dbWriter=id(12)
    if(problem==='operator')flags.operator=id(13)
    if(problem==='same-person')flags.operator=flags.writer
    if(problem==='changed')flags.current={revision:10}
    if(problem==='withdrawn')flags.before=()=>trial.controller.abort()
    if(problem==='switched')flags.before=()=>{flags.operator=id(14)}
    if(problem==='skip')flags.skip=true
    if(problem==='another-signal')flags.current={revoked:new AbortController().signal}
    if(problem==='refer-denied')flags.overrides={canRefer:undefined}
    await assert.rejects(trial.assigned().recover(),problem)
    assert.deepEqual([trial.state(),trial.writes()],['queued',0],problem)
  }
})

test('担当接続 | 確定後の失効・応答喪失では元の受付の再照会だけ。別の受付への切替や再実行なし',async()=>{
  for(const lost of [false,true]){
    const f=example('queued'),worker=f.assigned()
    if(lost)f.lose()
    else f.flags.after=()=>f.controller.abort()
    await assert.rejects(worker.recover(),{name:'Error',next:'lookup'})
    assert.equal(f.state(),'review')
    await assert.rejects(worker.recover(),CreativeRecoveryUnconfirmed)
    if(!lost)await assert.rejects(worker.lookupRecovery())
    const renewed={revoked:new AbortController().signal,canRefer:undefined}
    f.flags.overrides={...renewed,requestId:id(88)}
    await assert.rejects(worker.lookupRecovery())
    f.flags.overrides=renewed
    const expected={requestId:registration.requestId,revision:9,attempt:0,status:'review'}
    assert.deepEqual(await worker.lookupRecovery(),expected)
    assert.deepEqual(await f.assigned().lookupRecovery(),expected)
    assert.equal(f.writes(),1)
  }
})

// No campaign grant or fresh assignment can replace this original ticket.
// The source and recovery appointment are supplied by independent records.
test('専用接続 | 正式受付と別の復旧任命を照合。取消・移管・応答不明後は同一受付を一度だけ処理',async()=>{
  const operator={actorId:id(7),role:'admin'} as const
  const ticket={...registration,attempt:0,operator} as const
  const login=(role:'sales'|'admin')=>(async()=>({
    actor:role==='sales'?ticket.writerId:operator.actorId,db:{from:()=>({
      select(){return this},eq(){return this},single:()=>({data:{role}}),
    })},
  })) as unknown as AssignedCreative['writer']
  const unavailable=async():Promise<never>=>{throw Error('復旧では制作の許諾を使わない')}
  let committed='queued',writes=0,retired=0
  function fresh(mode:'cancel'|'transfer'|'lost'|'lookup'|'other'){
    const original=new AbortController(),duty=new AbortController()
    const action=mode==='lookup'||mode==='other'?'lookup':'recover'
    let owner:Transaction|undefined,staged=committed,held=false
    const session:CreativeSession={
      async query<T>(sql:string){
        const rows=(r:unknown)=>({rows:[r] as T[]})
        if(sql.includes('double precision as at'))return rows({at:1000})
        if(sql.includes('from public.profiles'))return rows({})
        if(sql.includes('select id::text from bao_jobs.work'))return rows({id:'21'})
        if(sql.includes('select status,'))return rows({status:staged,expired:false})
        assert.match(sql,/update bao_jobs.work/)
        assert.equal(staged,'queued')
        writes++
        staged='review'
        return rows({id:'21',status:staged})
      },
      async exec(command){
        if(command==='commit'){
          committed=staged
          if(mode==='lost')throw Error('合成の確定応答喪失')
        }
      },
      discard(){retired++},
    }
    const service=connectCreativeService(session,{
      writer:login('sales'),current:unavailable,planning:{plan:unavailable,permit:unavailable},
      async retain(tx,records){
        assert.equal(tx,owner)
        assert.equal(records.length,1)
        const [key]=records
        assert.ok(key.kind==='recovery'&&key.action===action&&key.appointmentId===id(11)&&
          key.requestId===ticket.requestId&&key.operatorId===operator.actorId&&key.jobId==='21')
        held=true
        if(mode==='cancel')duty.abort()
        if(mode==='transfer')original.abort()
        return {transaction:tx,records,invalidated:duty.signal,confirmed:()=>committed===staged}
      },
    },ticket.dealId,login('admin'),{
      async original(tx){
        owner??=tx
        assert.equal(owner,tx)
        return {ticket,action,invalidated:original.signal}
      },
      async pin(tx,actor,deal,requested,selected){
        assert.equal(tx,owner)
        assert.deepEqual([actor,deal,requested,selected],[operator.actorId,ticket.dealId,action,ticket])
        return {id:id(11),revision:2,action,withdrawn:false,revoked:duty.signal,validUntil:null,
          ticket:mode==='other'?{...ticket,requestId:id(15)}:ticket}
      },
      async stopped(tx){assert.equal(owner,tx);return true},
    })
    return {service,held:()=>held}
  }
  for(const mode of ['cancel','transfer'] as const){
    const attempt=fresh(mode)
    await assert.rejects(attempt.service.recover())
    assert.ok(attempt.held())
    assert.equal(committed,'queued')
  }
  const lost=fresh('lost')
  await assert.rejects(lost.service.recover(),CreativeRecoveryUnconfirmed)
  assert.ok(lost.held())
  assert.deepEqual([committed,retired],['review',1])
  const previous=writes
  await assert.rejects(lost.service.recover(),CreativeRecoveryUnconfirmed)
  await assert.rejects(fresh('other').service.lookupRecovery())
  assert.deepEqual(await fresh('lookup').service.lookupRecovery(),{
    requestId:ticket.requestId,revision:ticket.revision,attempt:0,status:'review'})
  assert.equal(writes,previous)
})
