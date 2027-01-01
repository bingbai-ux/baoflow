// Invoked only inside the --sales-assigned or --creative-revision disposable exercise.
// The three logins come from local Auth. The separate private connection
// stays with the same CRM owner throughout, including the review transaction.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { StaffScope } from '../../src/lib/contracts/work'
import { databaseTime } from '../../src/lib/growth/clock'
import { createCaseCreativeHandoff } from '../../src/lib/growth/creative-handoff'
import { connectAssignedCreative, type AssignedCreative } from '../../src/lib/growth/creative-owner'
import { bindCreativeRecovery } from '../../src/lib/growth/creative-recovery'
import { assignedCrmTarget } from '../../src/lib/growth/crm-account'
import { AgentExercise } from '../../src/lib/growth/engine'
import type { DraftAssignment } from '../../src/lib/growth/job-store'
import type { openCrmDraft } from './growth-crm-save'
import type { ExerciseDB } from './growth-archive'
import { verifyAdoptedOutcome } from './growth-outcome-pg'
import { accepted, director, mockPlanner, pilot, reviewer } from './growth'
import { pair } from './growth-creative'
import { paperCup, sales } from './standard-cup'

type Identify=NonNullable<Parameters<typeof createCaseCreativeHandoff>[1]>
type Sample=Awaited<ReturnType<typeof openCrmDraft>>

