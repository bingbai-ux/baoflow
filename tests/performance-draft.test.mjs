import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'

test('営業原稿の受付・本人の対象取得と復旧は既存の一件に収束し一括再実行しない',async t=>{
 const db=new PGlite()
 t.after(()=>db.close())
 const sql=name=>readFileSync(new URL('../scripts/perf/jobs/'+name+'.sql',import.meta.url),'utf8')
 const original=sql('candidate')
 assert.equal(createHash('sha256').update(original).digest('hex'),'39d6c8f22642e242a60c552f8d80a93da77378dc3d91963924af9f165db7e475')
 await db.exec(original)
 const who=randomUUID(),other=randomUUID()
 const ticket=()=>[who,randomUUID(),randomUUID(),1]
 const rows=async(q,args=[])=>(await db.query(q,args)).rows
 const add=async key=>(await rows('select bao_jobs.enqueue_draft($1,$2,$3,$4)::text as id',key))[0].id
 const fields='id::text,owner_id,kind,request_id,source_id,revision::integer,status,attempts,lease_until::text,result_id'
 const claim=key=>rows('select '+fields+' from bao_jobs.claim_draft($1,$2,$3,$4)',key)
 const recover=async key=>(await rows('select '+fields+' from bao_jobs.recover_draft($1,$2,$3,$4)',key))[0]
 const general=()=>rows('select kind from bao_jobs.claim_dispatch()')
 const legacyClaim=()=>rows('select kind from bao_jobs.claim()')
 const enqueue=async kind=>(await rows("select bao_jobs.enqueue($1,$5,$2,$3,$4) as id",[...ticket(),kind]))[0].id
 const health=async()=>(await rows(`select waiting::int,active::int,expired::int,
   oldest_due_seconds>=0 as finite from bao_jobs.health()`))[0]
 const finish=(id,action,result=null)=>rows('select bao_jobs.finish($1,1,$2,$3) as state',[id,action,result])
 const expire=id=>rows("update bao_jobs.work set lease_until=clock_timestamp()-interval '1 second' where id=$1",[id])

 // Simulate pre-extension rows: a previous dispatcher has already retried.
 const legacy=ticket(),again=ticket()
 const before=await enqueue('catalog')
 await rows("insert into bao_jobs.work(owner_id,kind,request_id,source_id,revision,attempts) values ($1,'draft',$2,$3,$4,1)",legacy)
 await rows(`insert into bao_jobs.work(owner_id,kind,request_id,source_id,revision,status,attempts,lease_until)
   values ($1,'draft',$2,$3,$4,'running',2,now()+interval '1 hour')`,again)
 await db.exec(sql('draft'))
 // Non-drafts on both sides of an old queued draft must progress without
 // a sales identity. The old exercise entry would stop at the draft.
 const after=await enqueue('catalog')
 assert.deepEqual(await general(),[{kind:'catalog'}])
 await finish(before,'done',randomUUID())
 await assert.rejects(legacyClaim(),/use claim_dispatch/)
 assert.deepEqual(await general(),[{kind:'catalog'}])
 await finish(after,'done',randomUUID())
 assert.deepEqual(await health(),{waiting:1,active:1,expired:0,finite:true})
 const a=ticket(),b=ticket()
 await assert.rejects(add(a),/draft context/)
 // No login or network. The subject exists in this in-memory fixture only.
 await db.exec(`create schema auth;create function auth.uid() returns uuid language sql as
   $$select current_setting('test.owner',true)::uuid$$`)
 const login=id=>rows("select set_config('test.owner',$1,false)",[id])
 await login(who)
 assert.equal((await recover(legacy)).status,'review')
 assert.equal((await recover(again)).status,'review')
 const first=await add(a),second=await add(b)
 // Draft-only monitoring must not try to cast infinity to bigint.
 assert.deepEqual(await health(),{waiting:2,active:0,expired:0,finite:true})
 await assert.rejects(legacyClaim(),/use claim_dispatch/)
 assert.equal(await add(a),first)
 await assert.rejects(add([who,randomUUID(),a[2],1]),/conflict/)
 await assert.rejects(add([who,a[1],a[2],2]),/conflict/)
 await login(other)
 await assert.rejects(claim(b),/draft context/)
 await assert.rejects(add([other,randomUUID(),b[2],1]),/conflict/)
 assert.equal(await recover([other,...b.slice(1)]),undefined)
 await login(who)
 assert.deepEqual(await general(),[])
 assert.deepEqual(await claim([who,b[1],a[2],1]),[])
 const [lease]=await claim(b)
 assert.equal(lease.id,second)
 assert.equal(lease.status,'running')
 assert.equal(lease.attempts,1)
 assert.deepEqual(await claim(b),[])
 assert.deepEqual(await recover(b),lease)
 assert.equal((await recover(a)).status,'queued')
 await assert.rejects(finish(second,'done',a[1]),/invalid draft/)
 await assert.rejects(rows("update bao_jobs.work set sales_archive='[]' where id=$1",[second]),/constraint/)
 const reservation=()=>({state:'reserved',clientId:randomUUID(),contactTag:randomUUID(),charge:{expense:null}})
 const archive={...reservation(),state:'received',charge:{expense:{evidenceId:'synthetic-'+randomUUID()}}}
 await db.transaction(async tx=>{
   await tx.query('update bao_jobs.work set sales_archive=$2::jsonb where id=$1',[second,JSON.stringify(archive)])
   await tx.query("select bao_jobs.finish($1,1,'done',$2)",[second,b[1]])
 })
 // Lost response: a later owner request may only read the committed original.
 await login(other)
 await assert.rejects(recover(b),/draft context/)
 await login(who)
 assert.equal(await add(b),second)
 const saved=await recover(b)
 assert.equal(saved.status,'done')
 assert.equal(saved.result_id,b[1])
 assert.deepEqual(await recover(b),saved)
 assert.deepEqual(await claim(b),[])
 await assert.rejects(finish(second,'done',b[1]),/expired/)
 assert.deepEqual(await rows("select sales_archive from bao_jobs.work where source_id=$1 and revision=1",[b[2]]),
   [{sales_archive:archive}])

 // A different seller may not reserve another first draft for the same
 // company OR contact, even if the first draft has since been withdrawn.
 await rows(`update bao_jobs.work set sales_archive=sales_archive||'{"withdrawn":true}' where id=$1`,[second])
 await login(other)
 const reserve=async()=>{
   const key=[other,...ticket().slice(1)]
   const id=await add(key)
   assert.equal((await claim(key))[0].id,id)
   const write=record=>rows(`update bao_jobs.work set sales_archive=$2::jsonb
     where id=$1 and kind='draft' and owner_id=auth.uid() and status='running' returning id`,[id,JSON.stringify(record)])
   return {id,write}
 }
 const left=await reserve(),right=await reserve()
 const own=reservation()
 await assert.rejects(left.write({...own,clientId:archive.clientId}),/sales_first_client/)
 await assert.rejects(left.write({...own,contactTag:archive.contactTag}),/sales_first_contact/)
 assert.equal((await left.write(own)).length,1)
 assert.equal((await right.write(reservation())).length,1)
 await assert.rejects(left.write({...own,state:'received',charge:archive.charge}),/sales_expense_once/)
 assert.deepEqual(await rows('select sales_archive from bao_jobs.work where id=$1',[left.id]),[{sales_archive:own}])
 await finish(left.id,'review')
 await finish(right.id,'review')
 await login(who)
 assert.deepEqual(await recover(b),saved)
 assert.equal((await claim(a))[0].id,first)
 await expire(first)
 await assert.rejects(finish(first,'done',a[1]),/expired/)
 const paused=await recover(a)
 assert.equal(paused.status,'review')
 assert.equal(paused.result_id,null)
 assert.deepEqual(await recover(a),paused)
 assert.deepEqual(await claim(a),[])
 const expired=ticket(),unknown=ticket()
 const mail=await enqueue('mail')
 assert.deepEqual(await general(),[{kind:'mail'}])
 const x=await add(expired),y=await add(unknown)
 await claim(expired)
 await claim(unknown)
 await expire(x)
 assert.deepEqual(await finish(y,'retry'),[{state:'review'}])
 const reminder=await enqueue('reminder')
 await expire(mail)
 const state=id=>rows('select status,attempts,lease_until::text,updated_at::text from bao_jobs.work where id=$1',[id])
 const frozen=await state(x)
 await assert.rejects(legacyClaim(),/use claim_dispatch/)
 assert.deepEqual(await general(),[{kind:'reminder'}])
 assert.equal((await state(mail))[0].status,'review')
 await expire(reminder)
 assert.deepEqual(await general(),[])
 assert.equal((await state(reminder))[0].status,'review')
 assert.deepEqual(await state(x),frozen)
 assert.deepEqual(await health(),{waiting:0,active:1,expired:1,finite:true})
 for(const key of [expired,unknown]){
   assert.equal((await recover(key)).status,'review')
   assert.deepEqual(await claim(key),[])
 }
 assert.deepEqual(await health(),{waiting:0,active:0,expired:0,finite:true})
 // Shared worker cap and the old non-draft dispatcher still apply.
 const catalog=(await rows("select bao_jobs.enqueue($1,'catalog',$2,$3,$4) as id",ticket()))[0].id
 assert.deepEqual(await general(),[{kind:'catalog'}])
 await assert.rejects(rows("update bao_jobs.work set sales_archive='{}' where id=$1",[catalog]),/constraint/)
 const jobs=Array.from({length:4},ticket)
 for(const key of jobs)await add(key)
 for(const key of jobs.slice(0,3))assert.equal((await claim(key)).length,1)
 assert.deepEqual(await claim(jobs[3]),[])
 await finish(catalog,'done',randomUUID())
 assert.equal((await claim(jobs[3])).length,1)
 for(let n=0;n<16;n++)await add(ticket())
 await assert.rejects(add(ticket()),/queue full/)
 await db.exec('create role outsider;set role outsider')
 await assert.rejects(general(),/permission denied/)
 await assert.rejects(recover(b),/permission denied/)
 await assert.rejects(add(a),/permission denied/)
 await assert.rejects(rows('select * from bao_jobs.work'),/permission denied/)
})
