import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { CrmReadError, readCrmFields } from '../src/lib/growth/crm'
import type { Binding } from '../src/lib/growth/archive'
import { databaseTime, salesClock } from '../src/lib/growth/clock'
import { accepted, account, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { setupArchive, exerciseConnection, type ExerciseDB, isolatedJob, claimDraft, currentEvent, currentRecord } from './fixtures/growth-archive'
import { growthCrmCommands, prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft, sharedRecipient, type CrmCommands } from './fixtures/growth-crm-save'
import { sales } from './fixtures/standard-cup'

const changes=['停止','許諾不明','停止直後に再許諾','許諾版更新','担当移管','相談版更新','別相談の停止','取得不能'] as const

test('営業の保存 | 別接続用のSQLと同じ非CRM営業の原稿・審査・初回利用も #11 の時計を使う',async()=>{
  const db=new PGlite()
  try{
    const pg=exerciseConnection(async sql=>{
      const [result]=await db.exec(sql)
      return (result?.rows[0] as {result?:string})?.result??''
    })
    const started=currentEvent(),policy={...pilot,maxUnits:5}
    await setupArchive(pg,policy)
    await claimDraft(pg,started)
    const {source,flow}=isolatedJob(pg,currentRecord(),mockPlanner,policy,'sales')
    const time=salesClock(pg)
    Object.assign(source,time)
    // The post-commit authorization check takes another sample. Capture
    // the actual clock at each write, never the later acknowledgement.
    const archive=source.archive!
    const {finish,assess}=archive
    archive.finish=(entry,draft,units)=>{
      assert.equal(draft.at,time.now())
      return finish(entry,draft,units)
    }
    archive.assess=(binding,review)=>{
      assert.equal(review.at,time.now())
      return assess(binding,review)
    }
    const draft=await flow.prepare(started,sales)
    const assessment=await flow.review(reviewer,started.eventId,accepted)
    assert.deepEqual(await flow.handoff(sales,started.eventId),started.lead)
    const {rows}=await pg.query(`select
      $1 between floor(extract(epoch from w.started_at)*1000) and floor(extract(epoch from w.updated_at)*1000) as valid,
      $2 between $1 and floor(extract(epoch from v.recorded_at)*1000) as reviewed
      from bao_jobs.work w join test_growth.verdicts v on v.request=w.request_id`,[draft.at,assessment.at])
    assert.deepEqual(rows,[{valid:true,reviewed:true}])
  }finally{await db.close()}
})
type Change=typeof changes[number]

// Inject a change after the last application read and the archive lock,
// immediately before the SQL guard. Separate real backends are tested in
// growth-postgres.integration.mjs. No lock or authorization check is mocked.
function intercept(db:ExerciseDB,run:(crm:CrmCommands)=>Promise<void>,interrupt:()=>boolean):ExerciseDB{
  return {...db,exec:sql=>db.exec(sql),query:(sql,args)=>db.query(sql,args),
    transaction:execute=>db.transaction(tx=>execute({
      async query<T>(sql:string,args?:unknown[]){
        if(sql==='savepoint growth_permission')await run(growthCrmCommands(tx,'test.actor'))
        if(interrupt() && sql.includes('as "intakeOn"'))await tx.query('select 1/0')
        return tx.query<T>(sql,args)
      },
    }))}
}

async function changeAtSave(crm:CrmCommands,sample:Awaited<ReturnType<typeof openCrmDraft>>,change:Change){
  const {target:{lead},evidence}=sample
  if(change==='取得不能')return
  if(change==='担当移管'||change==='相談版更新'){
    const updated=await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,version:String(lead.version),
      owner_id:change==='担当移管'?reviewer.actorId:sales.actorId,note:'合成の更新'})
    assert.equal(updated.version,lead.version+1)
  }else if(change==='別相談の停止'){
    const other=await crm.save({...nextFollow,action:'open',company_name:account.name,client_id:account.clientId,
      source:'web',title:'別の相談から停止'})
    assert.notEqual(other.lead_id,lead.leadId)
    const ref={...lead,leadId:other.lead_id,version:other.version}
    assert.equal(await crm.record(ref,0,{...evidence,stopped:true}),1)
    return ref
  }else{
    assert.equal(await crm.record(lead,1,{...evidence,stopped:change==='停止'||change==='停止直後に再許諾',
      consent:change==='許諾不明'?'unknown':'granted'}),2)
    if(change==='停止直後に再許諾')
      assert.equal(await crm.record(lead,2,{...evidence,resume_reason:'合成の再許諾'}),3)
  }
}

