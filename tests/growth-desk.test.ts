import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createSalesDesk, type DeskServices } from '../src/lib/growth/desk'
import type { DraftLease } from '../src/lib/growth/engine'
import { salesClock } from '../src/lib/growth/clock'
import { jobFor } from '../src/lib/growth/sales'
import { accepted, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { archiveFor, currentRecord, setupArchive } from './fixtures/growth-archive'
import { growthCrmCommands, prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { paperCup, sales } from './fixtures/standard-cup'

const restricted={canContact:false,canOrder:false}
const denied={...restricted,state:'hold',reason:'access',next:null}
const recorded={...restricted,state:'saved',next:null}
const existing={...denied,reason:'existing'}

test('営業時計 | 測定していない時刻を補わず、同時刻は許可、1msの逆行と欠落を拒否',async()=>{
  const first=Date.parse('2027-01-05T12:00:00Z')
  let value:number|null=first
  const {now,clock}=salesClock({
    async query<T>(sql:string){
      assert.match(sql,/clock_timestamp\(\)/)
      return {rows:(value===null?[]:[{at:value}]) as T[]}
    },
  })
  assert.throws(now,/未確認/)
  await clock.read()
  assert.equal(now(),first)
  await clock.read()
  assert.equal(now(),first)
  value=first-1
  await assert.rejects(clock.read(),/逆行/)
  assert.throws(now,/未確認/)
  value=null
  await assert.rejects(clock.read(),/取得/)
  assert.throws(now,/未確認/)
})

async function scenario(db:PGlite){
  const crm=await prepareGrowthCrm(db)
  const sample=await openCrmDraft(crm)
  const {event,target,evidence}=sample
  await db.exec('reset role')
  await setupArchive(db,pilot)
  await sample.claim(db)
  const [lease]=(await db.query<DraftLease>(`select owner_id,request_id,source_id,revision,kind,
    status,attempts,lease_until::text,result_id from bao_jobs.work where request_id=$1`,[event.eventId])).rows
  const record={...currentRecord(),ref:target.lead,evidence,evidenceVersion:target.evidenceVersion}
  const source={
    event,target,ownerDb:db,archive:archiveFor(db),authorizationStamp:crm.authorizationStamp,
    current:async()=>({record,product:paperCup}),
  }
  const trace={logins:0,resolved:0,calls:0,reads:[] as string[]}
  const login={actor:sales.actorId as string|null}
  const services:DeskServices={
    policy:pilot,
    claimed:{lease,target,reviewerId:reviewer.actorId},
    reviewRequest:async(actor,deal,tx)=>actor!==reviewer.actorId||deal!==target.dealId?null:
      tx?{requestId:event.eventId,revoked:new AbortController().signal}:event.eventId,
    planner:{...mockPlanner,async generate(input,signal){
      trace.calls++
      return mockPlanner.generate(input,signal)
    }},
    async resolve(requestId,actor){
      trace.resolved++
      assert.equal(actor,login.actor)
      // Even an overly broad synthetic resolver cannot let a different
      // caller, receipt or tenant use this draft.
      assert.ok(requestId)
      return source
    },
  }
  const identify:NonNullable<Parameters<typeof createSalesDesk>[1]>=async()=>{
    trace.logins++
    const actor=login.actor
    return actor?{actor,db:{async rpc(name,input){
      assert.equal(name,'phase1_lead_growth')
      const ref=target.lead
      assert.deepEqual(input,{p_lead_id:ref.leadId,p_client_id:ref.clientId,p_contact_id:ref.contactId})
      trace.reads.push(actor)
      const data=await crm.growth(actor===sales.actorId?sales:reviewer,ref)
      return {data,error:null}
    }}}:null
  }
  const session=()=>createSalesDesk(services,identify)
  const requestId=event.eventId,revision=event.revision
  const prepare=()=>session().prepareAssigned(requestId)
  const open={action:'open',requestId}
  const review={action:'review',requestId,revision,review:accepted}
  const handoff={action:'handoff',requestId,revision}
  return {crm,sample,services,trace,login,session,identify,prepare,open,review,handoff,
    saved:()=>sample.receipt(db)}
}

test('営業受付 | 毎回本人を確認し、下書き1件を作成・再開・独立審査・社内引渡し',async t=>{
  const db=new PGlite()
  try{
    const {crm,sample,services,session,identify,trace,login,prepare,open,review,handoff,saved}=await scenario(db)
    const {lead}=sample.target
    const before=await crm.evidence(lead.leadId,lead.clientId)
    const desk=session()
    await t.test('外部入力で担当・権限・時刻・計画・呼出や採点項目を上書きできない',async()=>{
      for(const invalid of [
        {...open,actorId:reviewer.actorId},{...open,role:'admin'},{...open,now:1},{...open,model:'任意'},
        {...open,action:'prepare'},{...open,action:'send'},{...open,action:'order'},
        {...review,review:{...accepted,at:0}},{...review,review:{...accepted,reviewerId:sales.actorId}},
        {...review,review:{...accepted,checks:{...accepted.checks,contact:true}}},
        {...review,review:{...accepted,scores:{...accepted.scores,action:null}}},
        {...review,review:{...accepted,note:'   '}},{...handoff,revision:0},
      ])assert.deepEqual(await desk.execute(invalid),{...denied,reason:'input'})
      assert.deepEqual(trace,{logins:0,resolved:0,calls:0,reads:[]})
    })
    await t.test('無認証・別人・他受付・保存先未指定を拒否。閲覧や審査者の操作で下書きを作らない',async()=>{
      login.actor=null
      assert.deepEqual(await desk.execute(open),denied)
      assert.equal(trace.resolved,0)
      login.actor=id(621)
      assert.deepEqual(await desk.execute(open),denied)
      login.actor=reviewer.actorId
      assert.deepEqual(await prepare(),denied)
      login.actor=sales.actorId
      assert.deepEqual(await desk.execute({...open,requestId:id(622)}),denied)
      assert.equal((await desk.execute(open)).state,'hold')
      const disconnected=createSalesDesk({...services,resolve:async(id,actor)=>({
        ...(await services.resolve(id,actor))!,archive:null as never,
      })},identify)
      assert.equal((await disconnected.prepareAssigned(open.requestId)).state,'hold')
      assert.equal(trace.calls,0)
      assert.deepEqual((await db.query('select request from test_growth.drafts')).rows,[])
    })

    assert.deepEqual(await prepare(),recorded)
    const original=await saved()
    const created={...restricted,state:'review',next:'reviewer',revision:review.revision,
      text:(original.draft as {text:string}).text}
    await t.test('同じ受付の再取得は利用1回。ログイン切替時に前の担当の情報を返さない',async()=>{
      assert.deepEqual(await prepare(),existing)
      assert.deepEqual(await desk.execute(open),created)
      assert.deepEqual(await desk.execute(review),denied)
      assert.deepEqual(await desk.execute(handoff),{...denied,reason:'verification'})
      let count=0
      const switched=createSalesDesk(services,async()=>{
        if(++count===2)login.actor=reviewer.actorId
        return identify()
      })
      assert.deepEqual(await switched.execute(open),denied)
      assert.equal(count,2)
      trace.reads.length=0
      assert.deepEqual(await session().execute(open),created)
      assert.ok(trace.reads.length>0&&trace.reads.every(id=>id===reviewer.actorId))
      assert.deepEqual(await session().execute(handoff),denied)
      assert.equal((await session().execute({...review,revision:review.revision-1})).state,'hold')
      assert.deepEqual(await saved(),original)
      assert.equal(trace.calls,1)
    })
    await t.test('再ログイン後の独立審査は1回。本文と次の役割は明示した閲覧だけで返す',async()=>{
      assert.deepEqual(await session().execute(review),recorded)
      const verdict={...created,state:'ready',next:'sales'}
      assert.deepEqual(await session().execute(open),verdict)
      const approved=await saved()
      assert.ok(approved.original)
      assert.deepEqual(approved.original,approved.assessment)
      assert.equal(approved.handed,null)
      assert.deepEqual(await session().execute(review),existing)
      assert.deepEqual(await session().execute(handoff),denied)
      assert.deepEqual(await saved(),approved)
      login.actor=null
      assert.deepEqual(await desk.execute(open),denied)
      login.actor=sales.actorId
      assert.deepEqual(await prepare(),existing)
      assert.deepEqual(await session().execute(open),verdict)
    })
    await t.test('担当の引渡し後は再開しても同じ結果で、原本・利用量・初回日時が変わらない',async()=>{
      const approved=await saved()
      const complete={...restricted,state:'handed',next:null}
      assert.deepEqual(await session().execute(handoff),recorded)
      const after=await saved()
      assert.ok(after.handed)
      assert.deepEqual(after,{...approved,handed:after.handed})
      assert.deepEqual(await session().execute(handoff),existing)
      login.actor=reviewer.actorId
      assert.deepEqual(await session().execute(open),complete)
      assert.deepEqual(await saved(),after)
      assert.deepEqual(await crm.evidence(lead.leadId,lead.clientId),before)
      assert.deepEqual((await db.query('select kind,status,attempts from bao_jobs.work')).rows,
        [{kind:'draft',status:'done',attempts:1}])
      assert.equal(after.units,2)
      assert.equal(trace.calls,1)
    })
  }finally{await db.close()}
})

for(const change of ['時刻だけ','別画面で引渡し','保存先の保留','連絡停止'] as const)
  test('営業受付 | 表示前の再照合中に'+change+'。古い本文や判定を出さない',async()=>{
    const db=new PGlite()
    try{
      const {sample,crm,services,identify,trace,prepare,session,open,login,review,handoff,saved}=await scenario(db)
      assert.deepEqual(await prepare(),recorded)
      login.actor=reviewer.actorId
      assert.deepEqual(await session().execute(review),recorded)
      login.actor=sales.actorId
      const ready=await session().execute(open)
      assert.equal(ready.state,'ready')
      assert.ok('text' in ready)
      const before=await saved()
      const task=await services.resolve(open.requestId,login.actor)
      assert.ok(task)
      const {archive}=task
      let reads=0
      // Pause the first reply after the archive has released its lock. The
      // other screen uses the original services and the very same receipt.
      const display=(last:'same'|'missing'|'changed'='same')=>createSalesDesk({...services,
        resolve:async()=>({...task,archive:{...archive,async read(binding){
          const row=await archive.read(binding)
          reads++
          if(change==='別画面で引渡し')await session().execute(handoff)
          if(change==='保存先の保留')await archive.observe(binding.job,binding.assignment,null)
          if(change==='連絡停止')await crm.record(sample.target.lead,1,{...sample.evidence,stopped:true})
          return row
        },forCrm(target,actor){
          const scoped=archive.forCrm!(target,actor)
          return {...scoped,async read(binding){
            reads++
            const row=await scoped.read(binding)
            if(row?.times && change==='時刻だけ'){
              if(last==='missing')return null
              if(last==='changed')return {...row,draft:{...row.draft,revision:row.draft.revision+1}}
              return {...row,times:{...row.times,read:row.times.read+1}}
            }
            return row
          }}
        }}})
      },identify).execute(open)
      const result=await display()
      if(change==='時刻だけ'){
        assert.deepEqual(result,ready)
        assert.equal(reads,2)
        for(const state of ['missing','changed'] as const){
          reads=0
          const held=await display(state)
          assert.equal(held.state,'hold')
          assert.equal('text' in held,false)
        }
        assert.deepEqual(await saved(),before)
      }else{
        assert.equal(result.state,'hold')
        assert.equal('text' in result,false)
        const after=await saved()
        if(change==='別画面で引渡し'){
          assert.ok(after.handed)
          assert.deepEqual(after,{...before,handed:after.handed})
          assert.deepEqual(await session().execute(open),{...restricted,state:'handed',next:null})
        }else assert.deepEqual(after,{...before,held:true})
      }
      assert.equal(trace.calls,1)
    }finally{await db.close()}
  })

for(const change of ['停止','移管','権限喪失','再審査','判定保留','記録時刻の逆転','記録時刻が未来','引渡し時刻の逆転','時刻根拠の欠落'])
  test('営業受付 | '+change+'を再ログイン後も保留。原判定を残して引渡しなし',async()=>{
    const db=new PGlite()
    try{
      const {sample,crm,session,services,trace,prepare,login,open,review,handoff,saved}=await scenario(db)
      const {lead}=sample.target
      assert.deepEqual(await prepare(),recorded)
      login.actor=reviewer.actorId
      const decision=change==='再審査'?'revise':change==='判定保留'?'hold':'recommend'
      const result=await session().execute({...review,review:{...accepted,decision}})
      assert.deepEqual(result,recorded)
      const reopened=await session().execute(open)
      assert.equal(reopened.state,decision==='recommend'?'ready':'hold')
      assert.equal('text' in reopened,decision==='recommend')
      const approved=await saved()
      const at=(approved.original as {at:number}).at
      // Only malformed synthetic receipts in this disposable database.
      if(change==='記録時刻の逆転')await db.query(
        'update test_growth.verdicts set recorded_at=to_timestamp($1::double precision/1000)',[at-1])
      if(change==='記録時刻が未来')await db.exec("update test_growth.verdicts set recorded_at=clock_timestamp()+interval '1 day'")
      if(change==='引渡し時刻の逆転'){
        login.actor=sales.actorId
        assert.deepEqual(await session().execute(handoff),recorded)
        await db.query('update test_growth.drafts set handed_at=to_timestamp($1::double precision/1000)',[at-1])
      }
      if(change==='時刻根拠の欠落'){
        const task=await services.resolve(open.requestId,login.actor)
        assert.ok(task)
        const read=task.archive.read
        task.archive.read=async b=>{
          const row=await read(b)
          return row?{...row,times:undefined}:null
        }
      }
      const prior=await saved()
      assert.deepEqual(prior.original,approved.original)
      assert.equal((prior.original as {decision:string}).decision,decision)
      if(change==='停止')await crm.record(lead,1,{...sample.evidence,stopped:true})
      if(change==='移管')await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
        version:String(lead.version),owner_id:reviewer.actorId,note:'合成の担当交替'})
      if(change==='権限喪失')await db.query("update profiles set role='client' where id=$1",[reviewer.actorId])
      login.actor=sales.actorId
      const held=await session().execute(open)
      assert.equal(held.state,'hold')
      assert.equal('text' in held,false)
      assert.equal(held.canContact,false)
      assert.equal(held.canOrder,false)
      if(change==='停止')await crm.record(lead,2,{...sample.evidence,resume_reason:'新たに営業を許諾'})
      assert.equal((await session().execute(handoff)).state,'hold')
      assert.deepEqual(await saved(),{...prior,held:decision==='recommend'})
      if(change==='引渡し時刻の逆転')assert.ok(prior.handed)
      else assert.equal(prior.handed,null)
      assert.equal(trace.calls,1)
    }finally{await db.close()}
  })

