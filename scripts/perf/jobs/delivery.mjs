// Disposable Postgres only. No API requests or real delivery.
import pg from 'pg'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
const {PGHOST,PGPORT,PGDATABASE,BAO_DISPOSABLE}=process.env
assert.deepEqual([PGHOST,PGPORT,PGDATABASE,BAO_DISPOSABLE],['127.0.0.1','5437','postgres','1'])
const pool=new pg.Pool({host:'127.0.0.1',port:5437,user:'postgres',database:'postgres',max:2,statement_timeout:8000})
const run=async (q,v)=>(await pool.query(q,v)).rows
const one=async (q,v)=>{
  const r=await run(q,v)
  assert.equal(r.length,1)
  return r[0]
}
const add=(actor,key,source,version=1)=>one("select bao_jobs.enqueue($1,'mail',$2,$3,$4) id",[actor,key,source,version])
const take=()=>one("select * from bao_jobs.claim()")
const health=async()=>Object.fromEntries(Object.entries(await one('select * from bao_jobs.health()')).map(([k,v])=>[k,Number(v)]))
const confirm=(id,op,receipt)=>one('select bao_jobs.confirm_delivery($1,$2,$3) state',[id,op,receipt])
const verify=async()=>{
  const jobs=await run("select * from bao_jobs.work where kind='mail' and status='review' order by id")
  assert.equal(jobs.length,2)
  const job=jobs[1]
  const op=randomUUID(),receipt=randomUUID()
  await assert.rejects(add(randomUUID(),randomUUID(),job.source_id),/already registered/)
  await assert.rejects(confirm(job.id,op,null),/missing proof/)
  await assert.rejects(confirm(job.id,null,receipt),/missing proof/)
  assert.equal((await confirm(job.id,op,receipt)).state,'done')
  assert.equal((await confirm(job.id,op,receipt)).state,'done')
  await assert.rejects(confirm(job.id,op,randomUUID()),/not in review/)
  await assert.rejects(confirm(jobs[0].id,op,receipt),e=>e.code==='23505')
  await assert.rejects(add(job.owner_id,randomUUID(),job.source_id),/already registered/)
  assert.equal((await add(job.owner_id,job.request_id,job.source_id)).id,job.id)
  assert.equal((await one('select count(*)::int AS n from bao_jobs.confirmations')).n,1)
  assert.equal((await health()).review,2)
  assert.deepEqual(await run('select * from bao_jobs.claim()'),[])
  // A distinct revision is a separate intent. No transport is called.
  const next=await add(job.owner_id,randomUUID(),job.source_id,2)
  assert.notEqual(next.id,job.id)
  const lease=await take()
  assert.equal(lease.id,next.id)
  await run("select bao_jobs.finish($1,1,'failed')",[lease.id])
  assert.equal((await health()).failed,1)
  const c=await pool.connect()
  try {
    await c.query('begin isolation level repeatable read')
    await assert.rejects(c.query('select * from bao_jobs.claim()'),/needs read committed/)
    await c.query('rollback')
    await c.query('create role no_jobs')
    await c.query('set role no_jobs')
    for(const q of ['select * from bao_jobs.health()','select * from bao_jobs.confirmations','select bao_jobs.confirm_delivery(1,null,null)']){
      await assert.rejects(c.query(q),e=>e.code==='42501')
    }
  } finally { c.release(true) }
  console.log('delivery-test: crash recovery, pending review, proof, replay, cross-actor conflict, isolation and unprivileged denial passed')
}
try {
  assert((await one("select to_regnamespace('auth') is null and current_setting('server_version_num')::int/10000=17 as ok")).ok)
  if(process.argv[2]==='prepare'){
    assert.equal((await health()).review,2)
    const intent=randomUUID()
    const both=await Promise.allSettled([add(randomUUID(),randomUUID(),intent),add(randomUUID(),randomUUID(),intent)])
    assert.equal(both.filter(x=>x.status==='fulfilled').length,1)
    assert.match(both.find(x=>x.status==='rejected').reason.message,/already registered/)
    assert.equal((await health()).waiting,1)
    const job=await take()
    assert.equal(job.source_id,intent)
    await run("update bao_jobs.work set lease_until=clock_timestamp()-interval '1 second' where id=$1",[job.id])
    assert.equal((await health()).expired,1)
    console.log('delivery-test: 2 distinct actors, 1 claimed mail intent persisted before forced shutdown')
  } else {
    assert.equal(process.argv[2],'verify')
    assert.equal((await health()).expired,1)
    assert.deepEqual(await run('select * from bao_jobs.claim()'),[])
    assert.equal((await health()).review,3)
    await verify()
  }
} finally { await pool.end() }
