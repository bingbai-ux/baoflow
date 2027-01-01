import assert from 'node:assert/strict'
import test from 'node:test'
import type { Database, Transaction } from '../src/lib/growth/crm-save'
import { connectCreativeRecovery, type CreativeRecoveryDuty } from '../src/lib/growth/creative-recovery'

const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const registration={dealId:id(9),campaignId:id(1),campaignRevision:4,rootId:id(2),writerId:id(3),
  directorId:id(4),reviewerId:id(5),requestId:id(6),revision:9}
type State='queued'|'running'|'done'|'review'|'failed'

function example(initial:State){
  const controller=new AbortController()
  const attempt=initial==='queued'?0:1
  const duty:CreativeRecoveryDuty={...registration,attempt,operator:{role:'admin',actorId:id(7)},
    revoked:controller.signal,canRefer:true,stopped:true,jobId:'21'}
  let status=initial,writes=0,expired=false,lost=false,revoke=false
  const db:Database={
    async transaction(run){
      let staged=status
      const tx:Transaction={async query<T>(sql:string,args?:unknown[]){
        assert.doesNotMatch(sql,/sales_leads|contact|client_id|copy|assessment|select\s+\*|enqueue|claim_draft|finish\(/i)
        function reply(rows:unknown[]){return {rows:rows as T[]}}
        if(sql.includes('from public.profiles'))
          return reply(args?.[0]===registration.writerId&&args[1]===id(7)&&args[2]==='admin'?[{}]:[])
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
      status=staged
      if(lost){lost=false;throw Error('synthetic lost reply')}
      return result
    },
  }
  const service=(change:Partial<CreativeRecoveryDuty>={})=>connectCreativeRecovery(db,async()=>({...duty,...change}))
  return {service,writes:()=>writes,state:()=>status,expire:()=>{expired=true},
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
  await assert.rejects(f.service().recover(),/synthetic lost reply/)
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