test('営業受付 | 原稿時刻がジョブの完了より未来なら、本人も保管済み原稿を再開できない',async()=>{
  const db=new PGlite()
  try{
    const {sample,session,open,saved}=await scenario(db)
    await assert.rejects(sample.worker(db,()=>Date.now()+60_000).prepare(),/時刻/)
    const original=await saved()
    assert.equal(original.held,true)
    assert.equal(original.assessment,null)
    assert.equal(original.handed,null)
    assert.equal((await session().execute(open)).state,'hold')
    assert.deepEqual(await saved(),original)
  }finally{await db.close()}
})

for(const [stage,change] of [
  ['閲覧','停止'],['閲覧','移管'],['閲覧','同文新版'],['閲覧','撤回'],['閲覧','受付不明'],
  ['審査後','停止'],['審査後','移管'],
])test('営業受付 | '+stage+'の本人再確認中に'+change+'が入っても原稿を返さない',async()=>{
  const db=new PGlite()
  try{
    const {sample,crm,services,session,identify,login,prepare,open,review,saved,trace}=await scenario(db)
    const {lead}=sample.target
    assert.deepEqual(await prepare(),recorded)
    login.actor=reviewer.actorId
    if(stage==='閲覧'){
      assert.deepEqual(await session().execute(review),recorded)
      login.actor=sales.actorId
    }
    let checks=0
    let missing=false,changed=false
    const desk=createSalesDesk({...services,resolve:(request,actor)=>
      missing?Promise.resolve(null):services.resolve(request,actor)},async()=>{
      if(++checks===(stage==='閲覧'?2:3)){
        const prior=await saved()
        assert.ok(prior.original)
        if(change==='移管')await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
          version:String(lead.version),owner_id:reviewer.actorId,note:'本人確認中の担当交替'})
        else if(change==='撤回'){
          const task=await services.resolve(open.requestId,sales.actorId)
          await task!.archive.observe(jobFor(sample.event,sales),'sales',null)
        }else if(change==='受付不明')missing=true
        else await crm.record(lead,1,{...sample.evidence,stopped:change==='停止'})
        changed=true
      }
      return identify()
    })
    const response=await desk.execute(stage==='閲覧'?open:review)
    assert.equal(changed,true)
    assert.equal(checks,stage==='閲覧'?2:3)
    assert.equal(response.state,'hold')
    assert.equal('text' in response,false)
    const receipt=await saved()
    assert.ok(receipt.original)
    assert.deepEqual(receipt.assessment,receipt.original)
    assert.equal(receipt.handed,null)
    assert.equal(trace.calls,1)
  }finally{await db.close()}
})

