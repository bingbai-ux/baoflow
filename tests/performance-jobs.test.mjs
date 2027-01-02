import {test} from 'node:test'
import assert from 'node:assert/strict'
import {PGlite} from '@electric-sql/pglite'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'

test('isolated job lifecycle: fence stale workers, never redeliver ambiguous mail',async t=>{
 const db=new PGlite()
 t.after(()=>db.close())
 await db.exec(readFileSync(new URL('../scripts/perf/jobs/candidate.sql',import.meta.url),'utf8'))
 const actor=randomUUID(),src=randomUUID(),req=randomUUID()
 const one=async(sql,args=[])=>(await db.query(sql,args)).rows[0]
 const add=(kind,key=randomUUID(),version=1)=>one('select bao_jobs.enqueue($1,$2,$3,$4,$5) as id',[actor,kind,key,src,version])
 const take=()=>one('select * from bao_jobs.claim()')
 const finish=(job,outcome,result=null)=>one('select bao_jobs.finish($1,$2,$3,$4) as state',[job.id,job.attempts,outcome,result])
 const expire=()=>db.exec("update bao_jobs.work set lease_until=now()-interval '1 second' where status='running'")
 const due=()=>db.exec("update bao_jobs.work set available_at=now() where status='queued'")
 const first=await add('mail',req)
 assert.deepEqual(await add('mail',req),first)
 await assert.rejects(add('mail',req,2),/conflict/)
 const mail=await take()
 await expire()
 assert.equal(await take(),undefined)
 await assert.rejects(finish(mail,'done',randomUUID()),/expired/)
 assert.equal((await one('select status from bao_jobs.work where id=$1',[first.id])).status,'review')
 await add('reminder')
 assert.equal((await finish(await take(),'retry')).state,'review')
 await add('catalog')
 const old=await take()
 await expire()
 await take()
 await due()
 const next=await take()
 await assert.rejects(finish(old,'done',randomUUID()),/expired/)
 assert.equal((await finish(next,'retry')).state,'queued')
 assert.equal(await take(),undefined)
 await due()
 assert.equal((await finish(await take(),'retry')).state,'failed')
 for(let i=0;i<20;i++)await add('draft')
 await assert.rejects(add('draft'),/queue full/)
 const jobs=[]
 for(let i=0;i<4;i++) jobs.push(await take())
 assert.equal(new Set(jobs.map(j=>j.id)).size,4)
 assert.equal(await take(),undefined)
 assert.equal((await finish(jobs[0],'done',randomUUID())).state,'done')
 await db.exec('create role outsider;set role outsider')
 await assert.rejects(take(),/permission denied/)
 await assert.rejects(one('select * from bao_jobs.work'),/permission denied/)
})