export async function exerciseCreativeCase(db:ExerciseDB,sample:Sample,
  writerLogin:Identify,reviewLogin:Identify,directorLogin:Identify,revise=false){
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
  const appointmentId=randomUUID(),appointmentRevision=1
  const invalidated=stop.signal
  let product=paperCup
  const plan={campaignId,revision:1,dealId,directorId:director.actorId,medium:'web',
    selectedRequestId:choice.baseline,permitId,permitRevision:1,invalidated}
  const permit={id:permitId,revision:1,assignment:'marketing',decision:'allowed',medium:plan.medium,
    sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,use:choice.use,
    brandVersion:choice.brandVersion,validUntil:choice.validUntil,dealId,intakeId:target.requestId,
    clientId:lead.clientId,contactId:lead.contactId,leadId:lead.leadId,evidenceVersion,
    authorizationRevision:left.live.record.authorizationRevision,invalidated} as const

  let records:AssignedCreative['records']
  const initial={assignment,event,writerLogin}
  function connection(identify:Identify,expected:StaffScope,edition=initial,assets?:AssignedCreative['assets']){
    const {assignment,event,writerLogin}=edition
    // Only this isolated fixture grants synthetic status lookup after a
    // campaign stop. No permission to refer, no business authority source.
    const owner=bindCreativeRecovery(db,async(tx,request)=>{
      if(request.operator.actorId!==reviewer.actorId||request.writer.actorId!==sales.actorId||
        request.dealId!==dealId||request.action!=='lookup')return null
      const {rows}=await tx.query<{id:string;attempts:0|1}>(`
        select id::text,attempts from bao_jobs.work
        where auth.uid()=owner_id and owner_id=$1 and kind='draft'
          and request_id=$2 and source_id=$3 and revision=$4 limit 2`,
        [sales.actorId,event.eventId,campaignId,event.revision])
      if(rows.length!==1||revoked.signal.aborted)return null
      return {id:appointmentId,revision:appointmentRevision,action:request.action,validUntil:choice.validUntil,
        duty:{dealId,operator:reviewer,revoked:revoked.signal,stopped:invalidated.aborted,jobId:rows[0].id,
          campaignId,campaignRevision:1,rootId:requestId,requestId:event.eventId,revision:event.revision,
          writerId:sales.actorId,reviewerId:reviewer.actorId,directorId:director.actorId,attempt:rows[0].attempts}}
    })
    const host:AssignedCreative={...owner,writer:writerLogin,records,assets,planning:{
      async plan(_,actor,deal,id){
        assert.deepEqual(actor,expected)
        return deal===dealId&&id===campaignId?plan:null
      },
      async permit(_,actor,id){
        assert.deepEqual(actor,expected)
        return id===permitId?permit:null
      },
    },async current(_,actor,selected){
      // The campaign, catalog and marketing grant remain synthetic. Actor,
      // assignment, contact evidence and its revision come from the service.
      assert.deepEqual(actor,expected)
      assert.equal(selected,dealId)
      const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,
        baseline:left.receipt,trial:right.receipt,choice,original:left.original}
      const {evidence,...sampleRecord}=left.live.record
      assert.ok(evidence)
      const record={...sampleRecord,ownerId:sales.actorId,reviewerId:reviewer.actorId,ref:event.lead,evidenceVersion}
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

  if(revise){
    const independent=connection(reviewLogin,reviewer).desk
    const first=await independent.open(dealId)
    assert.ok(first.state==='submitted'&&first.action==='review'&&first.version&&first.text)
    const returned=await independent.save(dealId,first.version,{action:'return',
      review:{...accepted,decision:'revise',note:'使用時期と数量の確認を先に示してください。'}})
    assert.equal(returned.state,'saved')
    assert.equal((await writer().lookup()).stage,'returned')
    const stale=first.version
    // The caller completes the ordinary #9 follow-up, signs in again and
    // admits its own next sales request. Do not edit an old scope in place.
    return {requestId,async resume(next:DraftAssignment,operator:Identify,admin:Identify,manager:Identify){
      const current=await assignedCrmTarget(db,sales.actorId,dealId)
      assert.deepEqual(current,{...target,lead:{...lead,version:lead.version+1}})
      assert.notEqual(next.requestId,assignment.requestId)
      assert.deepEqual(next,{...assignment,target:current,requestId:next.requestId})
      const revisedId=randomUUID()
      const updated={assignment:next,writerLogin:operator,event:{...event,eventId:revisedId,
        occurredAt:new Date(await databaseTime(db)).toISOString(),lead:current.lead,revision:current.lead.version}}
      const write=()=>connection(operator,sales,updated)
      const review=()=>connection(admin,reviewer,updated).desk
      assert.equal(await write().register(),'registered')
      assert.equal(await write().register(),'existing')
      assert.equal(await write().produce(engine,mockPlanner),'recorded')
      assert.equal(await write().produce(retry,mockPlanner),'lookup')
      assert.deepEqual([engine.history.length,engine.units,retry.history.length,retry.units],[2,4,0,0])
      const edited=await write().desk.open(dealId)
      assert.ok(edited.state==='returned'&&edited.version&&edited.action==='resubmit'&&
        edited.submittedRevision===lead.version&&edited.draftRevision===current.lead.version)
      assert.equal((await write().desk.save(dealId,edited.version,{action:'resubmit'})).state,'saved')
      const adopt={action:'adopt',review:accepted} as const
      assert.equal((await review().save(dealId,stale,adopt)).state,'hold')
      const pending=await review().open(dealId)
      assert.ok(pending.state==='submitted'&&pending.version&&pending.action==='review'&&pending.text&&
        pending.text!==first.text&&pending.submittedRevision===current.lead.version)
      assert.deepEqual(pending.correction,{revision:lead.version,note:'使用時期と数量の確認を先に示してください。'})
      assert.equal('correction' in await write().desk.open(dealId),false)
      assert.equal('correction' in await connection(manager,director,updated).desk.open(dealId),false)
      assert.equal((await write().desk.save(dealId,pending.version,adopt)).state,'hold')
      assert.equal((await review().save(dealId,pending.version,adopt)).state,'saved')
      for(const desk of [write().desk,review(),connection(manager,director,updated).desk]){
        const view=await desk.open(dealId)
        assert.ok(view.state==='adopted'&&view.history&&view.adoptedRevision===current.lead.version&&
          view.action===null&&!('text' in view)&&!('correction' in view)&&!view.canContact&&!view.canPublish&&!view.canOrder&&!view.canSpend)
        assert.deepEqual(view.history.map(s=>[s.role,s.stage,s.revision]),[
          ['director','briefed',null],['writer','submitted',lead.version],['reviewer','returned',lead.version],
          ['writer','resubmitted',current.lead.version],['reviewer','adopted',current.lead.version]])
      }
      // The media adapter is synthetic. This case has no won order or
      // charge. A recorded zero click count is not a zero amount spent.
      const active=await connection(manager,director,updated).store.current(director,campaignId)
      assert.ok(active?.link?.stage==='adopted')
      // The CRM identities and adopted history are real within this exercise.
      // The independent media manifest and reviewer-only grants are synthetic.
      const subject={sku:choice.sku,specRevision:choice.specRevision,purpose:choice.purpose,
        brandVersion:choice.brandVersion,brandId:sample.evidence.brand_id,clientId:current.lead.clientId,
        dealId,campaignId,revision:plan.revision,medium:plan.medium,directorId:director.actorId,
        writerId:sales.actorId,reviewerId:reviewer.actorId,requestId:revisedId,draftRevision:current.lead.version,
        adoptedSeal:active.link.edition.seal,adoptedVersion:active.version}
      const before=structuredClone({version:active.version,link:active.link})
      const withdrawn=new AbortController(),library=new AbortController()
      const validUntil=new Date(start+3600000).toISOString()
      const usage={use:'internal-review',approved:true,validUntil,permissionRevision:1} as const
      const bytes=(kind:string)=>Buffer.from('synthetic-media-'+kind)
      const hash=(kind:string)=>createHash('sha256').update(bytes(kind)).digest('hex')
      const grant={subject:structuredClone(subject),actorId:reviewer.actorId,invalidated:withdrawn.signal,materials:[
        {...usage,kind:'photo',reference:'sample-photo',revision:2,sha256:hash('photo')},
        {...usage,kind:'video',reference:'sample-video',revision:1,sha256:hash('video')},
        {...usage,kind:'3d',reference:'sample-model',revision:3,sha256:hash('3d')},
      ]} as const
      const originals={subject:structuredClone(subject),invalidated:library.signal,materials:[
        {kind:'photo' as const,reference:'sample-photo',revision:2,sha256:hash('photo'),permissionRevision:1},
        {kind:'video' as const,reference:'sample-video',revision:1,sha256:hash('video'),permissionRevision:1},
        {kind:'3d' as const,reference:'sample-model',revision:3,sha256:hash('3d'),permissionRevision:1},
      ]}
      let fileReads=0,replaced=false
      const requestedBy:string[]=[]
      const assets:NonNullable<AssignedCreative['assets']>={
        async permissions(actor,deal,id){
          assert.deepEqual([deal,id],[dealId,campaignId])
          requestedBy.push(actor.actorId)
          if(actor.actorId!==reviewer.actorId)return null
          return grant
        },
        async originals(actor,deal,id){
          assert.deepEqual([actor,deal,id],[reviewer,dealId,campaignId])
          fileReads++
          return originals
        },
        async content(actor,source,item){
          assert.deepEqual(actor,reviewer)
          assert.equal(source,originals)
          const body=bytes(replaced&&item.kind==='video'?'new-cut':item.kind)
          return (async function*(){yield body.subarray(0,3);yield body.subarray(3)})()
        },
      }
      const inspect=()=>connection(admin,reviewer,updated,assets).desk.materials(dealId)
      const restrictions={canPrint:false,canReuse:false,canSpend:false,canOrder:false,canPublish:false,canContact:false}
      const denied={...restrictions,state:'hold'}
      assert.deepEqual(await review().materials(dealId),denied)
      assert.deepEqual(await connection(operator,sales,updated,assets).desk.materials(dealId),denied)
      assert.equal(fileReads,0)
      assert.deepEqual(await inspect(),{...restrictions,state:'available',use:'internal-review',
        adoptedRevision:current.lead.version,validUntil,materials:[
          {kind:'photo',revision:2},{kind:'video',revision:1},{kind:'3d',revision:3}]})
      replaced=true // Same metadata, different bytes in private storage.
      assert.deepEqual(await inspect(),denied)
      assert.equal(fileReads,2)
      withdrawn.abort()
      assert.deepEqual(await inspect(),denied)
      assert.equal(fileReads,2)
      assert.deepEqual(requestedBy,[sales.actorId,reviewer.actorId,reviewer.actorId,reviewer.actorId])
      const reread=await connection(manager,director,updated).store.current(director,campaignId)
      assert.deepEqual({version:reread?.version,link:reread?.link},before)
      const at=await databaseTime(db)
      const execution={campaignId,revision:1,requestId:revisedId,draftRevision:current.lead.version,
        directorId:director.actorId,ownerId:sales.actorId,dealId,adoptedSeal:active.link.edition.seal,
        adoptedVersion:active.version,medium:'web',mediaRevision:1,evidenceId:randomUUID(),
        executedAt:at,observedAt:at}
      const reads={media:0,link:0,cost:0}
      records={
        async media(actor,deal,id){
          reads.media++
          assert.deepEqual([actor,deal,id],[director,dealId,campaignId])
          return {execution:structuredClone(execution),impressions:12,clicks:0,invalidated}
        },
        async attribution(actor,deal,id){
          reads.link++
          assert.deepEqual([actor,deal,id],[director,dealId,execution.evidenceId])
          return {execution:structuredClone(execution),target:current,visits:null,discussions:null,
            wonOn:null,costRevision:null,ref:null,invalidated}
        },
        async expenses(){reads.cost++;return null},
        get accounting():never{throw Error('No accounting assignment on this case')},
      }
      for(const desk of [write().desk,review()]){
        const v=await desk.open(dealId)
        assert.ok(v.state==='adopted'&&v.observation===null&&!('measurement' in v))
      }
      assert.deepEqual(reads,{media:0,link:0,cost:0})
      const metrics=await connection(manager,director,updated).desk.open(dealId)
      assert.ok(metrics.state==='adopted'&&metrics.measurement==='hold'&&metrics.observation&&
        metrics.observation.impressions===12&&metrics.observation.clicks===0&&
        metrics.observation.visits===null&&metrics.observation.values===null)
      assert.deepEqual(reads,{media:1,link:1,cost:0})
      await verifyAdoptedOutcome(db,operator,manager,current,execution,async candidate=>{
        const previous=records
        records=candidate
        try{
          const unverified=await connection(manager,director,updated).desk.open(dealId)
          assert.ok(unverified.state==='hold'&&!('observation' in unverified)&&!unverified.canSpend)
        }finally{records=previous}
      })
      const original=await connection(manager,director,updated).desk.open(dealId)
      assert.deepEqual(original,metrics)
      const {rows}=await db.query(`select request_id,revision::integer,status,attempts,result_id,
        creative_archive->>'rootId' as root,creative_archive#>>'{copy,previous}' as prior,
        creative_archive#>>'{copy,assessment,decision}' as decision,
        creative_archive#>>'{copy,assessment,reviewerId}' as reviewer
        from bao_jobs.work where kind='draft' and owner_id=auth.uid() and source_id=$1 order by revision`,[campaignId])
      const done={root:requestId,status:'done',attempts:1,reviewer:reviewer.actorId}
      assert.deepEqual(rows,[
        {...done,request_id:requestId,result_id:requestId,revision:lead.version,decision:'revise',prior:null},
        {...done,request_id:revisedId,result_id:revisedId,revision:current.lead.version,decision:'recommend',prior:requestId}])
      return revisedId
    }}
  }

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