for(const stage of ['作成','審査'])for(const change of ['停止','同文新版'])
  test('営業受付 | '+stage+'の最終読取確定後、応答待ちで'+change+'。書込み応答には本文を含めない',async()=>{
    const db=new PGlite()
    try{
      const {sample,crm,services,identify,login,prepare,open,review,saved,trace}=await scenario(db)
      if(stage==='審査'){
        await prepare()
        assert.ok((await saved()).draft)
        login.actor=reviewer.actorId
      }
      const writer=growthCrmCommands(db,'test.actor')
      const before=crm.authorizationStamp()
      const task=await services.resolve(open.requestId,login.actor!)
      assert.ok(task?.archive.forCrm)
      const guarded=task.archive.forCrm
      let changes=0
      task.archive.forCrm=(target,actor)=>{
        const scoped=guarded(target,actor)
        return {...scoped,async read(binding){
          // Another writer commits after the protected read has committed
          // but before the first caller receives that exact result.
          const row=await scoped.read(binding)
          if(row&&(stage==='作成'||row.assessment)){
            assert.equal(++changes,1)
            assert.equal(await writer.record(target.lead,1,{...sample.evidence,stopped:change==='停止'}),2)
          }
          return row
        }}
      }
      const desk=createSalesDesk(services,identify)
      const response=stage==='作成'?await desk.prepareAssigned(open.requestId):await desk.execute(review)
      assert.equal(changes,1)
      assert.equal(crm.authorizationStamp(),before)
      assert.equal(await writer.growth(sales,sample.target.lead),change==='停止'?'stopped':'allowed')
      assert.equal('text' in response,false)
      assert.deepEqual(response,recorded)
      const original=await saved()
      assert.equal(!!original.original,stage==='審査')
      const view=await desk.execute(open)
      assert.equal(view.state,'hold')
      assert.equal('text' in view,false)
      assert.deepEqual(await saved(),{...original,held:true})
      assert.equal(trace.calls,1)
    }finally{await db.close()}
  })

