// Invoked only inside the existing --sales-assigned disposable exercise.
// The three logins come from local Auth. The separate private connection
// stays with the same CRM owner throughout, including the review transaction.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { StaffScope } from '../../src/lib/contracts/work'
import type { Evidence } from '../../src/lib/leads/evidence'
import { stableRecord } from '../../src/lib/growth/archive'
import { databaseTime, salesClock } from '../../src/lib/growth/clock'
import { createCaseCreativeHandoff } from '../../src/lib/growth/creative-handoff'
import { connectCreativeCase, type CreativeHost } from '../../src/lib/growth/creative-storage'
import { assignedProjectFrom, readCrmFields } from '../../src/lib/growth/crm'
import { AgentExercise } from '../../src/lib/growth/engine'
import type { SalesSource } from '../../src/lib/growth/sales'
import type { openCrmDraft } from './growth-crm-save'
import { accepted, director, mockPlanner, pilot, reviewer } from './growth'
import { pair } from './growth-creative'
import { paperCup, sales } from './standard-cup'

type Identify=NonNullable<Parameters<typeof createCaseCreativeHandoff>[1]>
type Sample=Awaited<ReturnType<typeof openCrmDraft>>

async function signedIn(identify:Identify,expected:StaffScope):Promise<StaffScope>{
  const staff=await identify()
  assert.ok(staff&&staff.actor===expected.actorId)
  const profile=await staff.db.from('profiles').select('role').eq('id',staff.actor).single()
  assert.ok(!profile.error&&profile.data?.role===expected.role)
  return {actorId:staff.actor,role:profile.data.role}
}

