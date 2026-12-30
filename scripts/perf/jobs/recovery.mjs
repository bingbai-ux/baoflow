// Synthetic PG17 only. No mail, credentials, real users or external services.
import pg from 'pg'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
const { PGHOST, PGPORT, PGDATABASE, BAO_DISPOSABLE } = process.env
assert.deepEqual([PGHOST, PGPORT, PGDATABASE, BAO_DISPOSABLE], ['127.0.0.1','5437','postgres','1'])
const client = new pg.Client({ host: PGHOST, port: 5437, database: 'postgres', user: 'postgres', statement_timeout: 8000 })
await client.connect()
const run = async (sql,args=[]) => (await client.query(sql,args)).rows
const only = async (sql,args) => {
  const rows = await run(sql,args)
  assert.equal(rows.length,1)
  return rows[0]
}
const take = () => only('select * from bao_jobs.claim()')
const done = job => only("select bao_jobs.finish($1,$2,'done',$3) state",[job.id,job.attempts,randomUUID()])
const queue = kind => only('select bao_jobs.enqueue($1,$2,$3,$4,1) id',[randomUUID(),kind,randomUUID(),randomUUID()])
try {
  assert.equal((await only("select to_regnamespace('auth') is null and current_setting('server_version_num')::int / 10000 = 17 as ok")).ok,true)
  if (process.argv[2]==='setup') {
    assert.equal((await only("select count(*)::int n from bao_jobs.work where status='done'")).n,20)
    await queue('mail')
    const mail=await take()
    await run('begin')
    // Force time to pass inside this transaction, without sleeping for a five-minute lease.
    await run("update bao_jobs.work set lease_until=now()+interval '20 milliseconds' where id=$1",[mail.id])
    await run('select pg_sleep(0.05)')
    const state=await only('select lease_until>now() as prior,lease_until>clock_timestamp() as fresh from bao_jobs.work where id=$1',[mail.id])
    assert.deepEqual(state,{prior:true,fresh:false})
    await assert.rejects(done(mail),/lease expired/)
    await run('rollback')
    console.log('job-test: prior time check accepted expiry, post-lock check rejected completion')
    for(const kind of ['reminder','draft','catalog']) {
      await queue(kind)
      assert.equal((await take()).kind,kind)
    }
    assert.equal((await run('select * from bao_jobs.claim()')).length,0)
    await run("update bao_jobs.work set lease_until=clock_timestamp()-interval '1 second' where status='running'")
    await queue('draft')
  } else {
    assert.equal(process.argv[2],'recover')
    const counts = async () => Object.fromEntries((await run('select status,count(*)::int n from bao_jobs.work group by status')).map(r=>[r.status,r.n]))
    assert.deepEqual(await counts(),{done:20,running:4,queued:1})
    const old = await run("select * from bao_jobs.work where status='running'")
    const fresh=await take()
    assert.equal(fresh.kind,'draft')
    assert.equal(fresh.attempts,1)
    await done(fresh)
    assert.deepEqual(await counts(),{done:21,review:2,queued:2})
    assert.equal((await run("select * from bao_jobs.claim()")).length,0)
    await run("update bao_jobs.work set available_at=clock_timestamp() where status='queued'")
    const jobs=[await take(),await take()]
    assert.deepEqual(jobs.map(j=>j.kind).sort(),['catalog','draft'])
    for (const job of old) await assert.rejects(done(job),/lease expired/)
    for (const job of jobs) {
      assert.equal(job.attempts,2)
      assert.equal((await done(job)).state,'done')
    }
    assert.deepEqual(await counts(),{done:23,review:2})
    assert.deepEqual((await run("select kind from bao_jobs.work where status='review' and attempts=1 order by kind")).map(x=>x.kind),['mail','reminder'])
    assert.equal((await run('select * from bao_jobs.claim()')).length,0)
    console.log('job-test: 25 durable jobs, 23 done, mail and reminder held for review, 4 stale completions rejected')
  }
} finally {
  await client.end()
}
