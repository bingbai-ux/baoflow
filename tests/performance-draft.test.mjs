import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { claimAssignedDraft, dispatchNext, isolatedSupervisor } from '../scripts/perf/jobs/dispatch.mjs'

/** @typedef {(tx:{query:(sql:string)=>Promise<unknown>})=>Promise<unknown>} DispatchStep */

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

test('集客は新しい本人受付に限定。旧取得停止の確認、専用取得と期限後の照会を分離',async t=>{
 const db=new PGlite()
 t.after(()=>db.close())
 for(const name of ['candidate','draft'])
  await db.exec(readFileSync(new URL('../scripts/perf/jobs/'+name+'.sql',import.meta.url),'utf8'))
 await db.exec(`create schema auth;create function auth.uid() returns uuid language sql as
   $$select current_setting('test.owner',true)::uuid$$`)
 const writer=randomUUID()
 const login=actor=>db.query("select set_config('test.owner',$1,false)",[actor])
 await login(writer)
 /** @returns {[string,string,string,number]} */
 const ticket=()=>[writer,randomUUID(),randomUUID(),2]
 const base={directorId:randomUUID(),reviewerId:randomUUID(),dealId:randomUUID(),clientId:randomUUID(),
   leadId:randomUUID(),intakeId:randomUUID(),contactId:randomUUID(),authority:'sample',binding:'pin',campaignRevision:1}
 const envelope=([writerId,requestId,campaignId,revision])=>({...base,writerId,requestId,campaignId,revision,
   attempt:0,rootId:requestId})
 const initial=key=>({...envelope(key),copy:null,units:null,link:null,version:1})
 const command=(tx,id,status,attempt,previous,actor,action,payload)=>tx.query(
   'select id::text,data from bao_jobs.write_creative($1,$2,$3,$4,$5,$6,$7)',
   [id,status,attempt,previous===null?null:JSON.stringify(previous),actor,action,JSON.stringify(payload)])
 const add=async(tx,key)=>(await tx.query('select bao_jobs.enqueue_draft($1,$2,$3,$4)::text id',key)).rows[0].id
 const write=(tx,id,doc)=>tx.query('update bao_jobs.work set creative_archive=$2::jsonb where id=$1',[id,JSON.stringify(doc)])
 const open=(key,doc=envelope(key))=>db.transaction(async tx=>{
  const id=await add(tx,key)
  const {rows}=await command(tx,id,'queued',0,null,writer,'register',doc)
  return {id,created:rows.length}
 })
 const claim=async key=>(await db.query('select id::text from bao_jobs.claim_draft($1,$2,$3,$4)',key)).rows
 const read=async id=>(await db.query(`select status,attempts,creative_archive as doc,sales_archive as sales,
   result_id from bao_jobs.work where id=$1`,[id])).rows[0]
 const recover=async key=>(await db.query('select id::text,status from bao_jobs.recover_draft($1,$2,$3,$4)',key)).rows
 const finish=(id,key)=>db.query("select bao_jobs.finish($1,1,'done',$2)",[id,key[1]])
 const first=ticket(),sales=ticket(),old=ticket(),held=ticket(),expired=ticket()
 const previous=await add(db,old)
 await assert.rejects(open(old),/fresh draft/)
 assert.equal((await read(previous)).doc,null)
 const seller=await add(db,sales)
 await claim(sales)
 await db.query("update bao_jobs.work set sales_archive='{}' where id=$1",[seller])
 await assert.rejects(write(db,seller,envelope(sales)),/fresh draft/)
 const {id,created}=await open(first)
 assert.equal(created,1)
 assert.deepEqual(await open(first),{id,created:0})
 await assert.rejects(open([writer,randomUUID(),first[2],2]),/registration conflict/)
 for(const bad of [{writerId:randomUUID()},{campaignId:randomUUID()},{requestId:randomUUID()},
   {revision:'2'},{attempt:1},{attempt:null}]){
  const key=ticket()
  await assert.rejects(open(key,{...envelope(key),...bad}),/creative_identity/)
 }
 await assert.rejects(db.query("update bao_jobs.work set sales_archive='{}' where id=$1",[id]),/creative_identity/)
 await assert.rejects(db.query('update bao_jobs.work set creative_archive=null where id=$1',[id]),/cannot be cleared/)
 assert.deepEqual((await read(seller)).sales,{})
 const waiting=(await open(held)).id
 await db.query("update bao_jobs.work set status='review' where id=$1",[waiting])
 assert.deepEqual((await read(waiting)).doc,initial(held))
 assert.deepEqual(await claim(held),[])
 await assert.rejects(write(db,waiting,{...envelope(held),changed:true}),/unavailable/)

 const general=(await db.query("select bao_jobs.enqueue($1,'catalog',$2,$3,$4)::text id",ticket())).rows[0].id
 const grant={legacyStopped:true,legacyInUse:0,revision:1,invalidated:new AbortController().signal}
 const owner=isolatedSupervisor(db)
 t.after(()=>owner.stop())
 const take=()=>dispatchNext(db,owner.readCutover)
 for(const state of [null,grant,{...grant,legacyInUse:null},{...grant,legacyStopped:false},{...grant,legacyInUse:1}]){
  assert.equal((await dispatchNext(db,async()=>state)).state,'hold')
 }
 assert.equal((await take()).state,'hold') // No observed stop yet.
 assert.equal(await owner.start(),true)
 assert.equal((await take()).state,'hold')
 const started=Promise.withResolvers(),drained=Promise.withResolvers()
 const active=owner.use(async()=>{started.resolve(undefined);await drained.promise})
 await Promise.race([started.promise,active])
 try{
  assert.equal(await owner.stop(),true)
  const snapshot=owner.readCutover()
  assert.deepEqual([snapshot.legacyStopped,snapshot.legacyInUse],[true,1])
  assert.equal((await take()).state,'hold')
 }finally{drained.resolve(undefined);await active}
 const former=owner.readCutover,prior=former()
 assert.deepEqual([prior.legacyStopped,prior.legacyInUse,prior.invalidated.aborted],[true,0,false])
 assert.equal((await dispatchNext(db,()=>prior)).state,'hold')
 assert.equal(await owner.start(),true)
 assert.equal(prior.invalidated.aborted,true)
 assert.equal(owner.readCutover().revision,prior.revision+1)
 assert.equal((await take()).state,'hold')
 assert.equal(await owner.stop(),true)
 assert.equal((await dispatchNext(db,former)).state,'hold')
 // Request a restart after the actual UPDATE but before the second check.
 // Record outcomes outside dispatchNext, which intentionally catches failures.
 let launched=null
 const run=db.transaction.bind(db),current=owner.readCutover()
 const interrupt=t.mock.method(db,'transaction',/** @param {DispatchStep} fn */ fn=>run(tx=>fn({
  query:async sql=>{
   const result=await tx.query(sql)
   launched=await owner.start()
   return result
  },
 })))
 assert.deepEqual(await take(),{state:'hold',reason:'cutover-changed'})
 interrupt.mock.restore()
 assert.equal(launched,false)
 assert.equal(current.invalidated.aborted,true)
 assert.equal((await take()).state,'hold')
 assert.equal((await read(general)).attempts,0)
 assert.equal(await owner.start(),true)
 assert.equal(await owner.stop(),true)
 const running=await take()
 assert.equal(running.state,'running')
 assert.ok('job' in running&&running.job)
 assert.equal(running.job.id,general)
 assert.equal((await read(id)).attempts,0)
 await login(randomUUID())
 await assert.rejects(claim(first),/draft context/)
 await login(writer)
 assert.deepEqual(await claim(first),[{id}])
 assert.deepEqual(await claim(first),[])
 const stamp={...initial(first),attempt:1}
 assert.deepEqual((await read(id)).doc,stamp)
 await assert.rejects(write(db,id,envelope(first)),/creative_identity/)
 const production={units:1,copy:{draft:{writerId:writer,assignment:'marketing',requestId:first[1],revision:2},
   attempt:1,assessment:null,times:{recorded:null,read:1}}}
 // The generic finisher cannot close an empty creative ticket. Nor may
 // production survive a missing finish and leave a partial receipt.
 await assert.rejects(finish(id,first),/creative_identity/)
 await assert.rejects(command(db,id,'running',1,stamp,writer,'produce',production),/creative finish required/)
 assert.deepEqual((await read(id)).doc,stamp)
 // Even a shape-compatible full document from the old private owner
 // cannot bypass the operator, action and original-state comparison.
 await assert.rejects(write(db,id,{...stamp,...production}),/creative_identity requires current command/)
 await assert.rejects(command(db,id,'running',1,stamp,base.reviewerId,'produce',production),/command rejected/)
 await db.transaction(async tx=>{
  const ack=await command(tx,id,'running',1,stamp,writer,'produce',production)
  assert.deepEqual(ack.rows,[{id,data:{...stamp,...production}}])
  assert.deepEqual((await command(tx,id,'running',1,stamp,writer,'produce',production)).rows,[])
  await tx.query("select bao_jobs.finish($1,1,'done',$2)",[id,first[1]])
 })
 assert.deepEqual(await recover(first),[{id,status:'done'}])
 assert.deepEqual(await open(first),{id,created:0})
 assert.deepEqual((await read(id)).doc,{...stamp,...production})
 assert.equal((await read(id)).result_id,first[1])

 const late=(await open(expired)).id
 await claim(expired)
 await db.query("update bao_jobs.work set lease_until=clock_timestamp()-interval '1 second' where id=$1",[late])
 const frozen=await read(late)
 await assert.rejects(write(db,late,{...frozen.doc,changed:true}),/unavailable/)
 await assert.rejects(finish(late,expired),/expired/)
 assert.deepEqual(await take(),{state:'empty'})
 assert.deepEqual(await read(late),frozen)
 await login(randomUUID())
 await assert.rejects(recover(expired),/draft context/)
 await login(writer)
 assert.deepEqual(await recover(expired),[{id:late,status:'review'}])
 assert.deepEqual(await read(late),{...frozen,status:'review'})
 assert.deepEqual(await claim(expired),[])
})