test('営業の保存 | #9 相談・許諾と #11 の完了記録を審査・引渡し時に固定',async t=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const sample=await openCrmDraft(crm)
    const {target,worker,receipt,evidence}=sample
    const {lead}=target
    await db.exec('reset role')
    await setupArchive(db,pilot)
    await sample.claim(db)
    const draft=await worker(db).prepare()
    const before=await receipt(db)
    assert.deepEqual(before,{draft,assessment:null,original:null,held:false,handed:null,
      status:'done',result:sample.event.eventId,attempts:1,units:2})

    // Isolate all variants of the very same draft. Each store call gets a
    // savepoint under the scenario transaction. The control below commits.
    const fixture:ExerciseDB={
      query:(sql,args)=>db.query(sql,args),exec:sql=>db.exec(sql),
      async transaction(run){
        await db.exec('savepoint storage_call')
        try{const result=await run(fixture);await db.exec('release savepoint storage_call');return result}
        catch(error){await db.exec('rollback to savepoint storage_call;release savepoint storage_call');throw error}
      },
    }
    for(const stage of ['審査','引渡し'])await t.test(stage+'の保存中に案件だけが移管されても保留',async()=>{
      await db.exec('begin')
      try{
        let saving=false,changes=0
        const owner=worker(intercept(fixture,async()=>{
          if(!saving)return
          const changed=await db.query('update deals set sales_user_id=$1 where id=$2 and sales_user_id=$3',
            [reviewer.actorId,target.dealId,sales.actorId])
          assert.equal(changed.affectedRows,1)
          changes++
        },()=>false))
        await owner.prepare()
        if(stage==='引渡し')await owner.review()
        const saved=await receipt(db)
        saving=true
        await assert.rejects(stage==='引渡し'?owner.handoff():owner.review(),
          e=>e instanceof CrmReadError && e.reason==='mismatch')
        assert.equal(changes,1)
        assert.deepEqual(await receipt(db),{...saved,held:true})
      }finally{await db.exec('rollback')}
    })
    await t.test('別法人で同じメールの停止が届くと旧審査を再利用できない',async()=>{
      await db.exec('begin')
      try{
        const shared=await sharedRecipient(fixture,crm,sample)
        let saving=false,stops=0
        const owner=worker(intercept(fixture,async writer=>{
          if(!saving)return
          assert.equal(await writer.record(shared.ref,0,{...shared.evidence,stopped:true}),1)
          stops++
        },()=>false))
        await owner.prepare()
        await owner.review()
        const saved=await receipt(db)
        saving=true
        await assert.rejects(owner.handoff(),e=>e instanceof CrmReadError && e.reason==='permission')
        assert.equal(stops,1)
        assert.equal(await crm.growth(sales,lead),'stopped')
        assert.deepEqual(await receipt(db),{...saved,held:true})
        assert.equal(await crm.record(shared.ref,1,{...shared.evidence,resume_reason:'合成の解除'}),2)
        assert.equal(await crm.growth(sales,lead),'unknown')
        assert.deepEqual(await receipt(db),{...saved,held:true})
      }finally{await db.exec('rollback')}
    })
    for(const review of [true,false])await t.test((review?'審査':'引渡し')+'の待機を合算して中断。原判定・受付を再読して同じ案件で再開',async t=>{
      await db.exec('begin')
      try{
        // Advance the monotonic budget in two steps. The DB's own business
        // clock and verdict timestamps are not altered by this test.
        const now=performance.now.bind(performance)
        let elapsed=0,active=false,staged=false
        t.mock.method(performance,'now',()=>now()+elapsed)
        const owner=worker({...fixture,transaction:run=>fixture.transaction(tx=>run({
          async query<T>(sql:string,params?:unknown[]){
            const result=await tx.query<T>(sql,params)
            if(active){
              if(sql.startsWith(review?'insert into test_growth.verdicts':'update test_growth.drafts set handed_at')){
                staged=true
                elapsed+=pilot.timeoutMs*0.6
              }else if(staged && sql==='lock table only bao_evidence.entries in share mode'){
                elapsed+=pilot.timeoutMs*0.6
              }
            }
            return result
          }
        }))})
        await owner.prepare()
        if(!review)await owner.review()
        const saved=await receipt(db)
        active=true
        await assert.rejects(review?owner.review():owner.handoff(),e=>e instanceof CrmReadError&&e.reason==='unavailable')
        assert.equal(elapsed,pilot.timeoutMs*1.2)
        assert.deepEqual(await receipt(db),saved)
        active=false
        if(review)await owner.review()
        await owner.handoff()
        const after=await receipt(db)
        assert.ok(after.handed && after.assessment)
        assert.deepEqual(after,{...saved,original:after.assessment,assessment:after.assessment,handed:after.handed})
      }finally{await db.exec('rollback')}
    })
    await t.test('確定した審査への返信が期限を過ぎても原判定を上書きせずその受付を照会',async t=>{
      await db.exec('begin')
      try{
        let elapsed=0,afterWrite=false
        const now=performance.now.bind(performance)
        t.mock.method(performance,'now',()=>now()+elapsed)
        const owner=worker({...fixture,async transaction(run){
          const value=await fixture.transaction(tx=>run({async query<T>(sql:string,params?:unknown[]){
            const rows=await tx.query<T>(sql,params)
            if(sql.startsWith('insert into test_growth.verdicts'))afterWrite=true
            return rows
          }}))
          if(afterWrite)elapsed+=pilot.timeoutMs
          return value
        }})
        await owner.prepare()
        await assert.rejects(owner.review(),e=>e instanceof CrmReadError&&e.reason==='unavailable')
        const saved=await receipt(db)
        assert.ok(saved.assessment && !saved.held)
        assert.deepEqual(saved,{...before,original:saved.assessment,assessment:saved.assessment})
        const resumed=await worker(fixture).flow.reopen(sample.event,sales)
        assert.equal(resumed.decision,'recommend')
        assert.deepEqual(await receipt(db),saved)
      }finally{await db.exec('rollback')}
    })
    for(const [stage,sqlstate,anchor] of [
      ['審査','55P03','lock table only bao_evidence.entries'],
      ['審査','40001','insert into test_growth.verdicts'],
      ['引渡し','40P01','from bao_jobs.work'],
      ['引渡し','57014','as "intakeOn"'],
    ] as const)await t.test(stage+'の中断 '+sqlstate+' は同じ受付と判断を残して再照合',async()=>{
      await db.exec('begin')
      try{
        // Static SQLSTATEs exercise the driver's error propagation, not a
        // second connection. The PostgreSQL suite tests an actual lock wait.
        if(sqlstate==='57014')await db.exec("set local lock_timeout='37ms'")
        if(sqlstate==='40001')await db.exec("set local statement_timeout='73ms'")
        let saving=false,failures=0,barrier=false,written=false,bound=0
        const owner=worker({...fixture,transaction:run=>fixture.transaction(tx=>run({
          async query<T>(sql:string,params?:unknown[]){
            if(saving){
              if(sql.startsWith('select singleton from test_growth.limits') && !bound){
                const limits=await tx.query<{ms:number}>(`select setting::integer as ms from pg_catalog.pg_settings
                  where name='lock_timeout'`)
                bound=limits.rows[0].ms
              }
              if(sql==='lock table only bao_evidence.entries in share mode')barrier=true
              if((barrier||sqlstate==='40001'||sqlstate==='40P01') && sql.includes(anchor)){
                failures++
                await tx.query(`do $$begin raise exception using errcode='${sqlstate}';end$$`)
              }
            }
            const result=await tx.query<T>(sql,params)
            if(saving && (sql.startsWith('insert into test_growth.verdicts')||sql.startsWith('update test_growth.drafts set handed_at')))written=true
            return result
          }
        }))})
        await owner.prepare()
        const review=stage==='審査'
        if(!review)await owner.review()
        const saved=await receipt(db)
        saving=true
        await assert.rejects(review?owner.review():owner.handoff(),e=>e instanceof CrmReadError && e.reason==='unavailable')
        assert.equal(failures,1)
        assert.ok(bound>0 && bound<=(sqlstate==='57014'?37:sqlstate==='40001'?73:pilot.timeoutMs))
        assert.equal(written,sqlstate==='55P03'||sqlstate==='57014')
        assert.deepEqual(await receipt(db),saved)
        saving=false
        if(review)await owner.review()
        await owner.handoff()
        const after=await receipt(db)
        assert.ok(after.handed && after.assessment)
        assert.deepEqual(after,{...saved,original:after.assessment,assessment:after.assessment,handed:after.handed})
        if(!review)assert.deepEqual(after.assessment,saved.assessment)
      }finally{await db.exec('rollback')}
    })
    for(const stage of ['審査','引渡し'])for(const change of changes)
      await t.test(stage+'の保存直前に'+change+' → 旧稿保留、復帰後の再利用0件',async()=>{
        await db.exec('begin')
        try{
          const fresh=worker(fixture)
          assert.deepEqual(await fresh.prepare(),draft)
          const verdict=stage==='引渡し'?await fresh.review():null
          const saved=await receipt(db)
          assert.deepEqual(saved,{...before,original:verdict,assessment:verdict})
          let entered=0,saving=false
          let other:typeof lead|undefined
          const held=worker(intercept(fixture,async writer=>{
            if(!saving)return
            assert.equal(++entered,1)
            other=await changeAtSave(writer,sample,change)
          },()=>saving&&change==='取得不能'))
          assert.deepEqual(await held.prepare(),draft)
          saving=true
          const expected=change==='取得不能'?'unavailable':change==='別相談の停止'?'permission':'mismatch'
          await assert.rejects(stage==='引渡し'?held.handoff():held.review(),
            err=>err instanceof CrmReadError && err.reason===expected)
          assert.equal(entered,1)
          assert.deepEqual(held.flow.reviews,verdict?[verdict]:[])
          assert.deepEqual(await receipt(db),{...saved,held:true})
          const decision=await crm.growth(sales,lead)
          assert.equal(decision,change==='停止'||other?'stopped':change==='許諾不明'?'unknown':'allowed')

          // Restore valid conditions through #9 only. Existing revision
          // numbers cannot be reused, even after an immediate re-grant.
          let version=lead.version
          if(other){
            await crm.record(other,1,{...evidence,resume_reason:'別窓口の再許諾'})
            assert.equal(await crm.growth(sales,lead),'unknown')
          }
          if(change==='担当移管'||change==='相談版更新'){
            version=lead.version+1
            if(change==='担当移管')version=(await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
              version:String(version),note:'元の担当へ戻す'})).version
          }else if(decision!=='allowed'){
            await crm.record(lead,other?1:2,{...evidence,resume_reason:change==='停止'?'合成の再許諾':null})
          }
          const latest=await crm.evidence(lead.leadId,lead.clientId)
          const valid={...target,lead:{...lead,version},evidenceVersion:latest.revision}
          assert.equal((await readCrmFields(db,sales,valid)).source.permission,'allowed')
          await assert.rejects(worker(fixture).prepare(),/照合|停止|担当/)
          await assert.rejects(held.handoff())
          assert.deepEqual(await receipt(db),{...saved,held:true})
        }finally{await db.exec('rollback')}
      })

    for(const stage of ['審査','引渡し'])await t.test(stage+'の保存契約を直接呼んでも担当・許諾版の差し替えは不可',async()=>{
      await db.exec('begin')
      try{
        const {archive,prepare,review}=worker(fixture)
        assert.ok(archive?.forCrm)
        const read=archive.read
        let binding:Binding|undefined
        archive.read=b=>{binding=structuredClone(b);return read(b)}
        await prepare()
        if(stage==='引渡し')await review()
        assert.ok(binding)
        assert.deepEqual(binding.crmTarget,target)
        const original=await receipt(db)
        const verdict={...accepted,reviewerId:reviewer.actorId,requestId:sample.event.eventId,at:Date.now()}
        let deliveries=0
        const release=()=>++deliveries
        await assert.rejects(archive.forCrm(target,{...sales,actorId:reviewer.actorId}).read(binding),/閲覧担当/)
        await assert.rejects(archive.forCrm(target,{...reviewer,actorId:sales.actorId}).read(binding),/閲覧担当/)
        await assert.rejects(archive.forCrm(target,sales).assess(binding,verdict),/審査担当/)
        await assert.rejects(archive.forCrm(target,reviewer).decide(binding,release),/営業担当/)
        await assert.rejects(archive.assess(binding,verdict),/許諾照合/)
        await assert.rejects(archive.decide(binding,release),/許諾照合/)
        const updated={...target,evidenceVersion:await crm.record(lead,1,evidence)}
        assert.equal((await readCrmFields(db,sales,updated)).source.permission,'allowed')
        const attempt=(b:Binding)=>stage==='審査'?archive.forCrm!(updated,reviewer).assess(b,verdict):
          archive.forCrm!(updated,sales).decide(b,release)
        await assert.rejects(attempt({...binding,crmTarget:updated}),/異なる受付/)
        await assert.rejects(archive.decide({...binding,crmTarget:undefined},release),/異なる受付/)
        assert.deepEqual(await receipt(db),original)
        await assert.rejects(attempt(binding),err=>err instanceof CrmReadError && err.reason==='mismatch')
        assert.deepEqual(await receipt(db),{...original,held:true})
        assert.equal(deliveries,0)
      }finally{await db.exec('rollback')}
    })

    for(const offset of [-1,60_000,0])await t.test('原稿時刻から'+offset+'msの独立審査を記録時刻と照合',async()=>{
      await db.exec('begin')
      try{
        let now=Date.now()
        const session=worker(fixture,()=>now)
        await session.prepare()
        now=draft.at+offset
        if(offset===0){
          const result=await session.review()
          assert.equal(result.at,draft.at)
          now=Date.now()
          assert.deepEqual(await session.handoff(),lead)
          assert.ok((await receipt(db)).handed)
        }else{
          await assert.rejects(session.review(),/時刻/)
          now=Date.now()
          await assert.rejects(session.handoff())
          await assert.rejects(worker(fixture).prepare(),/停止/)
          assert.deepEqual(await receipt(db),{...before,held:true})
        }
      }finally{await db.exec('rollback')}
    })
    for(const stage of ['再開','引渡し'])await t.test(stage+'時の時計が審査前に戻ると原判定を残して保留',async()=>{
      await db.exec('begin')
      try{
        let now=Date.now()
        const session=worker(fixture,()=>now)
        await session.prepare()
        const original=await session.review()
        now=original.at-1
        const attempt=stage==='再開'?worker(fixture,()=>now).prepare():session.handoff()
        await assert.rejects(attempt,/時刻/)
        now=Date.now()
        await assert.rejects(worker(fixture).prepare(),/停止/)
        assert.deepEqual(await receipt(db),{...before,assessment:original,original,held:true})
      }finally{await db.exec('rollback')}
    })

    await t.test('変更なし → 審査と初回の引渡しを確定し、処理を作り直しても同じ原稿・原判定・日時',async()=>{
      const original=await readCrmFields(db,sales,target)
      const pg=exerciseConnection(async sql=>{
        const [result]=await db.exec(sql)
        return (result?.rows[0] as {result?:string})?.result??''
      })
      const online=worker(pg)
      assert.deepEqual(await online.prepare(),draft)
      const verdict=await online.review()
      assert.deepEqual(await receipt(db),{...before,assessment:verdict,original:verdict})
      assert.deepEqual(await online.handoff(),lead)
      const saved=await receipt(db)
      assert.ok(saved.handed)
      assert.deepEqual(saved,{...before,assessment:verdict,original:verdict,handed:saved.handed})
      const restart=worker(db)
      assert.deepEqual(await restart.prepare(),draft)
      assert.deepEqual(await restart.handoff(),lead)
      assert.deepEqual(await receipt(db),saved)
      assert.deepEqual(await readCrmFields(db,sales,target),original)
    })
  }finally{await db.close()}
})

