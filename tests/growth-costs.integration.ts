import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { dateInJapan } from '../src/lib/leads/lead'
import { accepted, id, reviewer } from './fixtures/growth'
import { costStore, funds, propose, reopen, sample, seedCosts } from './fixtures/growth-costs'
import { sales } from './fixtures/standard-cup'

async function saved(db:PGlite,anchor:number,withdrawals:number){
  const {rows}=await db.query(`select d.units,l.policy->'maxUnits' as cap,v.original,
    d.assessment=v.original as unchanged,(select count(*)::int from test_growth.withdrawals) as withdrawals,
    (select count(*)::int from bao_jobs.work) as requests
    from test_growth.drafts d join test_growth.verdicts v using(request) cross join test_growth.limits l`)
  assert.deepEqual(rows,[{units:2,cap:5,original:{...accepted,requestId:sample(anchor).started.eventId,
    reviewerId:reviewer.actorId,at:anchor},unchanged:true,withdrawals,requests:1}])
}

test('費用原本 | 保存処理の終了後も同一受付と判定日を照合し、別の処理が600→0→600と改訂すれば旧版を拒否',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-growth-costs-'))
  const anchor=Date.now(),trial=sample(anchor)
  try{
    execFileSync(process.execPath,['--import','tsx',fileURLToPath(new URL('./fixtures/growth-costs.ts',import.meta.url)),dir,String(anchor)],
      {env:{NODE_ENV:'test',TMPDIR:tmpdir(),TSX_DISABLE_CACHE:'1'},timeout:30000})
    let db=new PGlite(join(dir,'isolated'))
    try{
      await saved(db,anchor,0)
      const other=costStore(db,trial),first=await other.read()
      assert.deepEqual(first,{revision:1,terms:funds})
      for(const patch of [{day:''},{job:{...trial.job,owner_id:''}},{job:{...trial.job,request_id:''}},
        {day:dateInJapan(new Date(anchor))},{job:{...trial.job,owner_id:reviewer.actorId}},
        {job:{...trial.job,source_id:id(4321)}},{job:{...trial.job,request_id:reviewer.actorId}},
        {job:{...trial.job,revision:trial.job.revision+1}}])
        await assert.rejects(propose(db,{...trial,...patch},1),/費用原本/)
      await assert.rejects(propose(db,trial,1,async()=>{
        const zero=await other.replace(first,0)
        assert.equal(zero.revision,2)
        const held=await propose(db,trial,2)
        assert.equal(held.proposalJpy,null)
        assert.deepEqual(held.reasons,['予算枠と提案額を確認'])
        assert.deepEqual(await other.replace(zero,600),{revision:3,terms:funds})
      }),/再照合.*保留/)
      await assert.rejects(other.replace(first,0),/改訂/)
      await db.close()
      db=new PGlite(join(dir,'isolated'))
      assert.deepEqual(await costStore(db,trial).read(),{revision:3,terms:funds})
      for(const stale of [1,2])await assert.rejects(propose(db,trial,stale),/改訂番号/)
      const fresh=await propose(db,trial,3)
      assert.deepEqual([fresh.referralJpy,fresh.contributionJpy,fresh.proposalJpy],[80,13,300])
      await saved(db,anchor,0)
      await assert.rejects(propose(db,trial,3,async()=>{
        await db.query('delete from test_growth.costs where request=$1',[trial.started.eventId])
      }),/費用原本がありません/)
      await assert.rejects(propose(db,trial,3),/費用原本がありません/)
      await saved(db,anchor,0)
    }finally{await db.close()}
  }finally{await rm(dir,{recursive:true,force:true})}
})

for(const reason of ['素材期限','営業停止'])test('費用原本 | 判定応答中の'+reason+'で撤回し再利用を止める',async()=>{
  const db=new PGlite()
  const anchor=Date.now(),trial=sample(anchor)
  try{
    await seedCosts(db,anchor)
    if(reason==='素材期限'){
      trial.at=trial.expires-1
      assert.equal((await propose(db,trial,1)).proposalJpy,300)
    }
    await assert.rejects(propose(db,trial,1,async({source})=>{
      if(reason==='素材期限')source.now=()=>trial.expires
      else{
        const other=reopen(db,trial)
        other.source.growth=async()=> 'stopped'
        await assert.rejects(other.flow.prepare(trial.started,sales),/連絡を保留/)
      }
    }),reason==='素材期限'?/利用許可/:/停止中/)
    await assert.rejects(propose(db,trial,1),/停止中/)
    await saved(db,anchor,1)
  }finally{await db.close()}
})