for(const edge of ['commit','response','no-receipt']){
 test('旧処理の切替 | '+edge+' 境界の結果不明は同一受付の照会だけ、別の取得なし',async t=>{
  const db=new PGlite()
  const owner=isolatedSupervisor(db)
  t.after(async()=>{await owner.stop();await db.close()})
  for(const name of ['candidate','draft'])
   await db.exec(readFileSync(new URL('../scripts/perf/jobs/'+name+'.sql',import.meta.url),'utf8'))
  const keys=Array.from({length:2},()=>[randomUUID(),randomUUID(),randomUUID()])
  const ids=[]
  for(const key of keys){
   const {rows}=await db.query("select bao_jobs.enqueue($1,'catalog',$2,$3,1)::text id",key)
   ids.push(rows[0].id)
  }
  assert.equal(await owner.start(),true)
  assert.equal(await owner.stop(),true)
  const take=()=>dispatchNext(db,isolatedSupervisor(db).readCutover)
  const run=db.transaction.bind(db),signal=owner.readCutover().invalidated
  let launched=null,busy=null,calls=0
  const gate=t.mock.method(db,'transaction',/** @param {DispatchStep} fn */ async fn=>{
   calls++
   const result=await run(async tx=>{
    const outcome=await fn({query:async sql=>{
     const reply=await tx.query(sql)
     if(edge==='no-receipt')throw Error('claim reply lost')
     return reply
    }})
    // The final guard has returned, but COMMIT has not yet begun.
    if(edge==='commit'){
     busy=await take()
     launched=await owner.start()
    }
    return outcome
   })
   if(edge==='response')throw Error('committed reply lost')
   return result
  })
  const held={state:'hold',reason:'dispatch-unknown'}
  assert.deepEqual(await take(),held)
  if(edge==='commit'){
   assert.equal(launched,false)
   assert.deepEqual(busy,{state:'hold',reason:'dispatch-busy'})
   assert.equal(signal.aborted,true)
  }
  assert.equal(await owner.start(),false)
  assert.deepEqual(await take(),held)
  assert.equal(calls,1)
  gate.mock.restore()
  const retained=isolatedSupervisor(db)
  const expected=edge==='no-receipt'?{state:'hold',reason:'receipt-unverified'}:
   {state:'observed',receipt:{id:ids[0],request_id:keys[0][1],status:'running',attempts:1}}
  assert.deepEqual(await retained.lookup(ids[1]),{state:'hold',reason:'receipt-unverified'})
  assert.deepEqual(await retained.lookup(),expected)
  assert.deepEqual(await retained.lookup(),expected)
  assert.deepEqual(await take(),held)
  const {rows}=await db.query('select id::text as ticket,status,attempts from bao_jobs.work order by id')
  assert.deepEqual(rows,[edge==='no-receipt'?{ticket:ids[0],status:'queued',attempts:0}:
   {ticket:ids[0],status:'running',attempts:1},{ticket:ids[1],status:'queued',attempts:0}])
 })
}

