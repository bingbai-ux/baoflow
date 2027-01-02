import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { CrmReadError, crmDraftReader, readCrmFields } from '../src/lib/growth/crm'
import { jobFor, SalesFlow } from '../src/lib/growth/sales'
import type { Lead, Observation } from './growth-priority'
import { accepted, account, event, example, exercise, id, mockPlanner, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { summarizeCaseOperations } from './fixtures/growth-crm-fields'

test('GROWTH-003 | 1件の受付から案件の合意まで、読める記録と不足を分ける',async t=>{
  const db=new PGlite()
  try {
    const {save,record,one,growth,authorizationStamp}=await prepareGrowthCrm(db)
    const follow={owner_id:sales.actorId,due_on:'2027-01-06',next_action:'営業の資料を照合'}
    const requestId=id(970)
    // #9 supplies now() for all four timestamps in this one transaction.
    await db.exec('begin')
    const opened=await save({action:'open',company_name:account.name,client_id:account.clientId,
      source:'web',title:'合成の紙カップ相談',potential_yen:'13200',acquisition_yen:'0',...follow},requestId)
    // Seed only the registered reference and its version tag. No contact details or history.
    const contact=await one<{id:string;tag:string}>(`
      select c->>'id' as id,c->>'tag' as tag from sales_lead_queue q
      cross join lateral jsonb_array_elements(phase1_lead_evidence(q.id,q.client_id,null,null)->'contacts') c
      where q.id=$1 and q.client_id=$2 and q.owner_id=auth.uid()`,[opened.lead_id,account.clientId])
    const started=await save({action:'start',lead_id:opened.lead_id,version:String(opened.version),
      ...follow,note:'未接触、人手0秒、追加費用0円（合成のメモ）'},id(971))
    const project=await save({action:'project',lead_id:opened.lead_id,version:String(started.version),
      client_id:account.clientId,contact_id:contact.id,deal_name:'合成の紙カップ',channel:'assisted'},id(972))
    await db.exec('commit')
    assert.ok(project.deal_id)
    const lead={leadId:opened.lead_id,clientId:account.clientId,contactId:contact.id,version:project.version}
    let target={lead,dealId:project.deal_id,requestId,evidenceVersion:0}
    const consent={...example.evidence,contact_id:contact.id,contact_tag:contact.tag,acquired_on:'2020-01-01'}
    const read=(()=>readCrmFields(db,sales,target)) satisfies ()=>Promise<{
      intake:Pick<Lead,'intakeOn'|'allowed'|'validThrough'>
      observation:Pick<Observation,'result'|'expenses'|'humanSeconds'>
    }>
    const session=(actor:string)=>db.query("select set_config('test.actor',$1,false)",[actor])
    const denied=/担当・受付・案件・利用条件を確認できません/
    const agreementId=id(973)
    const times=await one<{at:string;before:string;after:string;day:string}>(`
      select e.created_at::text as at, (e.created_at - interval '1 microsecond')::text as before,
             (e.created_at + interval '1 microsecond')::text as after,
             (e.created_at at time zone 'Asia/Tokyo')::date::text as day
        from sales_lead_events e join sales_lead_cases c on c.lead_id=e.lead_id
        join deals d on d.id=c.deal_id
        join sales_lead_events p on p.lead_id=e.lead_id and p.deal_id=d.id and p.action='project'
       where e.request_id=$1 and d.id=$2 and e.created_at=d.created_at
         and d.created_at=c.linked_at and c.linked_at=p.created_at`,[requestId,target.dealId])

    // Roll back each timing variation, including the unbound order used to test #9 link.
    const priorDeal=id(978),priorAgreement=id(979)
    type Changes={opened?:string;created?:string|null;linked?:string;event?:string;agreed?:string|null;recorded?:string;
      priorOrder?:'earlier'|'same-time'}
    async function withTimes(change:Changes,check:()=>Promise<void>){
      await db.exec('begin; reset role')
      try {
        if(change.opened!==undefined)
          await db.query('update sales_lead_events set created_at=$2 where request_id=$1',[requestId,change.opened])
        if(change.created!==undefined)
          await db.query('update deals set created_at=$2 where id=$1',[target.dealId,change.created])
        if(change.linked!==undefined)
          await db.query('update sales_lead_deals set linked_at=$2 where deal_id=$1',[target.dealId,change.linked])
        if(change.event!==undefined)
          await db.query('update sales_lead_events set created_at=$2 where request_id=$1',[id(972),change.event])
        if(change.agreed!==undefined)
          await db.query('update order_agreements set agreed_at=$2 where id=$1',[agreementId,change.agreed])
        if(change.priorOrder){
          const gap=change.priorOrder==='earlier'?'1 day':'0 seconds'
          await db.query(`insert into deals(id,deal_code,deal_name,client_id,contact_id,sales_user_id,created_at)
            values ($1,'PRIOR-CUP','合成の受注済み紙カップ',$2,$3,$4,now()-2*$5::interval)`,
            [priorDeal,lead.clientId,lead.contactId,sales.actorId,gap])
          await db.query(`insert into order_agreements(id,deal_id,status,agreed_at,seq)
            values ($1,$2,'agreed',now()-$3::interval,1)`,[priorAgreement,priorDeal,gap])
        }
        // The real writer sets the clock. Append a disposable revision in this fixture only,
        // keeping the original evidence and acquisition date intact in every variation.
        if(change.recorded!==undefined)
          await db.query(`insert into bao_evidence.entries
            (lead_id,revision,lead_version,client_id,actor_id,request_id,data,stopped,contact_keys,recorded_at)
            select lead_id,revision+1,lead_version,client_id,actor_id,$3,data,stopped,contact_keys,$4
              from bao_evidence.entries where lead_id=$1 and revision=$2`,
            [lead.leadId,target.evidenceVersion,id(976),change.recorded])
        await db.exec('set role authenticated')
        await check()
      } finally { await db.exec('rollback') }
    }
    const refuse=(change:Changes)=>withTimes(change,()=>assert.rejects(read(),denied))

    // The first revision may be outside the ten most recent records. Ask for revision < 2
    // in the same statement, keeping the history and original timestamps inside SQL.
    const evidenceTiming=async()=>(await db.query(`
      with evidence as materialized (
        select e.created_at as intake,
               phase1_lead_evidence(q.id,q.client_id,null,null)->'history' as recent,
               phase1_lead_evidence(q.id,q.client_id,2,null)#>'{history,0}' as initial
          from sales_lead_queue q
          join sales_lead_events e on e.lead_id=q.id and e.version=1 and e.action='open' and e.request_id=$1
         where q.id=$2 and q.client_id=$3 and q.version=$4 and q.owner_id=auth.uid()
           and phase1_lead_growth(q.id,q.client_id,$5)='allowed'
      )
      select jsonb_array_length(recent) as count,
             (recent#>>'{0,revision}')::integer as latest,
             (recent#>>'{-1,revision}')::integer as oldest,
             (initial->>'revision')::integer as first,
             (initial#>>'{data,acquired_on}')::date<(intake at time zone 'Asia/Tokyo')::date as "acquiredEarlier",
             (initial->>'at')::timestamptz>intake as "recordedLater"
        from evidence`,[requestId,lead.leadId,lead.clientId,lead.version,lead.contactId])).rows

    await t.test('許諾の記録がなければ担当本人にも返さない',async()=>{
      assert.equal(await growth(sales,lead),'unknown')
      let calls=0
      await assert.rejects(readCrmFields({
        async query<T>(sql:string,values:(string|number)[]){
          calls++
          assert.equal(values[8],0)
          const result=await db.query<T>(sql,values)
          assert.equal(result.rows.length,1)
          assert.deepEqual(result.rows[0],{intakeOn:times.day,intakeOwner:sales.actorId,owner:sales.actorId,
            permission:'unknown',evidenceVersion:0,recordedAt:null,agreed:false,agreementId:null,seq:null,wonOn:null})
          return result
        },
      },sales,target),error=>error instanceof CrmReadError && error.reason==='permission')
      assert.equal(calls,1)
      assert.deepEqual(await evidenceTiming(),[])
    })
    target={...target,evidenceVersion:await record(lead,0,consent)}
    assert.equal(target.evidenceVersion,1)

    await t.test('現在の許諾で受付時点を埋めず、メモや経過時間で未接触・失注・0秒・費用なしを確定しない',async()=>{
      const row=await read()
      assert.deepEqual(await evidenceTiming(),[
        {count:1,latest:1,oldest:1,first:1,acquiredEarlier:true,recordedLater:true}])
      const {recordedAt}=row.source
      assert.ok(Number.isFinite(Date.parse(recordedAt)))
      assert.deepEqual(row.source,{...lead,dealId:target.dealId,requestId,intakeOwner:sales.actorId,
        owner:sales.actorId,permission:'allowed',evidenceVersion:1,recordedAt,agreementId:null,seq:null})
      assert.deepEqual(Object.keys(row).sort(),['intake','missing','observation','source','status'])
      assert.deepEqual(row.intake,{intakeOn:times.day,allowed:'unknown',validThrough:null})
      assert.deepEqual(row.observation,{result:'missing',expenses:null,humanSeconds:null})
      assert.deepEqual(row.missing,['evaluationIds','intakePermission','validThrough','ratings',
        'contactOutcome','bookedJpy','costJpy','expenses','humanSeconds'])
      assert.equal(row.status,'hold')
      const forged={...target,humanSeconds:0,expenses:[],result:'lost'}
      assert.deepEqual(await readCrmFields(db,sales,forged),row)
    })

    await t.test('営業窓口の接続・審査担当・相談版を固定し、別人や別版に確認結果を渡さない',async()=>{
      const assignment={...example,ref:lead}
      assert.throws(()=>crmDraftReader({actor:reviewer,db},target,assignment,{growth}),CrmReadError)
      assert.throws(()=>crmDraftReader({actor:sales,db},target,{...assignment,evidenceVersion:2},{growth}),CrmReadError)
      const guard=crmDraftReader({actor:sales,db},target,assignment,{growth})
      await assert.rejects(guard.growth({...reviewer,actorId:id(991)},lead),CrmReadError)
      await assert.rejects(guard.growth(sales,{...lead,version:lead.version+1}),CrmReadError)
      assert.equal(await guard.growth(reviewer,lead),'allowed')
    })

    // Only metadata leaves #9. Check it before rollback so a write during a rejected
    // review or handoff cannot be masked by restoring the fixture.
    const sourceMark=()=>one(`
      select q.version,q.owner_id,q.case_count,q.won,(ev.data->>'revision')::integer as revision,
             ev.data#>>'{history,0,at}' as recorded,ev.data->>'decision' as permission
        from sales_lead_queue q cross join lateral phase1_lead_evidence(q.id,q.client_id,null,null) ev(data)
       where q.id=$1 and q.client_id=$2`,[lead.leadId,lead.clientId])
    // The queue receipt and planner are synthetic. #9 and the existing review/release code run.
    const changes=['停止','許諾不明','担当移管','許諾版更新','取得失敗'] as const
    for(const [stage,change] of [
      ['対照','変更なし'] as const,
      ...changes.map(c=>['審査前',c] as const),
      ...changes.map(c=>['引渡し前',c] as const),
    ])
        await t.test(stage==='対照'?'変更なしでは独立審査後に同じ相談の参照だけを返す':
          stage+'の'+change+'で保留し、復旧しても旧稿の引渡しは0件',async()=>{
          const before=await read()
          const request={...event,lead,sourceId:lead.leadId,revision:lead.version}
          const {source:queue,engine}=exercise()
          queue.record={...example,ref:lead,ownerId:before.source.owner,
            evidence:consent,evidenceVersion:before.source.evidenceVersion}
          queue.lease={...queue.lease!,...jobFor(request,sales)}
          let offline=false,reads=0,checks=0,delivered=0
          const connection={
            async query<T>(sql:string,values:(string|number)[]){
              reads++
              if(offline)throw Error('合成の読取中断')
              return db.query<T>(sql,values)
            },
          }
          const guard=crmDraftReader({actor:sales,db:connection},target,queue.record,{
            growth:(scope,ref)=>{checks++;return growth(scope,ref)},
          })
          const flow=new SalesFlow(engine,{
            ...guard,current:()=>queue.current(),now:()=>queue.now(),lookup:job=>queue.lookup(job),
            authorizationStamp,archive:null,
          },mockPlanner)
          const draft=await flow.prepare(request,sales)
          queue.complete()
          const review=()=>flow.review(reviewer,draft.requestId,accepted)
          const release=async()=>{await flow.handoff(sales,draft.requestId);delivered++}
          if(stage==='対照'){
            const mark=await sourceMark()
            const atReview=[checks,reads]
            assert.equal((await review()).decision,'recommend')
            assert.ok(checks>atReview[0]&&reads>atReview[1])
            const atRelease=[checks,reads]
            const ref=await flow.handoff(sales,draft.requestId)
            assert.deepEqual(ref,lead)
            assert.ok(checks>atRelease[0]&&reads>atRelease[1])
            assert.equal(flow.reviews.length,1)
            assert.deepEqual(await sourceMark(),mark)
            assert.deepEqual(await read(),before)
            return
          }
          if(stage==='引渡し前')assert.equal((await review()).decision,'recommend')
          const history=structuredClone(flow.reviews)
          const plan=structuredClone(draft)
          const priorChecks=checks,priorReads=reads
          await db.exec('begin')
          try {
            if(change==='担当移管')
              await save({...follow,action:'follow',lead_id:lead.leadId,version:String(lead.version),
                owner_id:reviewer.actorId,note:'合成の担当交替'},id(990))
            else if(change==='取得失敗')offline=true
            else await record(lead,1,{...consent,stopped:change==='停止',
              consent:change==='許諾不明'?'unknown':'granted'})

            const permission=change==='停止'||change==='許諾不明'
            const reason=change==='取得失敗'?'unavailable':'mismatch'
            const mark=await sourceMark()
            const attempt=stage==='審査前'?review():release()
            if(permission)await assert.rejects(attempt,/連絡を保留/)
            else await assert.rejects(attempt,error=>error instanceof CrmReadError && error.reason===reason)
            assert.equal(checks,priorChecks+1)
            assert.equal(reads,priorReads+(permission?0:1))
            if(stage==='審査前')await assert.rejects(release(),/独立審査/)
            assert.deepEqual(await sourceMark(),mark)
          } finally {
            offline=false
            await db.exec('rollback')
          }
          assert.deepEqual(await read(),before)
          if(stage==='審査前')await assert.rejects(review(),/保留/)
          await assert.rejects(release(),/独立審査|保留/)
          assert.deepEqual(flow.reviews,history)
          assert.deepEqual(draft,plan)
          assert.equal(delivered,0)
        })

    await t.test('取得日は変えず、根拠の記録時刻が受付前・未来なら現在の許可があっても保留',async()=>{
      const now=(await read()).source.recordedAt
      const next={...target,evidenceVersion:target.evidenceVersion+1}
      for(const recorded of [times.before,'2099-01-01T00:00:00Z',now]){
        await withTimes({recorded},async()=>{
          const check=await one<{current:boolean;matches:boolean;acquired:boolean}>(`
            select (v->>'revision')::integer=$3 and v->>'decision'='allowed' as current,
                   (v#>>'{history,0,at}')::timestamptz=$4::timestamptz as matches,
                   v#>>'{history,0,data,acquired_on}'=$5 as acquired
              from phase1_lead_evidence($1,$2,null,null) as evidence(v)`,
            [lead.leadId,lead.clientId,next.evidenceVersion,recorded,consent.acquired_on])
          assert.deepEqual(check,{current:true,matches:true,acquired:true})
          const result=readCrmFields(db,sales,next)
          if(recorded===now)assert.equal((await result).source.recordedAt,now)
          else await assert.rejects(result,denied)
        })
      }
      assert.equal((await read()).source.recordedAt,now)
    })

    await t.test('初版が直近10件から外れても、過去の取得日を受付時点の許可や期限に使わない',async()=>{
      const first=target
      for(let revision=1;revision<=10;revision++){
        const update={...consent,acquired_on:times.day,basis:'合成の利用目的の再確認 '+(revision+1)}
        target={...target,evidenceVersion:await record(lead,revision,update)}
        assert.equal(target.evidenceVersion,revision+1)
      }
      assert.deepEqual(await evidenceTiming(),[
        {count:10,latest:11,oldest:2,first:1,acquiredEarlier:true,recordedLater:true}])
      const row=await read()
      assert.equal(row.source.permission,'allowed')
      assert.equal(row.source.evidenceVersion,11)
      await assert.rejects(readCrmFields(db,sales,first),denied)
      await assert.rejects(readCrmFields(db,sales,{...target,evidenceVersion:12}),denied)
      assert.deepEqual(row.intake,{intakeOn:times.day,allowed:'unknown',validThrough:null})
      assert.equal(row.status,'hold')
    })

    await t.test('許可があっても担当移管で旧担当と旧版は失効し、受付担当と現在担当は別に残る',async()=>{
      await db.exec('begin')
      try {
        const change=await save({...follow,action:'follow',lead_id:lead.leadId,version:String(lead.version),
          owner_id:reviewer.actorId,note:'同一相談を移管して現行版を確認'},id(975))
        const next={...target,lead:{...lead,version:change.version}}
        await assert.rejects(read(),denied)
        await assert.rejects(readCrmFields(db,sales,next),denied)
        await session(reviewer.actorId)
        await assert.rejects(readCrmFields(db,reviewer,target),denied)
        const {source,status}=await readCrmFields(db,reviewer,next)
        assert.equal(source.intakeOwner,sales.actorId)
        assert.equal(source.owner,reviewer.actorId)
        assert.equal(source.evidenceVersion,target.evidenceVersion)
        assert.equal(status,'hold')
      } finally { await db.exec('rollback') }
    })

    await t.test('役割の自称、別のログイン、担当外の管理者は拒否',async()=>{
      await assert.rejects(readCrmFields(db,{...sales,role:'admin'},target),denied)
      await session(reviewer.actorId)
      try {
        await assert.rejects(read(),denied)
        await assert.rejects(readCrmFields(db,reviewer,target),denied)
        assert.deepEqual(await evidenceTiming(),[])
      } finally { await session(sales.actorId) }
    })

    await t.test('別の案件・受付・法人・相談・連絡先と旧版は照合できない',async()=>{
      for(const other of [{...target,dealId:id(981)},{...target,requestId:id(982)},
        ...[{clientId:id(983)},{leadId:id(984)},{contactId:id(985)},{version:started.version}]
          .map(change=>({...target,lead:{...lead,...change}}))])
        await assert.rejects(readCrmFields(db,sales,other),denied)
    })

    const abnormal=['2099-01-01T00:00:00Z','-infinity','infinity']
    await t.test('合意前でも受付時刻が未来または不定なら保留',async()=>{
      for(const opened of abnormal)await refuse({opened})
    })
    await t.test('新規作成・紐付け・操作の時刻が未来、不定、欠落なら保留',async()=>{
      await refuse({created:null})
      for(const time of abnormal){
        await refuse({created:time})
        await refuse({linked:time})
        await refuse({event:time})
      }
    })
    await t.test('受付より前の新規作成や紐付け、操作の記録と異なる紐付けは保留',async()=>{
      await refuse({opened:times.after})
      await refuse({created:times.before})
      await refuse({linked:times.before,event:times.before})
      await refuse({linked:times.after})
    })

    await t.test('合意後も見込額と獲得費だけでは売上・原価・追加費用・人手を確定できない',async()=>{
      // Seed the surrounding agreement fixture only. Read it back as the assigned salesperson.
      await db.exec('reset role')
      let day:string
      try {
        const inserted=await one<{day:string}>(`insert into order_agreements (id,deal_id,status,agreed_at,seq)
          values ($1,$2,'agreed',clock_timestamp(),1)
          returning (agreed_at at time zone 'Asia/Tokyo')::date::text as day`,[agreementId,target.dealId])
        day=inserted.day
      } finally { await db.exec('set role authenticated') }
      const row=await read()
      assert.equal(row.source.agreementId,agreementId)
      assert.equal(row.source.seq,1)
      assert.deepEqual(row.observation,{result:{wonOn:day,bookedJpy:null,costJpy:null},expenses:null,humanSeconds:null})
      assert.deepEqual(row.missing,['evaluationIds','intakePermission','validThrough','ratings',
        'bookedJpy','costJpy','expenses','humanSeconds'])
      assert.equal(row.status,'hold')
    })

    await t.test('同一法人の受注済み案件を後から紐付けても新規営業の成約に含めない',async()=>{
      const baseline=await read()
      assert.equal(baseline.source.agreementId,agreementId)
      // Equal timestamps isolate the operation type from the chronological guard.
      for(const priorOrder of ['earlier','same-time'] as const){
        await withTimes({priorOrder},async()=>{
          const link=await save({action:'link',lead_id:lead.leadId,version:String(lead.version),
            client_id:lead.clientId,deal_id:priorDeal,channel:'assisted'},id(980))
          assert.equal(link.deal_id,priorDeal)
          const current={...target,lead:{...lead,version:link.version}}
          const verified=await one<{earlier:boolean}>(`
            select a.agreed_at<c.linked_at as earlier
              from sales_lead_cases c join sales_lead_events e on e.deal_id=c.deal_id and e.lead_id=c.lead_id
              join deals d on d.id=c.deal_id and d.client_id=$3 and d.contact_id=$4
              join order_agreements a on a.deal_id=d.id and a.status='agreed' and a.id=$5
             where c.lead_id=$1 and c.deal_id=$2 and c.agreed and not c.missing_evidence
               and e.action='link' and e.version=$6 and e.created_at=c.linked_at
               and d.created_at<=a.agreed_at and a.agreed_at<=c.linked_at`,
            [lead.leadId,priorDeal,lead.clientId,lead.contactId,priorAgreement,link.version])
          assert.equal(verified.earlier,priorOrder==='earlier')
          assert.equal(await growth(sales,current.lead),'allowed')
          const fresh=await readCrmFields(db,sales,current)
          assert.deepEqual(fresh,{...baseline,source:{...baseline.source,version:link.version}})
          await assert.rejects(readCrmFields(db,sales,{...current,dealId:priorDeal}),denied)
        })
        assert.deepEqual(await read(),baseline)
      }
    })

    await t.test('受付の1マイクロ秒前の合意は拒否',async()=>{
      await refuse({agreed:times.before})
    })
    await t.test('受付と合意だけを過去に戻しても新規案件の作成前なら拒否',async()=>{
      await refuse({opened:times.before,agreed:times.before})
      await refuse({opened:times.before,created:times.before,agreed:times.before})
    })
    await t.test('読取時点より未来の合意は拒否',async()=>{
      await refuse({agreed:'2099-01-01T00:00:00Z'})
    })
    await t.test('合意済みでも合意時刻が欠落または不定なら保留',async()=>{
      for(const agreed of [null,'infinity','-infinity'])await refuse({agreed})
    })
    await t.test('受付・作成・紐付けと同時または1マイクロ秒後の合意は日本日付で返す',async()=>{
      for(const agreed of [times.at,times.after])
        await withTimes({agreed},async()=>{
          const row=await read()
          assert.equal(row.intake.intakeOn,times.day)
          assert.deepEqual(row.observation.result,{wonOn:times.day,bookedJpy:null,costJpy:null})
          assert.equal(row.status,'hold')
        })
    })

    // Synthetic projections of #9's current totals for the same case, not another ledger.
    const {dealId}=target
    const costs={complete:'yes',actual:'2330',additional:'300',storage:'90'} as const
    const totals={revision:6,minutes:30,complete:true,legacy:false,readOnly:false,costs}
    const expected={dealId,revision:totals.revision}
    const unknown={status:'hold',minutes:null,actualJpy:null,includedAdditionalJpy:null,
      includedStorageJpy:null,humanSeconds:null,expenses:null,costJpy:null}

    await t.test('業務側の訂正後の分数だけを使い、0分への訂正や欠測を介入なしとしない',()=>{
      // A correction to zero removes the work from SUM, leaving null if no other work remains.
      for(const [revision,minutes] of [[1,22],[2,18],[3,null]] as const){
        const ledger={...totals,revision,minutes,complete:false,costs:null}
        assert.deepEqual(summarizeCaseOperations({dealId,revision},{dealId,ledger}),{...unknown,minutes})
      }
      assert.deepEqual(summarizeCaseOperations(expected,{dealId,ledger:{...totals,minutes:0}}),unknown)
    })

    await t.test('保管料は追加費用の内数、追加費用は実費の内数。営業の原価・費用・秒数は不明',async()=>{
      for(const [additional,storage] of [[300,90],[0,0]]){
        const ledger={...totals,costs:{...costs,additional:String(additional),storage:String(storage)}}
        assert.deepEqual(summarizeCaseOperations(expected,{dealId,ledger}),
          {...unknown,minutes:30,actualJpy:2330,includedAdditionalJpy:additional,includedStorageJpy:storage})
      }
      const crm=await read()
      assert.equal(crm.status,'hold')
      assert.ok(typeof crm.observation.result==='object')
      assert.equal(crm.observation.result.costJpy,null)
      assert.equal(crm.observation.expenses,null)
      assert.equal(crm.observation.humanSeconds,null)
    })

    await t.test('別案件・旧版・記録なしでは業務集計を返さない',()=>{
      assert.deepEqual(summarizeCaseOperations(expected,null),unknown)
      assert.deepEqual(summarizeCaseOperations(expected,{dealId:id(981),ledger:totals}),unknown)
      for(const change of [{revision:5},{revision:7},{readOnly:true},{minutes:null}])
        assert.deepEqual(summarizeCaseOperations(expected,{dealId,ledger:{...totals,...change}}),unknown)
    })

    await t.test('訂正後の再確認待ち、旧方式、費用の欠測・内数矛盾なら分数だけ',()=>{
      const work={...unknown,minutes:30}
      for(const change of [{complete:false},{legacy:true},{costs:null}])
        assert.deepEqual(summarizeCaseOperations(expected,{dealId,ledger:{...totals,...change}}),work)
      for(const missing of [{complete:'no' as const},{actual:null},{additional:null},{storage:null},
        {actual:'-1'},{additional:'0.5'},{storage:'301'},{additional:'2331'}]){
        const ledger={...totals,costs:{...costs,...missing}}
        assert.deepEqual(summarizeCaseOperations(expected,{dealId,ledger}),work)
      }
    })

    await t.test('同じ法人の別連絡先で停止し、そちらで解除しても元の案件の旧許諾は復活しない',async()=>{
      // Observe the real SQL result to distinguish a change of permission from a missing case.
      const observed:object[]=[]
      const reader={
        async query<T>(sql:string,values:(string|number)[]){
          const result=await db.query<T>(sql,values)
          assert.equal(result.rows.length,1)
          const row=result.rows[0]
          assert.ok(row && typeof row==='object')
          observed.push(row)
          return result
        },
      }
      const original=()=>readCrmFields(reader,sales,target)
      // #9 saves all company contact keys on stop. Omit the recipient on this separate
      // suppression check so that only the company can match the other lead.
      const companyOnly=async()=>(await one<{decision:string}>(
        'select phase1_lead_growth($1,$2,null) as decision',[lead.leadId,lead.clientId])).decision
      const control=await original()
      assert.equal(control.source.permission,'allowed')
      assert.equal(control.source.agreementId,agreementId)
      await db.exec('begin')
      try {
        const openedElsewhere=await save({action:'open',client_id:account.clientId,company_name:account.name,
          source:'sales',title:'別の窓口で受けた営業案内の停止相談',...follow},id(977))
        assert.notEqual(openedElsewhere.lead_id,lead.leadId)
        assert.equal(openedElsewhere.deal_id,null)
        const recipient=await one<{id:string}>(`
          insert into client_contacts(client_id,name,email,is_primary)
          values($1,'合成の別窓口','other-desk@example.invalid',false) returning id`,[account.clientId])
        const {tag}=await one<{tag:string}>(`
          select c->>'tag' as tag
            from jsonb_array_elements(phase1_lead_evidence($1,$2,null,null)->'contacts') c
            join client_contacts b on b.id=(c->>'id')::uuid and b.client_id=$2
            join client_contacts a on a.id=$3 and a.client_id=b.client_id
           where b.id=$4 and b.id<>a.id and a.phone is null and b.phone is null
             and nullif(lower(btrim(a.email)),'')<>nullif(lower(btrim(b.email)),'')`,
          [openedElsewhere.lead_id,account.clientId,lead.contactId,recipient.id])
        assert.notEqual(tag,consent.contact_tag)
        const other={...lead,leadId:openedElsewhere.lead_id,version:openedElsewhere.version,contactId:recipient.id}
        const otherConsent={...consent,contact_id:recipient.id,contact_tag:tag}
        assert.equal(await companyOnly(),'unknown')
        assert.deepEqual(await read(),control)
        assert.equal(await record(other,0,{...otherConsent,stopped:true}),1)
        assert.equal(await companyOnly(),'stopped')
        await assert.rejects(original(),denied)
        assert.equal(await record(other,1,{...otherConsent,resume_reason:'別の相談に対する再許諾を確認（合成）'}),2)
        assert.equal(await companyOnly(),'unknown')
        assert.equal(await growth(sales,other),'allowed')
        await assert.rejects(original(),denied)
      } finally { await db.exec('rollback') }
      assert.deepEqual(await original(),control)
      const [first]=observed
      assert.deepEqual(observed,[first,{...first,permission:'stopped'},{...first,permission:'unknown'},first])
    })

    await t.test('同一案件のまま停止したら以降の読取は拒否',async()=>{
      const prior=target
      target={...target,evidenceVersion:await record(lead,11,{...consent,stopped:true})}
      assert.equal(target.evidenceVersion,12)
      assert.equal(await growth(sales,lead),'stopped')
      await assert.rejects(readCrmFields(db,sales,prior),denied)
      await assert.rejects(read(),denied)
      assert.deepEqual(await evidenceTiming(),[])
    })
    await t.test('停止後に担当が替わっても新版の利用を旧担当・新担当とも拒否',async()=>{
      const changed=await save({...follow,action:'follow',owner_id:reviewer.actorId,
        lead_id:lead.leadId,version:String(lead.version),note:'担当を引き継ぎ、停止を維持する'},id(974))
      assert.equal(changed.version,lead.version+1)
      const next={...target,lead:{...lead,version:changed.version}}
      assert.equal(await growth(reviewer,next.lead),'stopped')
      await assert.rejects(readCrmFields(db,sales,next),denied)
      await session(reviewer.actorId)
      try {
        await one('select id from sales_lead_queue where id=$1 and version=$2 and owner_id=auth.uid()',
          [lead.leadId,changed.version])
        await assert.rejects(readCrmFields(db,reviewer,next),denied)
      } finally { await session(sales.actorId) }
    })
  } finally { await db.close() }
})