// Use a second #9 writer with its own observation counter on the same
// disposable database. The real connection and lock wait are exercised in PG.
test('営業の最終照合 | 最後の再読直前に別の営業窓口で停止したら旧稿を表示しない',async()=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const sample=await openCrmDraft(crm)
    await db.exec('reset role')
    await setupArchive(db,pilot)
    await sample.claim(db)
    const owner=sample.worker(db)
    await owner.prepare()
    await owner.review()
    const original=await sample.receipt(db)
    const unchanged=crm.authorizationStamp()
    let reads=0
    const worker=sample.worker({
      query:(sql,args)=>db.query(sql,args),exec:sql=>db.exec(sql),
      transaction:run=>db.transaction(tx=>run({
        async query<T>(sql:string,args?:unknown[]){
          if(sql.includes('select d.binding,d.state')&&++reads===2){
            const writer=growthCrmCommands(tx,'test.actor')
            assert.equal(await writer.record(sample.target.lead,1,{...sample.evidence,stopped:true}),2)
          }
          return tx.query<T>(sql,args)
        },
      })),
    })
    await assert.rejects(worker.flow.reopen(sample.event,sales),CrmReadError)
    assert.equal(reads,2)
    assert.equal(crm.authorizationStamp(),unchanged)
    assert.equal(await crm.growth(sales,sample.target.lead),'stopped')
    assert.deepEqual(await sample.receipt(db),{...original,held:true})
  }finally{await db.close()}
})