// Exercise a real private parent channel. No PID, service database or
// simulated stop flag is provided to the supervisor. The grandchild has
// no queue credentials. Closing the channel must not verify a clean cutover.
for(const phase of ['before-claim','in-use']){
 test('旧取得の監督 | 親接続喪失後の開始・再取得を停止 '+phase,async()=>{
  const entry=new URL('../scripts/perf/jobs/dispatch.mjs',import.meta.url).href
  const source=`
   import assert from 'node:assert/strict'
   import { once } from 'node:events'
   import { PGlite } from '@electric-sql/pglite'
   import { dispatchNext,isolatedSupervisor } from ${JSON.stringify(entry)}
   const db=new PGlite()
   await db.waitReady
   const owner=isolatedSupervisor(db)
   const lost=once(process,'disconnect')
   try{
    assert.equal(await owner.start(),true)
    const handle=owner.readCutover
    if(${JSON.stringify(phase)}==='in-use'){
     let cancelled=false
     const running=owner.use(async signal=>{
      process.send('ready')
      await lost
      cancelled=signal.aborted
     })
     await assert.rejects(running,/worker unavailable/)
     assert.equal(cancelled,true)
    }else{
     assert.equal(await owner.stop(),true)
     assert.equal(handle().legacyStopped,true)
     process.send('ready')
     await lost
    }
    assert.equal(handle().invalidated.aborted,true)
    assert.equal(handle().legacyStopped,false)
    assert.equal(await owner.stop(),false)
    assert.equal(await isolatedSupervisor(db).start(),false)
    await assert.rejects(owner.use(async()=>assert.fail('late work')),/worker unavailable/)
    assert.deepEqual(await dispatchNext(db,handle),{state:'hold',reason:'cutover-unverified'})
   }finally{await db.close()}
  `
  const parent=spawn(process.execPath,['--input-type=module','--eval',source],{
   env:{},stdio:['ignore','ignore','inherit','ipc'],timeout:15000,cwd:new URL('../',import.meta.url),
  })
  const exited=once(parent,'exit')
  const message=await Promise.race([once(parent,'message'),exited.then(()=>null)])
  if(parent.connected)parent.disconnect()
  assert.equal(message?.[0],'ready')
  assert.deepEqual(await exited,[0,null])
 })
}