export async function exerciseCreativeCase(db:CreativeHost['db'],sample:Sample,
  writerLogin:Identify,reviewLogin:Identify,directorLogin:Identify){
  const start=await databaseTime(db)
  const {left,right,choice}=await pair(start)
  const target=structuredClone(sample.target)
  const {dealId,lead,evidenceVersion}=target
  const assignment={ownerId:sales.actorId,reviewerId:reviewer.actorId,target,requestId:sample.event.eventId}
  const campaignId=randomUUID(),requestId=randomUUID(),permitId=randomUUID()
  const event={...sample.event,eventId:requestId,occurredAt:new Date(start).toISOString()}
  assert.deepEqual(event.lead,lead)
  assert.equal(lead.clientId,left.receipt.ref.clientId)
  assert.equal(new Set([sales.actorId,reviewer.actorId,director.actorId]).size,3)
  const invalidated=new AbortController().signal
  const plan={campaignId,revision:1,dealId,directorId:director.actorId,medium:'web',
    selectedRequestId:choice.baseline,permitId,permitRevision:1,invalidated}
  const permit={id:permitId,revision:1,assignment:'marketing',decision:'allowed',medium:plan.medium,
    sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,use:choice.use,
    brandVersion:choice.brandVersion,validUntil:choice.validUntil,dealId,intakeId:target.requestId,
    clientId:lead.clientId,contactId:lead.contactId,leadId:lead.leadId,evidenceVersion,
    authorizationRevision:left.live.record.authorizationRevision,invalidated} as const

  function connection(identify:Identify,expected:StaffScope){
    const host:CreativeHost={db,planning:{
      async plan(_,actor,deal,id){
        assert.deepEqual(actor,expected)
        return deal===dealId&&id===campaignId?plan:null
      },
      async permit(_,actor,id){
        assert.deepEqual(actor,expected)
        return id===permitId?permit:null
      },
    },async resolveRecovery(tx){
      const operator=await signedIn(identify,expected)
      if(operator.actorId!==reviewer.actorId)return null
      const {rows}=await tx.query<{id:string;attempts:0|1}>(`
        select id::text,attempts from bao_jobs.work
        where auth.uid()=owner_id and owner_id=$1 and kind='draft'
          and request_id=$2 and source_id=$3 and revision=$4 limit 2`,
        [sales.actorId,requestId,campaignId,event.revision])
      if(rows.length!==1)return null
      return {operator,revoked:invalidated,stopped:false,jobId:rows[0].id,
        campaignId,campaignRevision:1,rootId:requestId,requestId,revision:event.revision,
        writerId:sales.actorId,reviewerId:reviewer.actorId,directorId:director.actorId,attempt:rows[0].attempts}
    },async resolve(tx,lock){
      const actor=await signedIn(identify,expected)
      const owner=await signedIn(writerLogin,sales)
      if(lock){
        const pinned=await tx.query<{id:string}>('select bao_evidence.pin_sales_scope($1::jsonb) as id',[assignment])
        assert.deepEqual(pinned.rows,[{id:assignment.requestId}])
      }
      // Check the actual assignment and permission edition. A template,
      // an old sales draft or another admin login cannot stand in for them.
      const {rows}=await tx.query<{evidence:Evidence}>(`
        select ev.data#>'{history,0,data}' as evidence
        ${assignedProjectFrom}
        join bao_spec.commands k on k.deal_id=d.id and k.action='sales.assignment'
          and k.id=$3 and k.payload=$4::jsonb and k.result->>'registeredAt' is not null
          and k.result->>'revokedAt' is null
        join public.profiles r on r.id=k.actor and r.id=$5 and r.role='admin'
        join public.profiles m on m.id=$6 and m.role='admin'
        cross join lateral public.phase1_lead_evidence(l.id,l.client_id,null,null) ev(data)
        where l.id=$7 and l.version=$8 and d.client_id=$9 and d.contact_id=$10 and o.request_id=$11
          and (ev.data->>'revision')::integer=$12 and (ev.data#>>'{history,0,revision}')::integer=$12
          and ev.data->>'decision'='allowed'
        limit 2 ${lock?'for share of k,p,r,m nowait':''}`,
        [dealId,owner.actorId,assignment.requestId,assignment,reviewer.actorId,director.actorId,
          lead.leadId,lead.version,lead.clientId,lead.contactId,target.requestId,evidenceVersion])
      assert.ok(rows.length===1&&stableRecord(rows[0].evidence)===stableRecord(sample.evidence))
      const crm=await readCrmFields(tx,owner,target)
      const record={...left.live.record,ownerId:owner.actorId,reviewerId:reviewer.actorId,
        ref:lead,evidence:rows[0].evidence,evidenceVersion}
      const clock=salesClock(tx)
      await clock.clock.read()
      const source:SalesSource={campaignId,...clock,archive:null,
        async lookup(){throw Error('制作受付の専用照会が必要です')},
        authorizationStamp:()=>[assignment.requestId,evidenceVersion,crm.source.recordedAt,permitId].join('|'),
        async current(){return structuredClone({record,product:paperCup})},
        async growth(scope,ref){
          assert.deepEqual(ref,lead)
          if(scope.actorId===owner.actorId)assert.deepEqual(scope,owner)
          else {
            assert.deepEqual(scope,reviewer)
            assert.deepEqual(scope,actor)
          }
          const latest=await readCrmFields(tx,owner,target)
          assert.deepEqual(latest.source,crm.source)
          await clock.clock.read()
          return latest.source.permission
        }}
      const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,
        baseline:left.receipt,trial:right.receipt,choice,
        original:{...left.original,source:{...left.original.source,now:clock.now}}}
      return {actor,writerId:owner.actorId,reviewerId:reviewer.actorId,campaign,
        scope:{campaignId,target,event,source,invalidated},policy:pilot}
    }}
    return connectCreativeCase(host)
  }

  const writer=()=>connection(writerLogin,sales)
  const manager=()=>createCaseCreativeHandoff(connection(directorLogin,director).store,directorLogin)
  const author=()=>createCaseCreativeHandoff(writer().store,writerLogin)
  assert.equal(await writer().register(),'registered')
  assert.equal(await writer().register(),'existing')
  const brief=await manager().open(dealId)
  assert.ok(brief.state==='selected'&&brief.action==='brief'&&brief.version&&brief.medium==='web')
  assert.equal((await manager().save(dealId,brief.version,{action:'brief'})).state,'saved')

  const engine=new AgentExercise(pilot),retry=new AgentExercise(pilot)
  assert.equal(await writer().produce(engine,mockPlanner),'recorded')
  assert.equal(await writer().produce(retry,mockPlanner),'lookup')
  assert.deepEqual([engine.history.length,engine.units,retry.history.length,retry.units],[1,2,0,0])
  const submission=await author().open(dealId)
  assert.ok(submission.state==='briefed'&&submission.action==='submit'&&submission.version)
  assert.equal((await author().save(dealId,submission.version,{action:'submit'})).state,'saved')
  const submitted=await author().open(dealId)
  assert.ok(submitted.state==='submitted'&&submitted.action===null&&!('text' in submitted))

  // Lose only the acknowledgement. Observe the committed adoption with
  // new stores and independent logins, without submitting a second decision.
  const store=connection(reviewLogin,reviewer).store
  let committed=0
  const review=createCaseCreativeHandoff({...store,async commit(...args){
    const saved=await store.commit(...args)
    assert.equal(saved.stage,'adopted')
    committed++
    throw Error('模擬応答喪失')
  }},reviewLogin)
  const pending=await review.open(dealId)
  assert.ok(pending.state==='submitted'&&pending.action==='review'&&pending.version&&pending.text)
  const answer=await review.save(dealId,pending.version,{action:'adopt',review:accepted})
  assert.deepEqual([answer.state,committed,'text' in answer],['unconfirmed',1,false])
  const checked=await writer().lookup()
  assert.deepEqual([checked.requestId,checked.stage,checked.status,checked.attempt,checked.units],
    [requestId,'adopted','done',1,2])
  const independent=createCaseCreativeHandoff(connection(reviewLogin,reviewer).store,reviewLogin)
  for(const desk of [author(),independent,manager()]){
    const view=await desk.open(dealId)
    assert.ok(view.state==='adopted'&&view.action===null&&view.adoptedRevision===lead.version&&view.history)
    assert.ok(!('text' in view)&&!view.canContact&&!view.canPublish&&!view.canOrder&&!view.canSpend)
    assert.deepEqual(view.history.map(step=>[step.role,step.stage,step.revision]),[
      ['director','briefed',null],['writer','submitted',lead.version],['reviewer','adopted',lead.version]])
  }
  assert.deepEqual(await writer().lookup(),checked)
  assert.deepEqual(await connection(reviewLogin,reviewer).lookupRecovery(),
    {requestId,revision:event.revision,attempt:1,status:'done'})
  const {rows}=await db.query(`select request_id,source_id,attempts,status,result_id,
    creative_archive is not null as creative,sales_archive is not null as sales
    from bao_jobs.work where kind='draft' and owner_id=auth.uid() and revision=$1
    and (source_id in ($2,$3) or request_id in ($4,$5)) order by creative`,
    [lead.version,lead.leadId,campaignId,assignment.requestId,requestId])
  assert.deepEqual(rows,[{request_id:assignment.requestId,source_id:lead.leadId,attempts:1,status:'done',
    result_id:assignment.requestId,creative:false,sales:true},
    {request_id:requestId,source_id:campaignId,attempts:1,status:'done',result_id:requestId,creative:true,sales:false}])
  return requestId
}