for(const review of [true,false])test('営業の最終照合 | '+(review?'審査':'引渡し')+'の記録中に素材期限に達したら今回の記録だけを戻す',async()=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const expires=await databaseTime(db)+1000
    const sample=await openCrmDraft(crm,new Date(expires).toISOString())
    await db.exec('reset role')
    await setupArchive(db,pilot)
    await sample.claim(db)
    const mark=review?'insert into test_growth.verdicts':'update test_growth.drafts set handed_at'
    let recorded:number|undefined
    const worker=sample.worker({
      query:(sql,args)=>db.query(sql,args),exec:sql=>db.exec(sql),
      transaction:run=>db.transaction(tx=>run({
        async query<T>(sql:string,args?:unknown[]){
          if(!sql.startsWith(mark))return tx.query<T>(sql,args)
          const remaining=expires-await databaseTime(tx)
          assert.ok(remaining>0)
          await new Promise(resolve=>setTimeout(resolve,remaining+1))
          const result=await tx.query<T>(sql,args)
          const column=review?'recorded_at':'handed_at'
          const table=review?'test_growth.verdicts':'test_growth.drafts'
          const {rows}=await tx.query<{at:number}>(`select floor(extract(epoch from ${column})*1000)::double precision as at
            from ${table} where request=$1`,[sample.event.eventId])
          recorded=rows[0].at
          return result
        },
      })),
    })
    await worker.prepare()
    if(!review)await worker.review()
    const original=await sample.receipt(db)
    await assert.rejects(review?worker.review():worker.handoff())
    assert.ok(recorded!==undefined&&recorded>=expires)
    assert.deepEqual(await sample.receipt(db),{...original,held:true})
    await assert.rejects(sample.worker(db).prepare())
  }finally{await db.close()}
})
