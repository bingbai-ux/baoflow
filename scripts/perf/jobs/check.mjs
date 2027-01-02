// Run only with a fresh, disposable local Postgres, never against Preview.
import pg from 'pg'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
if(process.env.PGHOST!=='127.0.0.1'||process.env.PGPORT!=='5437')throw Error('fixture only')
const pool=new pg.Pool({max:12})
const actor=randomUUID(),key=randomUUID(),source=randomUUID()
const query=(sql,args)=>pool.query(sql,args).then(r=>r.rows)
await query(readFileSync(new URL('candidate.sql',import.meta.url),'utf8'))
const enqueue=(id)=>query("select bao_jobs.enqueue($1,'catalog',$2,$3,1) id",[actor,id,source])
const start=performance.now()
const duplicate=await Promise.all(Array.from({length:100},()=>enqueue(key)))
assert.equal(new Set(duplicate.flat().map(o=>o.id)).size,1)
console.log('100 equal submissions, 1 job, ms',Math.round(performance.now()-start))
await Promise.all(Array.from({length:19},()=>enqueue(randomUUID())))
const claim=()=>query('select * from bao_jobs.claim()')
let completed=0
for(let round=0;round<5;round++){
 const workers=(await Promise.all(Array.from({length:12},claim))).flat()
 assert.equal(workers.length,4)
 assert.equal(new Set(workers.map(j=>j.id)).size,4)
 await Promise.all(workers.map(async j=>{
  await query("select bao_jobs.finish($1,$2,'done',$3)",[j.id,j.attempts,randomUUID()])
  completed++
 }))
}
assert.equal(completed,20)
assert.equal((await claim()).length,0)
console.log('20 completed, 4 concurrent leases max')
await pool.end()
