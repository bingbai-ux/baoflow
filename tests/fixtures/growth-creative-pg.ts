// Invoked only inside the existing --sales-assigned disposable exercise.
// The three logins come from local Auth. The separate private connection
// stays with the same CRM owner throughout, including the review transaction.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { StaffScope } from '../../src/lib/contracts/work'
import { databaseTime } from '../../src/lib/growth/clock'
import { createCaseCreativeHandoff } from '../../src/lib/growth/creative-handoff'
import { connectAssignedCreative, type AssignedCreative } from '../../src/lib/growth/creative-owner'
import { AgentExercise } from '../../src/lib/growth/engine'
import type { openCrmDraft } from './growth-crm-save'
import { accepted, director, mockPlanner, pilot, reviewer } from './growth'
import { pair } from './growth-creative'
import { paperCup, sales } from './standard-cup'

type Identify=NonNullable<Parameters<typeof createCaseCreativeHandoff>[1]>
type Sample=Awaited<ReturnType<typeof openCrmDraft>>

export async function exerciseCreativeCase(db:AssignedCreative['db'],sample:Sample,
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
  const stop=new AbortController(),revoked=new AbortController()
  const invalidated=stop.signal
  let product=paperCup
  const plan={campaignId,revision:1,dealId,directorId:director.actorId,medium:'web',
    selectedRequestId:choice.baseline,permitId,permitRevision:1,invalidated}
  const permit={id:permitId,revision:1,assignment:'marketing',decision:'allowed',medium:plan.medium,
    sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,use:choice.use,
    brandVersion:choice.brandVersion,validUntil:choice.validUntil,dealId,intakeId:target.requestId,
    clientId:lead.clientId,contactId:lead.contactId,leadId:lead.leadId,evidenceVersion,
    authorizationRevision:left.live.record.authorizationRevision,invalidated} as const

  function connection(identify:Identify,expected:StaffScope){
    const host:AssignedCreative={db,writer:writerLogin,planning:{
      async plan(_,actor,deal,id){
        assert.deepEqual(actor,expected)
        return deal===dealId&&id===campaignId?plan:null
      },
      async permit(_,actor,id){
        assert.deepEqual(actor,expected)
        return id===permitId?permit:null
      },
    },async duty(tx,operator,selected){
      if(operator.actorId!==reviewer.actorId||selected!==dealId)return null
      const {rows}=await tx.query<{id:string;attempts:0|1}>(`
        select id::text,attempts from bao_jobs.work
        where auth.uid()=owner_id and owner_id=$1 and kind='draft'
          and request_id=$2 and source_id=$3 and revision=$4 limit 2`,
        [sales.actorId,requestId,campaignId,event.revision])
      if(rows.length!==1)return null
      return {dealId,revoked:revoked.signal,stopped:invalidated.aborted,jobId:rows[0].id,
        campaignId,campaignRevision:1,rootId:requestId,requestId,revision:event.revision,
        writerId:sales.actorId,reviewerId:reviewer.actorId,directorId:director.actorId,attempt:rows[0].attempts}
    },async current(_,actor,selected){
      // The campaign, catalog and marketing grant remain synthetic. Actor,
      // assignment, contact evidence and its revision come from the service.
      assert.deepEqual(actor,expected)
      assert.equal(selected,dealId)
      const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,
        baseline:left.receipt,trial:right.receipt,choice,original:left.original}
      const {evidence,...sampleRecord}=left.live.record
      assert.ok(evidence)
      const record={...sampleRecord,ownerId:sales.actorId,reviewerId:reviewer.actorId,ref:lead,evidenceVersion}
      return {campaign,event,assignment,record,product,policy:pilot,invalidated}
    }}
    return connectAssignedCreative(host,dealId,identify)
  }

  const writer=()=>connection(writerLogin,sales)
  const manager=()=>connection(directorLogin,director).desk
  const author=()=>writer().desk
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
  const independent=connection(reviewLogin,reviewer).desk
  for(const desk of [author(),independent,manager()]){
    const view=await desk.open(dealId)
    assert.ok(view.state==='adopted'&&view.action===null&&view.adoptedRevision===lead.version&&view.history)
    assert.ok(!('text' in view)&&!view.canContact&&!view.canPublish&&!view.canOrder&&!view.canSpend)
    assert.deepEqual(view.history.map(step=>[step.role,step.stage,step.revision]),[
      ['director','briefed',null],['writer','submitted',lead.version],['reviewer','adopted',lead.version]])
  }
  assert.deepEqual(await writer().lookup(),checked)
  // An identical SKU and revision cannot conceal a changed specification.
  product={...paperCup,specification:{...paperCup.specification,
    fields:{...paperCup.specification.fields,capacity:240}}}
  await assert.rejects(writer().lookup(),/元依頼/)
  assert.equal((await author().open(dealId)).state,'hold')
  stop.abort()
  assert.equal((await independent.open(dealId)).state,'hold')
  await assert.rejects(writer().lookup())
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
  revoked.abort()
  await assert.rejects(connection(reviewLogin,reviewer).lookupRecovery())
  return requestId
}