test('旧取得の停止 | 再接続・再起動後は独立した現任だけが元受付を一度取得する',async t=>{
 let db=new PGlite()
 t.after(async()=>{await isolatedSupervisor(db).stop();await db.close()})
 for(const name of ['candidate','draft'])
  await db.exec(readFileSync(new URL('../scripts/perf/jobs/'+name+'.sql',import.meta.url),'utf8'))
 await db.exec(`create schema auth;create function auth.uid() returns uuid language sql as
   $$select current_setting('test.owner',true)::uuid$$`)
 const ownerId=randomUUID(),requestId=randomUUID(),sourceId=randomUUID(),revision=1
 const login=id=>db.query("select set_config('test.owner',$1,false)",[id])
 await login(ownerId)
 const {rows:[{id:jobId}]}=await db.query('select bao_jobs.enqueue_draft($1,$2,$3,$4)::text id',
  [ownerId,requestId,sourceId,revision])
 const original={jobId,ownerId,requestId,sourceId,revision,attempt:/** @type {const} */(0),
  appointmentId:randomUUID(),appointmentRevision:1}
 const local=isolatedSupervisor(db)
 assert.equal(await local.start(),true)
 assert.equal(await local.stop(),true)
 assert.equal(local.readCutover().legacyStopped,true)
 // No durable appointment is implied by an idle child or a local stop.
 await assert.rejects(db.transaction(tx=>claimAssignedDraft(tx,original)),/cutover unverified/)
 // Separate in-memory connections, sequentially restored from the same
 // queue. Neither the WeakMap nor the old auth setting is used as evidence.
 const reopen=async()=>{
  const loadDataDir=await db.dumpDataDir('none')
  await db.close()
  db=new PGlite({loadDataDir})
  await login(ownerId)
 }
 await reopen()
 const restarted=await import(new URL('../scripts/perf/jobs/dispatch.mjs?restart',import.meta.url).href)
 const worker=restarted.isolatedSupervisor(db)
 assert.equal(await worker.start(),true)
 assert.equal(await worker.stop(),true)
 assert.equal(worker.readCutover().revision,local.readCutover().revision)
 assert.deepEqual(await restarted.dispatchNext(db,worker.readCutover),{state:'empty'})
 // The independent owner is synthetic. Its assignment survives connection
 // changes and addresses exactly one ticket, not the local worker revision.
 const assigned={...original,appointmentRevision:2}
 const read=async()=>(await db.query(`select status,attempts from bao_jobs.work
  where owner_id=auth.uid() and id=$1 and request_id=$2`,[jobId,requestId])).rows
 const run=async(ticket,mode='normal')=>{
  const stop=new AbortController()
  const checks=[]
  const result=await db.transaction(async tx=>{
   const job=await restarted.claimAssignedDraft(tx,ticket,{
    pin:async connection=>mode==='absent'?null:{...assigned,transaction:connection,
     action:mode==='legacy'?'legacy':'claim-draft',legacyStopped:mode!=='active',legacyInUse:0,
     invalidated:stop.signal,confirmed:()=>mode==='unknown'?null:true},
    retain:(connection,guard)=>{
     assert.equal(connection,tx)
     checks.push(guard)
     return true
    },
   })
   assert.equal(checks.length,1)
   assert.equal(job.id,jobId)
   if(mode==='withdraw')stop.abort()
   checks[0].beforeCommit()
   return job
  })
  return checks[0].confirmed()?result:{next:'lookup'}
 }
 await assert.rejects(run(original),/cutover unverified/)
 for(const mode of ['absent','legacy','active','withdraw'])
  await assert.rejects(run(assigned,mode),/cutover unverified/)
 await login(randomUUID())
 await assert.rejects(run(assigned),/cutover unverified/)
 await login(ownerId)
 assert.deepEqual(await read(),[{status:'queued',attempts:0}])
 assert.deepEqual(await run(assigned,'unknown'),{next:'lookup'})
 await reopen()
 assert.deepEqual(await read(),[{status:'running',attempts:1}])
 // Even a stale owner repeating an old grant cannot reacquire the row.
 await assert.rejects(run(assigned),/cutover unverified/)
 assert.deepEqual(await read(),[{status:'running',attempts:1}])
})