test('営業受付 | 引渡しの保存後に応答を確認できなくても、開き直すだけで初回の受付済みと分かる',async()=>{
  const db=new PGlite()
  try{
    const {session,services,identify,login,prepare,open,review,handoff,saved,trace}=await scenario(db)
    await prepare()
    login.actor=reviewer.actorId
    await session().execute(review)
    login.actor=sales.actorId
    const original=await saved()
    assert.ok(original.original)
    assert.equal(original.handed,null)
    let lost=false
    const interrupted=createSalesDesk({...services,async resolve(request,actor){
      if((await saved()).handed){lost=true;throw Error('合成の応答中断')}
      return services.resolve(request,actor)
    }},identify)
    assert.deepEqual(await interrupted.execute(handoff),{...denied,reason:'unavailable'})
    assert.equal(lost,true)
    const committed=await saved()
    assert.ok(committed.handed)
    assert.deepEqual(committed,{...original,handed:committed.handed})
    assert.deepEqual(await session().execute(open),{...restricted,state:'handed',next:null})
    assert.deepEqual(await session().execute(handoff),existing)
    assert.deepEqual(await prepare(),existing)
    login.actor=reviewer.actorId
    assert.deepEqual(await session().execute(review),existing)
    assert.deepEqual(await saved(),committed)
    assert.deepEqual((await db.query('select status,attempts from bao_jobs.work')).rows,[{status:'done',attempts:1}])
    assert.equal(committed.units,2)
    assert.equal(trace.calls,1)
  }finally{await db.close()}
})
