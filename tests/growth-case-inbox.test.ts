import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import { createCaseInbox, type CaseDrafts, type CaseVersion } from '../src/lib/growth/case-inbox'
import { createSalesDesk } from '../src/lib/growth/desk'
import { accepted, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { archiveFor, claimDraft, currentRecord, setupArchive, type ExerciseDB } from './fixtures/growth-archive'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { paperCup, sales } from './fixtures/standard-cup'

const restricted={canContact:false,canOrder:false}
const saved={...restricted,state:'saved',next:null}
const blocked=(reason:string)=>({...restricted,state:'hold',reason,next:null})
const pending={...restricted,state:'review',next:'reviewer'}
const ready={...restricted,state:'ready',next:'sales'}
const handed={...restricted,state:'handed',next:null}
type Inbox=ReturnType<typeof createCaseInbox>
type Fields<T>=T extends unknown?keyof T:never
type ReceiptFields=Fields<Awaited<ReturnType<Inbox['review'|'handoff'|'status']|
  ReturnType<typeof createSalesDesk>['prepareAssigned']>>>

test('営業案件 | 公開する保存結果と状態の型に本文・識別子・版・診断を含めない',()=>{
  const onlyStatus:Exclude<ReceiptFields,'state'|'next'|'reason'|'canContact'|'canOrder'> extends never?true:never=true
  assert.equal(onlyStatus,true)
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
    async function seed(db:ExerciseDB,request:string){
      // The existing exercise worker seeds exactly one job before each trial.
      const event={...sample.event,eventId:request}
      await claimDraft(db,event)
      const task={event,target,ownerDb:db,archive:archiveFor(db),authorizationStamp:crm.authorizationStamp,
        current:async()=>({record,product:paperCup})}
      const source:CaseDrafts={
        policy:pilot,planner:{...mockPlanner,async generate(){generations++;throw Error('閲覧から新規発行は不可')}},
        ownerDb:async actor=>actor===sales.actorId?db:null,
        reviewRequest:async actor=>actor===reviewer.actorId?request:null,
        resolve:async key=>key===request?task:null,
      }
      const worker=createSalesDesk({...source,planner:mockPlanner},seller)
      assert.deepEqual(await worker.prepareAssigned(request),saved)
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
      const {review,text}=await seed(trial,sample.event.eventId)
      const mark=shown(await review.openReview(dealId),pending,text,lead.version)
      const original=await receipt()
      if(change==='停止')await crm.record(lead,1,{...evidence,stopped:true})
      else await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
        version:String(lead.version),owner_id:reviewer.actorId,note:'合成の担当移管'})
      assert.equal((await review.review(dealId,mark,accepted)).state,'hold')
      assert.deepEqual(await receipt(),{...original,held:true})
    }))

    const {inbox,review,source,text}=await seed(pg,sample.event.eventId)
    assert.equal(text,prior.text)
    const original=await receipt()
    await t.test('担当外・別案件・審査受付未接続を拒否し、照会では本文を返さない',async()=>{
      assert.deepEqual(await inbox.status(dealId),pending)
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
    const ownerMark=shown(await inbox.open(dealId),ready,text,lead.version)
    await t.test('審査済みの再操作・審査側の引渡し・別原稿の引渡しを拒否',async()=>{
      assert.deepEqual(await inbox.status(dealId),ready)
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
