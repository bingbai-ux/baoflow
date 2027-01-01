import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import { createCaseInbox, type CaseDrafts, type CaseVersion } from '../src/lib/growth/case-inbox'
import { createSalesDesk, type DeskServices } from '../src/lib/growth/desk'
import type { DraftLease } from '../src/lib/growth/engine'
import { accepted, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { archiveFor, currentRecord, setupArchive, type ExerciseDB } from './fixtures/growth-archive'
import { prepareGrowthCrm, growthCrmCommands } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { paperCup, sales } from './fixtures/standard-cup'

const restricted={canContact:false,canOrder:false}
const unresolved={...restricted,state:'hold',reason:'result-unknown',next:'sales',action:'draftTask'}
const saved={...restricted,state:'saved',next:null}
const blocked=(reason:string)=>({...restricted,state:'hold',reason,next:null})
const pending={...restricted,state:'review',next:'reviewer'}
const ready={...restricted,state:'ready',next:'sales'}
const handed={...restricted,state:'handed',next:null}
const noHistory={...restricted,state:'hold',canReuse:false}
const history=(decision:string)=>({...restricted,state:'recorded',decision,canReuse:false})
type Inbox=ReturnType<typeof createCaseInbox>
type Fields<T>=T extends unknown?keyof T:never
type ReceiptFields=Fields<Awaited<ReturnType<Inbox['review'|'handoff'|'status']|
  ReturnType<typeof createSalesDesk>['prepareAssigned']>>>

test('営業案件 | 公開する保存結果と状態の型に本文・識別子・版・診断を含めない',()=>{
  const onlyStatus:Exclude<ReceiptFields,'state'|'next'|'reason'|'canContact'|'canOrder'> extends never?true:never=true
  assert.equal(onlyStatus,true)
  type Step=Fields<Awaited<ReturnType<Inbox['draftTask']>>>
  const onlyStep:Exclude<Step,ReceiptFields|'action'> extends never?true:never=true
  assert.equal(onlyStep,true)
  type History=Fields<Awaited<ReturnType<Inbox['brandReview']>>>
  const onlyFact:Exclude<History,'state'|'decision'|'canReuse'|'canContact'|'canOrder'> extends never?true:never=true
  assert.equal(onlyFact,true)
})

function shown(result:Awaited<ReturnType<Inbox['open']>>,state:typeof pending,text:string,revision:number):CaseVersion{
  assert.ok('draftVersion' in result)
  const {draftVersion}=result
  assert.match(draftVersion,/^[a-f0-9]{64}$/)
  assert.deepEqual(result,{...state,text,revision,draftVersion})
  return {draftVersion,revision}
}

test('営業案件 | 画面から受付番号を渡さず同じ原稿だけを独立審査し、営業へ戻す',async t=>{
  const pg=new PGlite()
  try{
    const crm=await prepareGrowthCrm(pg),base=currentRecord()
    let sibling=''
    const sample=await openCrmDraft({...crm,async save(command,request){
      if(command.action!=='project')return crm.save(command,request)
      const other=await crm.save({...command,deal_name:'同じ相談の別の案件'})
      assert.ok(other.deal_id)
      sibling=other.deal_id
      return crm.save({...command,version:String(other.version)},request)
    }},base.guide.validUntil)
    const {target,evidence}=sample
    const {lead,dealId}=target
    const record={...base,ref:lead,evidenceVersion:target.evidenceVersion,evidence}
    await pg.exec('reset role')
    await setupArchive(pg,pilot)

    // Each principal uses the actual #9 growth decision under its own identity.
    // The separate private SQL connection belongs to the assigned salesperson.
    const readers:string[]=[]
    const identify=(actor:typeof sales|typeof reviewer)=>{
      const db=createClient('https://inbox.invalid','local-only',{accessToken:async()=>null,global:{async fetch(input,init){
        assert.equal(new URL(String(input)).pathname,'/rest/v1/rpc/phase1_lead_growth')
        assert.deepEqual(JSON.parse(String(init?.body)),{
          p_lead_id:lead.leadId,p_client_id:lead.clientId,p_contact_id:lead.contactId,
        })
        readers.push(actor.actorId)
        return Response.json(await crm.growth(actor,lead))
      }}})
      return async()=>({actor:actor.actorId,db})
    }
    const seller=identify(sales),admin=identify(reviewer)
    const receipt=()=>sample.receipt(pg)
    let generations=0
    async function assignment(db:ExerciseDB,request:string){
      // Only the isolated worker acquires a lease, before the desk is called.
      const event={...sample.event,eventId:request}
      await db.query("select bao_jobs.enqueue($1,'draft',$2,$3,$4)",[sales.actorId,request,event.sourceId,event.revision])
      const [lease]=(await db.query<DraftLease>(`select owner_id,request_id,source_id,revision,kind,
        status,attempts,lease_until::text,result_id from bao_jobs.claim()`)).rows
      assert.equal(lease.request_id,request)
      const task={event,target,ownerDb:db,archive:archiveFor(db),authorizationStamp:crm.authorizationStamp,
        current:async()=>({record,product:paperCup})}
      const source:CaseDrafts={
        policy:pilot,planner:{...mockPlanner,async generate(){generations++;throw Error('閲覧から新規発行は不可')}},
        ownerDb:async actor=>actor===sales.actorId?db:null,
        reviewRequest:async(actor,_deal,tx)=>actor!==reviewer.actorId?null:
          tx?{requestId:request,revoked:new AbortController().signal}:request,
        resolve:async key=>key===request?task:null,
      }
      let calls=0
      const claimed={lease,target,reviewerId:reviewer.actorId}
      const services:DeskServices={...source,claimed,
        reviewRequest:async(actor,deal,tx)=>deal===dealId?source.reviewRequest!(actor,deal,tx):null,
        planner:{...mockPlanner,async generate(input,signal){
          calls++
          return mockPlanner.generate(input,signal)
        }},
      }
      return {source,services,claimed,task,calls:()=>calls}
    }
    async function seed(db:ExerciseDB,request:string){
      const {source,services,calls}=await assignment(db,request)
      const worker=createSalesDesk(services,seller)
      assert.deepEqual(await worker.prepareAssigned(request),saved)
      assert.deepEqual(await worker.prepareAssigned(request),blocked('existing'))
      assert.equal(calls(),1)
      const inbox=createCaseInbox(source,seller)
      const review=createCaseInbox(source,admin)
      const text=(await pg.query<{text:string}>("select draft->>'text' as text from test_growth.drafts")).rows[0].text
      return {inbox,review,source,text}
    }

    // Keep the same CRM case and body. Only the #11 job ID changes after
    // rollback, so a case ID or a revision number alone cannot pass this test.
    const trial:ExerciseDB={
      exec:sql=>pg.exec(sql),query:(sql,args)=>pg.query(sql,args),
      async transaction(run){
        await pg.exec('savepoint inbox_store')
        try{const value=await run(trial);await pg.exec('release savepoint inbox_store');return value}
        catch(error){await pg.exec('rollback to savepoint inbox_store;release savepoint inbox_store');throw error}
      },
    }
    async function variant<T>(run:()=>Promise<T>){
      await pg.exec('begin')
      try{return await run()}finally{await pg.exec('rollback')}
    }
    const request=sample.event.eventId
    const noReservation=async()=>{
      assert.deepEqual((await pg.query('select state from test_growth.drafts')).rows,[])
    }
    await t.test('初回原稿 | 同じ案件で未登録・取得だけ・予約済み・保存後の応答喪失を区別する',()=>variant(async()=>{
      const empty=createCaseInbox({ownerDb:async()=>trial,policy:pilot,planner:mockPlanner,
        resolve:async()=>null},seller)
      assert.deepEqual(await empty.draftTask(dealId),{...blocked('verification'),action:null})
      let delayed=false
      const owner:ExerciseDB={...trial,async transaction(run){
        const result=await trial.transaction(run)
        if(!delayed&&(await trial.query("select 1 from test_growth.drafts where state='received'")).rows.length){
          delayed=true
          throw Error('合成の初回応答喪失')
        }
        return result
      }}
      const {services,source,task,calls}=await assignment(owner,request)
      const inbox=createCaseInbox(source,seller)
      assert.equal((await inbox.draftTask(dealId)).state,'hold')
      await noReservation()
      const observations:Awaited<ReturnType<Inbox['draftTask']>>[]=[]
      const reserve=task.archive.reserve
      task.archive.reserve=async entry=>{
        await reserve(entry)
        const before=await receipt()
        observations.push(await inbox.draftTask(dealId))
        assert.deepEqual(await inbox.brandReview(dealId),noHistory)
        observations.push(await inbox.draftTask(sibling))
        observations.push(await createCaseInbox(source,admin).draftTask(dealId))
        observations.push(await createCaseInbox({...source,reviewRequest:async()=>null},seller).draftTask(dealId))
        observations.push(await createCaseInbox({...source,resolve:async()=>({...task,archive:{...task.archive,reserved:undefined}})},
          seller).draftTask(dealId))
        observations.push(await createCaseInbox({...source,policy:{...pilot,version:'different'}},seller).draftTask(dealId))
        let sessions=0
        observations.push(await createCaseInbox(source,()=>++sessions===1?seller():admin()).draftTask(dealId))
        assert.deepEqual(await receipt(),before)
      }
      assert.deepEqual(await createSalesDesk(services,seller).prepareAssigned(request),blocked('unavailable'))
      assert.equal(delayed,true)
      assert.equal(observations.length,7)
      assert.deepEqual(observations[0],{...restricted,state:'reserved',next:'sales',action:'draftTask'})
      for(const held of observations.slice(1))assert.equal(held.state,'hold')
      assert.deepEqual(observations[3],{...blocked('verification'),action:null})
      assert.deepEqual(observations[4],{...blocked('unavailable'),action:null})
      const after=await receipt()
      assert.ok(after.draft)
      assert.equal(after.result,request)
      assert.equal(after.attempts,1)
      assert.equal(after.units,2)
      assert.deepEqual(await inbox.draftTask(dealId),{...pending,action:'openReview'})
      assert.deepEqual(await receipt(),after)
      assert.equal(calls(),1)
      assert.equal(generations,0)
    }))
    for(const change of ['停止','移管','期限切れ','割当解除','保管先での撤回'] as const)
      await t.test('初回原稿 | 予約の読取中に'+change+'なら次の作業を指示しない',()=>variant(async()=>{
        const {services,source,task}=await assignment(trial,request)
        const reserve=task.archive.reserve,read=task.archive.reserved
        assert.ok(read)
        const writer=growthCrmCommands(trial,'test.actor')
        let changed=false
        const steps:Awaited<ReturnType<Inbox['draftTask']>>[]=[]
        const reviewRequest:NonNullable<DeskServices['reviewRequest']>=(...args)=>
          change==='割当解除'&&changed?Promise.resolve(null):services.reviewRequest!(...args)
        task.archive.reserved=async entry=>{
          const found=await read(entry)
          if(changed)return found
          if(change==='保管先での撤回')await task.archive.observe(entry.job,entry.assignment,null)
          if(change==='停止')await writer.record(lead,1,{...evidence,stopped:true})
          if(change==='移管')await writer.save({...nextFollow,action:'follow',lead_id:lead.leadId,
            version:String(lead.version),owner_id:reviewer.actorId,note:'合成の担当移管'})
          if(change==='期限切れ')await trial.query('update bao_jobs.work set lease_until=clock_timestamp() where request_id=$1',[request])
          changed=found===true
          return found
        }
        task.archive.reserve=async entry=>{
          await reserve(entry)
          steps.push(await createCaseInbox({...source,reviewRequest},seller).draftTask(dealId))
        }
        const reply=await createSalesDesk({...services,reviewRequest},seller).prepareAssigned(request)
        assert.equal(changed,true)
        assert.equal(reply.state,'hold')
        assert.equal(steps.length,1)
        assert.equal(steps[0].state,'hold')
        assert.equal(steps[0].next,null)
        assert.equal(steps[0].action,null)
        assert.equal((await receipt()).draft,null)
      }))
    await t.test('取得済みジョブと割当の照合。案件の閲覧・入力・未割当・別案件・別版から作らない',()=>variant(async()=>{
      const {source,services,claimed,task,calls}=await assignment(trial,request)
      const {lease}=claimed
      const inbox=createCaseInbox(source,seller)
      assert.equal('prepareAssigned' in inbox,false)
      assert.equal((await inbox.status(dealId)).state,'hold')
      assert.equal((await inbox.open(dealId)).state,'hold')
      assert.deepEqual(await createSalesDesk(services,seller).execute({action:'prepare',requestId:request}),blocked('input'))
      const prepare=(changes:Partial<DeskServices>)=>createSalesDesk({...services,...changes},seller).prepareAssigned(request)
      assert.deepEqual(await prepare({claimed:undefined}),blocked('unavailable'))
      assert.deepEqual(await prepare({reviewRequest:undefined}),blocked('unavailable'))
      for(const assigned of [null,id(989)])
        assert.deepEqual(await prepare({reviewRequest:async()=>assigned}),blocked('access'))
      for(const other of [
        {...claimed,reviewerId:sales.actorId},{...claimed,reviewerId:id(980)},
        ...[{dealId:sibling},{requestId:request},{lead:{...lead,contactId:id(981)}},
          {evidenceVersion:target.evidenceVersion+1}].map(changed=>({...claimed,target:{...target,...changed}})),
        ...[{owner_id:reviewer.actorId},{request_id:target.requestId},{source_id:id(982)},{revision:lead.version+1},
          {attempts:lease.attempts+1},{lease_until:'2030-01-01T00:00:00Z'}].map(changed=>({...claimed,lease:{...lease,...changed}})),
      ]){
        const result=await prepare({claimed:other})
        assert.equal(result.state,'hold')
        assert.equal('text' in result,false)
      }
      let assigned=true
      assert.deepEqual(await prepare({resolve:async()=>{
        if(!assigned)return {...task,target:{...target,dealId:sibling}}
        assigned=false
        return task
      }}),blocked('verification'))
      let login=0
      const changed=createSalesDesk(services,async()=>++login===1?seller():admin())
      assert.deepEqual(await changed.prepareAssigned(request),blocked('access'))
      assert.deepEqual((await pg.query('select status,attempts from bao_jobs.work')).rows,[{status:'running',attempts:1}])
      await trial.query("select bao_jobs.finish(id,attempts,'retry',null) from bao_jobs.work")
      assert.equal((await prepare({})).state,'hold')
      assert.deepEqual((await pg.query('select status,attempts from bao_jobs.work')).rows,[{status:'queued',attempts:1}])
      await noReservation()
      assert.equal(generations+calls(),0)
    }))
    for(const change of ['停止','移管','同じ相談と版の複数受付'])await t.test(change+'では取得済みでも作成しない',()=>variant(async()=>{
      const {services,source,calls}=await assignment(trial,request)
      if(change==='停止')await crm.record(lead,1,{...evidence,stopped:true})
      else if(change==='移管')await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
        version:String(lead.version),owner_id:reviewer.actorId,note:'合成の担当移管'})
      else await trial.query("select bao_jobs.enqueue($1,'draft',$2,$3,$4)",[sales.actorId,id(983),lead.leadId,lead.version])
      await pg.exec('reset role')
      assert.equal((await createSalesDesk(services,seller).prepareAssigned(request)).state,'hold')
      assert.equal((await createCaseInbox(source,seller).draftTask(dealId)).state,'hold')
      await noReservation()
      assert.equal(calls(),0)
    }))
    await t.test('利用枠確保後の割当照会中に取得済みのジョブが待機へ戻れば、生成を始めない',()=>variant(async()=>{
      const {services,calls}=await assignment(trial,request)
      let released=false
      const worker=createSalesDesk({...services,reviewRequest:async()=>{
        if((await trial.query("select 1 from test_growth.drafts where state='reserved'")).rows.length){
          await trial.query("select bao_jobs.finish(id,attempts,'retry',null) from bao_jobs.work")
          released=true
        }
        return request
      }},seller)
      assert.equal((await worker.prepareAssigned(request)).state,'hold')
      assert.equal(released,true)
      assert.equal(calls(),0)
      assert.equal((await receipt()).draft,null)
    }))
    await t.test('作成中に審査割当が失効。結果を採用せず、復帰後も再生成しない',()=>variant(async()=>{
      const {services,source,calls}=await assignment(trial,request)
      let assigned=true
      const reviewRequest=async()=>assigned?request:null
      const inbox=createCaseInbox({...source,reviewRequest},seller)
      const during:Awaited<ReturnType<Inbox['draftTask']>>[]=[]
      const worker=createSalesDesk({...services,
        reviewRequest,
        planner:{...services.planner,async generate(input,signal){
          const result=await services.planner.generate(input,signal)
          assigned=false
          during.push(await inbox.draftTask(dealId))
          return result
        }},
      },seller)
      assert.deepEqual(await worker.prepareAssigned(request),blocked('access'))
      assert.deepEqual(during,[{...blocked('verification'),action:null}])
      const original=await receipt()
      assert.equal(original.draft,null)
      assert.equal(original.status,'review')
      assigned=true
      assert.deepEqual(await inbox.draftTask(dealId),unresolved)
      assert.equal((await worker.prepareAssigned(request)).state,'hold')
      assert.deepEqual(await receipt(),original)
      assert.equal(calls(),1)
    }))
    await t.test('保留予約 | ジョブの確認待ちだけでは利用枠の保留と断定しない',()=>variant(async()=>{
      const {source,calls}=await assignment(trial,request)
      await trial.query("select bao_jobs.finish(id,attempts,'review',null) from bao_jobs.work where request_id=$1",[request])
      const inbox=createCaseInbox(source,identify(sales))
      assert.deepEqual(await inbox.draftTask(dealId),{...blocked('verification'),action:null})
      await noReservation()
      assert.equal(calls(),0)
      assert.equal(generations,0)
    }))
    for(const change of ['停止','移管'] as const)
      await t.test('保留予約 | 再ログイン後は同じ受付の確認だけ。照会中の'+change+'で案内も停止',()=>variant(async()=>{
        const {source,services,task,calls}=await assignment(trial,request)
        const interrupted=createSalesDesk({...services,planner:{...services.planner,async generate(input,signal){
          await services.planner.generate(input,signal)
          throw Error('合成の応答中断')
        }}},seller)
        assert.equal((await interrupted.prepareAssigned(request)).state,'hold')
        const before=await receipt()
        assert.deepEqual(before,{draft:null,assessment:null,original:null,held:false,handed:null,
          status:'review',result:null,attempts:1,units:pilot.unitsPerCall})
        // Reconnect to the saved record without retaining the worker, the
        // previous session, or the first reader's in-memory reservation.
        const archive=archiveFor(trial)
        const reopened:CaseDrafts={...source,resolve:async key=>key===request?{...task,archive}:null}
        const inbox=createCaseInbox(reopened,identify(sales))
        assert.deepEqual(await inbox.draftTask(dealId),unresolved)
        assert.deepEqual(await createCaseInbox(reopened,identify(sales)).draftTask(dealId),unresolved)
        assert.equal('text' in await inbox.open(dealId),false)
        assert.equal((await inbox.status(dealId)).state,'hold')
        assert.equal((await inbox.draftTask(sibling)).action,null)
        assert.equal((await createCaseInbox(reopened,admin).draftTask(dealId)).action,null)
        let logins=0
        assert.equal((await createCaseInbox(reopened,()=>++logins===1?seller():admin()).draftTask(dealId)).action,null)
        const read=archive.reserved
        assert.ok(read)
        for(const missing of [undefined,async()=>false,async()=>true]){
          archive.reserved=missing
          assert.equal((await inbox.draftTask(dealId)).action,null)
        }
        archive.reserved=read
        assert.equal((await createSalesDesk(services,seller).prepareAssigned(request)).state,'hold')
        assert.deepEqual(await receipt(),before)
        let changed=false
        const writer=growthCrmCommands(trial,'test.actor')
        archive.reserved=async entry=>{
          const observation=await read(entry)
          if(!changed){
            changed=true
            if(change==='停止')await writer.record(lead,1,{...evidence,stopped:true})
            else await writer.save({...nextFollow,action:'follow',lead_id:lead.leadId,
              version:String(lead.version),owner_id:reviewer.actorId,note:'合成の担当移管'})
          }
          return observation
        }
        assert.equal((await inbox.draftTask(dealId)).action,null)
        assert.equal(changed,true)
        assert.equal((await createCaseInbox(reopened,identify(sales)).draftTask(dealId)).action,null)
        assert.deepEqual(await receipt(),before)
        assert.equal(calls(),1)
        assert.equal(generations,0)
      }))
    for(const point of ['staged','missing','legacy','barrier','expiry','stop','duplicate','otherRevision','busy','acknowledge'] as const)
      await t.test('初回の原稿保存 | '+point,()=>variant(async()=>{
        let staged=false,barrier=false,pinned=false,generated=false,stopped=false,expired=false
        let enqueued=false,busy=false
        const revoked=new AbortController()
        const owner:ExerciseDB={...trial,async transaction(run){
          const value=await trial.transaction(tx=>run({...tx,async query<T>(sql:string,args?:unknown[]){
            // A single connection cannot contend with its own enqueue lock.
            // Simulate PostgreSQL's negative try-lock result for this branch.
            if(point==='busy'&&sql.includes('pg_try_advisory_xact_lock_shared')){
              busy=pinned&&barrier&&args?.length===2&&args.every(Number.isInteger)
              return {rows:[{pinned:false}] as T[]}
            }
            const result=await tx.query<T>(sql,args)
            if(sql.startsWith("select bao_jobs.finish($1,$2,'done'")){
              staged=true
              if(point==='staged')revoked.abort()
            }
            if(staged&&sql==='lock table only bao_evidence.entries in share mode'){
              barrier=true
              if(point==='barrier')revoked.abort()
            }
            if(barrier&&point==='expiry'&&sql.endsWith('::double precision as at')){
              expired=true
              return {rows:[{at:Date.parse(base.guide.validUntil)}] as T[]}
            }
            return result
          }}))
          // The final source observation has returned. Commit the other
          // #9 writer's stop before the private finish transaction begins.
          if(point==='stop'&&generated&&!staged&&!stopped){
            const writer=growthCrmCommands(trial,'test.actor')
            stopped=await writer.record(lead,1,{...evidence,stopped:true})===2
          }
          if(point==='acknowledge'&&staged)revoked.abort()
          return value
        }}
        const {services,calls}=await assignment(owner,request)
        const worker=createSalesDesk({...services,
          planner:{...services.planner,async generate(input,signal){
            const result=await services.planner.generate(input,signal)
            generated=true
            return result
          }},
          async reviewRequest(actor,deal,tx){
            if(actor!==reviewer.actorId||deal!==dealId)return null
            if(!tx)return revoked.signal.aborted?null:request
            const {rows}=await tx.query(`select d.request from test_growth.drafts d join bao_jobs.work j on j.id=d.job
              where d.request=$1 and d.state='received' and d.units=2 and j.status='done' and j.result_id=d.request
              for update`,[request])
            pinned=staged&&!barrier&&rows.length===1
            if(point==='duplicate'||point==='otherRevision'){
              const enqueue="select bao_jobs.enqueue($1,'draft',$2,$3,$4)"
              if(point==='otherRevision')await tx.query(enqueue,[sales.actorId,request,lead.leadId,lead.version])
              const revision=point==='duplicate'?lead.version:lead.version-1
              await tx.query(enqueue,[sales.actorId,id(993),lead.leadId,revision])
              enqueued=(await tx.query("select 1 from bao_jobs.work where request_id=$1 and status='queued'",[id(993)])).rows.length===1
            }
            if(point==='legacy')return request
            if(point==='missing')throw Error('合成の照会不能')
            return revoked.signal.aborted?null:{requestId:request,revoked:revoked.signal}
          },
        },seller)
        const result=await worker.prepareAssigned(request)
        assert.equal(staged,true)
        assert.equal(enqueued,point==='duplicate'||point==='otherRevision')
        const after=await receipt()
        const committed=point==='acknowledge'||point==='otherRevision'
        assert.equal(after.draft!==null,committed)
        if(point==='otherRevision')assert.deepEqual(result,saved)
        else assert.equal(result.state,'hold')
        assert.equal('text' in result||'draftVersion' in result,false)
        assert.equal(stopped,point==='stop')
        assert.equal(pinned,point!=='stop')
        assert.equal(expired,point==='expiry')
        assert.equal(barrier,['barrier','expiry','duplicate','otherRevision','busy','acknowledge'].includes(point))
        assert.equal(busy,point==='busy')
        assert.deepEqual(after,{draft:committed?after.draft:null,assessment:null,original:null,held:false,handed:null,
          status:committed?'done':'review',result:committed?request:null,attempts:1,units:committed?2:pilot.unitsPerCall})
        assert.deepEqual((await pg.query('select stopped from test_growth.limits')).rows,[{stopped:!committed}])
        const retry=await createSalesDesk(services,seller).prepareAssigned(request)
        assert.equal(retry.state,'hold')
        if(committed)assert.deepEqual(retry,blocked('existing'))
        assert.deepEqual(await receipt(),after)
        assert.equal(calls(),1)
      }))
    await t.test('審査担当を照会する間に顧客が停止。旧本文を返さない',()=>variant(async()=>{
      const {source}=await seed(trial,request)
      const before=await receipt()
      const writer=growthCrmCommands(trial,'test.actor')
      let checks=0
      const guarded=createCaseInbox({...source,async reviewRequest(actor,id,tx){
        if(++checks===3)await writer.record(lead,1,{...evidence,stopped:true})
        return source.reviewRequest!(actor,id,tx)
      }},admin)
      const result=await guarded.openReview(dealId)
      assert.equal(checks,3)
      assert.equal('text' in result,false)
      assert.equal(result.state,'hold')
      const final=await receipt()
      assert.deepEqual(final.draft,before.draft)
      assert.equal(final.held,true)
      assert.equal(final.assessment,null)
    }))
    for(const point of ['read','write','missing','acknowledge','history'] as const)
      await t.test('審査割当の取消 | '+point,()=>variant(async()=>{
        let armed=false,assigned=true,observed=0,staged=false
        const revoke=new AbortController()
        const later=()=>{if(armed&&assigned){assigned=false;observed++;revoke.abort()}}
        const owner:ExerciseDB={...trial,async transaction(run){
          const value=await trial.transaction(tx=>run({...tx,async query<T>(sql:string,args?:unknown[]){
            const result=await tx.query<T>(sql,args)
            if(armed&&/update test_growth\.drafts set assessment=/.test(sql)){
              staged=true
              if(point==='write')later()
            }
            if((point==='read'||point==='history')&&sql==='lock table only bao_evidence.entries in share mode')later()
            return result
          }}))
          if(staged&&point==='acknowledge')later()
          return value
        }}
        const {source,review,text}=await seed(owner,request)
        const mark=shown(await review.openReview(dealId),pending,text,lead.version)
        if(point==='history')assert.deepEqual(await review.review(dealId,mark,accepted),saved)
        const original=await receipt()
        let locked=false
        const guarded=createCaseInbox({...source,reviewRequest:async(actor,id,tx)=>{
          if(tx){
            const {rows}=await tx.query<{id:string}>(
              "select request as id from test_growth.drafts where request=$1 for update",[request])
            locked=rows.length===1&&rows[0].id===request
            if(staged&&point==='missing'){later();throw Error('合成の割当元を確認できません')}
            return assigned&&actor===reviewer.actorId&&id===dealId?{requestId:request,revoked:revoke.signal}:null
          }
          return assigned&&actor===reviewer.actorId&&id===dealId?request:null
        }},point==='history'?seller:admin)
        armed=true
        const result=point==='history'?await guarded.brandReview(dealId):
          point==='read'?await guarded.openReview(dealId):await guarded.review(dealId,mark,accepted)
        assert.equal(observed,1)
        assert.equal(locked,true)
        if(point==='history'){
          assert.deepEqual(result,noHistory)
          assert.deepEqual(await guarded.brandReview(dealId),noHistory)
          assert.deepEqual(await receipt(),original)
          return
        }
        assert.equal(staged,point!=='read')
        assert.equal('text' in result,false)
        assert.equal('draftVersion' in result,false)
        assert.equal(result.state,'hold')
        const after=await receipt()
        if(point==='acknowledge'){
          assert.ok(after.original&&typeof after.original==='object'&&'decision' in after.original)
          assert.equal(after.original.decision,'recommend')
          assert.deepEqual(after,{...original,assessment:after.original,original:after.original})
        }else assert.deepEqual(after,original)
        assert.deepEqual(await guarded.openReview(dealId),blocked('access'))
        assert.deepEqual(await receipt(),after)
      }))
    for(const decision of ['hold','revise'] as const)
      await t.test('審査 '+decision+' は営業の確認だけを案内し、社内引渡し不可',()=>variant(async()=>{
        const {inbox,review,text}=await seed(trial,request)
        const mark=shown(await review.openReview(dealId),pending,text,lead.version)
        assert.deepEqual(await review.review(dealId,mark,{...accepted,decision}),saved)
        const original=await receipt()
        assert.deepEqual(await inbox.brandReview(dealId),history(decision))
        assert.deepEqual(await inbox.draftTask(dealId),{...restricted,state:'hold',next:'sales',
          reason:decision==='hold'?'review':'revise',action:'brief'})
        assert.equal((await inbox.handoff(dealId,mark)).state,'hold')
        assert.deepEqual(await receipt(),original)
      }))
    const prior=await variant(async()=>{
      const old=await seed(trial,id(988))
      const mark=shown(await old.review.openReview(dealId),pending,old.text,lead.version)
      assert.deepEqual(await old.review.review(dealId,mark,accepted),saved)
      const approved=shown(await old.inbox.open(dealId),ready,old.text,lead.version)
      await t.test('通常の引渡しは保存の応答と再確認のいずれも本文を返さない',async()=>{
        assert.deepEqual(await old.inbox.handoff(dealId,approved),saved)
        assert.deepEqual(await old.inbox.status(dealId),handed)
        assert.deepEqual(await old.inbox.handoff(dealId,approved),blocked('existing'))
      })
      return {mark,approved,text:old.text}
    })
    for(const change of ['停止','移管'])await t.test(change+'後の審査は保留。原稿・利用量を維持',()=>variant(async()=>{
      const {inbox,review,text,source}=await seed(trial,sample.event.eventId)
      const mark=shown(await review.openReview(dealId),pending,text,lead.version)
      const original=await receipt()
      if(change==='停止')await crm.record(lead,1,{...evidence,stopped:true})
      else await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
        version:String(lead.version),owner_id:reviewer.actorId,note:'合成の担当移管'})
      const fresh=createCaseInbox(source,identify(sales))
      assert.equal((await fresh.draftTask(dealId)).action,null)
      const reply=await fresh.open(dealId)
      assert.equal(reply.state,'hold')
      assert.equal('text' in reply||'draftVersion' in reply,false)
      assert.equal((await review.review(dealId,mark,accepted)).state,'hold')
      assert.equal((await inbox.draftTask(dealId)).state,'hold')
      assert.deepEqual(await receipt(),{...original,held:true})
    }))

    for(const change of ['停止','移管'])await t.test('履歴の本人再確認中の'+change+'後は判定なし',()=>variant(async()=>{
      const {source,review,text}=await seed(trial,request)
      const mark=shown(await review.openReview(dealId),pending,text,lead.version)
      assert.deepEqual(await review.review(dealId,mark,accepted),saved)
      const reviewed=await receipt()
      let logins=0
      const shifted=createCaseInbox(source,async()=>{
        if(++logins===2){
          if(change==='停止')await crm.record(lead,1,{...evidence,stopped:true})
          else await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
            version:String(lead.version),owner_id:reviewer.actorId,note:'合成の担当移管'})
        }
        return seller()
      })
      assert.deepEqual(await shifted.brandReview(dealId),noHistory)
      assert.equal(logins,2)
      const after=await receipt()
      assert.deepEqual(after,{...reviewed,held:after.held})
    }))

    const {inbox,review,source,text}=await seed(pg,sample.event.eventId)
    assert.equal(text,prior.text)
    const original=await receipt()
    await t.test('担当外・別案件・審査受付未接続を拒否し、照会では本文を返さない',async()=>{
      assert.deepEqual(await inbox.status(dealId),pending)
      assert.deepEqual(await inbox.brandReview(dealId),noHistory)
      assert.deepEqual(await inbox.draftTask(dealId),{...pending,action:'openReview'})
      assert.equal((await createCaseInbox({...source,reviewRequest:undefined},seller).draftTask(dealId)).state,'hold')
      assert.deepEqual(await inbox.openReview(dealId),blocked('access'))
      assert.deepEqual(await review.openReview(sibling),blocked('verification'))
      assert.deepEqual(await createCaseInbox({...source,reviewRequest:undefined},admin).openReview(dealId),blocked('unavailable'))
      const unassigned=createCaseInbox({...source,reviewRequest:async()=>sample.event.eventId},seller)
      assert.deepEqual(await unassigned.openReview(dealId),blocked('verification'))
      let calls=0
      const moved=createCaseInbox({...source,reviewRequest:async()=>++calls===1?sample.event.eventId:null},admin)
      assert.deepEqual(await moved.openReview(dealId),blocked('access'))
      const failing=createCaseInbox({...source,async resolve(){throw Error('合成の取得失敗 '+text)}},seller)
      assert.deepEqual(await failing.status(dealId),blocked('unavailable'))
      assert.deepEqual(await failing.open(dealId),blocked('unavailable'))
      assert.deepEqual(await receipt(),original)
    })
    readers.length=0
    const mark=shown(await review.openReview(dealId),pending,text,lead.version)
    assert.ok(readers.length>0&&readers.every(actor=>actor===reviewer.actorId))
    await t.test('同文・同番号でも別原稿なら審査不可。担当自身や入力の受付番号も拒否',async()=>{
      assert.notEqual(prior.mark.draftVersion,mark.draftVersion)
      assert.deepEqual(await review.review(dealId,prior.mark,accepted),blocked('verification'))
      assert.deepEqual(await review.review(sibling,mark,accepted),blocked('verification'))
      assert.deepEqual(await review.review(dealId,{...mark,revision:lead.version-1},accepted),blocked('verification'))
      assert.deepEqual(await review.review(dealId,{...mark,requestId:sample.event.eventId} as CaseVersion,accepted),blocked('input'))
      assert.deepEqual(await inbox.review(dealId,mark,accepted),blocked('access'))
      assert.deepEqual(await inbox.handoff(dealId,mark),blocked('verification'))
      assert.deepEqual(await receipt(),original)
    })
    assert.deepEqual(await review.review(dealId,mark,accepted),saved)
    const reviewed=await receipt()
    assert.ok(reviewed.original)
    assert.deepEqual(reviewed,{...original,original:reviewed.original,assessment:reviewed.original})
    await t.test('案件番号で本人が再確認できるのは元判定のみ。未割当・別人・別の保存先では共通の保留',async()=>{
      const read=(inbox:Inbox)=>inbox.brandReview(dealId)
      assert.deepEqual(await read(createCaseInbox(source,identify(sales))),history('recommend'))
      assert.deepEqual(await read(review),noHistory)
      assert.deepEqual(await inbox.brandReview(sibling),noHistory)
      assert.deepEqual(await read(createCaseInbox({...source,reviewRequest:async()=>request},seller)),noHistory)
      let logins=0,opens=0
      assert.deepEqual(await read(createCaseInbox(source,()=>++logins===1?seller():admin())),noHistory)
      assert.equal(logins,2)
      const changed=createCaseInbox({...source,async resolve(key,actor){
        const task=await source.resolve(key,actor)
        return task&&++opens===2?{...task,archive:archiveFor(pg)}:task
      }},seller)
      assert.deepEqual(await read(changed),noHistory)
      assert.equal(opens,2)
      assert.deepEqual(await receipt(),reviewed)
    })
    const ownerMark=shown(await inbox.open(dealId),ready,text,lead.version)
    await t.test('審査済みの再操作・審査側の引渡し・別原稿の引渡しを拒否',async()=>{
      assert.deepEqual(await inbox.status(dealId),ready)
      assert.deepEqual(await inbox.draftTask(dealId),{...ready,action:'open'})
      assert.deepEqual(await review.openReview(dealId),ready)
      assert.deepEqual(await review.review(dealId,mark,accepted),blocked('existing'))
      assert.deepEqual(await review.handoff(dealId,ownerMark),blocked('unavailable'))
      assert.deepEqual(await inbox.handoff(sibling,ownerMark),blocked('verification'))
      assert.deepEqual(await inbox.handoff(dealId,mark),blocked('verification'))
      assert.deepEqual(await inbox.handoff(dealId,prior.approved),blocked('verification'))
      assert.deepEqual(await receipt(),reviewed)
    })
    await t.test('初回引渡し後の応答中断。状態だけで確認し、再発行・再課金なし',async()=>{
      const interrupted=createCaseInbox({...source,async resolve(request,actor){
        if((await receipt()).handed)throw Error('合成の応答中断')
        return source.resolve(request,actor)
      }},seller)
      assert.deepEqual(await interrupted.handoff(dealId,ownerMark),blocked('unavailable'))
      const after=await receipt()
      assert.ok(after.handed)
      assert.deepEqual(after,{...reviewed,handed:after.handed})
      assert.deepEqual(await inbox.status(dealId),handed)
      assert.deepEqual(await inbox.brandReview(dealId),history('recommend'))
      assert.deepEqual(await inbox.draftTask(dealId),{...handed,action:null})
      assert.deepEqual(await inbox.handoff(dealId,ownerMark),blocked('existing'))
      assert.deepEqual(await inbox.open(dealId),handed)
      assert.deepEqual(await receipt(),after)
      assert.deepEqual((await pg.query('select kind,status,attempts from bao_jobs.work')).rows,
        [{kind:'draft',status:'done',attempts:1}])
      assert.equal(after.units,2)
      assert.equal(generations,0)
    })
  }finally{await pg.close()}
})
