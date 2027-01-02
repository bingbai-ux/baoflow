// Invoked only inside the --sales-assigned or --creative-revision disposable exercise.
// The three logins come from local Auth. The separate private connection
// stays with the same CRM owner throughout, including the review transaction.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import type { StaffScope } from '../../src/lib/contracts/work'
import { connectCaseCampaign } from '../../src/lib/growth/creative-issuer'
import { databaseTime } from '../../src/lib/growth/clock'
import { createCaseCreativeHandoff } from '../../src/lib/growth/creative-handoff'
import { createCreativeLibrary, type CreativeLibraryRecords } from '../../src/lib/growth/creative-library'
import { connectCreativeService, type AssignedCreative } from '../../src/lib/growth/creative-owner'
import { creativeTicket } from '../../src/lib/growth/creative-receipt'
import { connectCaseRecheck } from '../../src/lib/growth/creative-recheck'
import type { RecoveryRoster } from '../../src/lib/growth/creative-recovery'
import { checkCreativeCommit, type CreativeSession } from '../../src/lib/growth/creative-transaction'
import { assignedCrmTarget } from '../../src/lib/growth/crm-account'
import { AgentExercise } from '../../src/lib/growth/engine'
import type { DraftAssignment } from '../../src/lib/growth/job-store'
import type { openCrmDraft } from './growth-crm-save'
import type { ExerciseDB } from './growth-archive'
import { reviewAppointment } from './growth-creative-appointment'
import { verifyStaffLibrary } from './growth-library-pg'
import { verifyAdoptedOutcome } from './growth-outcome-pg'
import { prepareCreativeQuota } from './growth-quota-pg'
import { accepted, director, mockPlanner, pilot, reviewer } from './growth'
import { advertisingDuty, pair } from './growth-creative'
import { paperCup, sales } from './standard-cup'

type Identify=NonNullable<Parameters<typeof createCaseCreativeHandoff>[1]>
type Sample=Awaited<ReturnType<typeof openCrmDraft>>

export async function exerciseCreativeCase(db:ExerciseDB,sample:Sample,
  writerLogin:Identify,reviewLogin:Identify,directorLogin:Identify,revise=false,
  transferDuringRead?:(requestId:string)=>Promise<void>){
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
  let approval:AssignedCreative['approval']
  let appointment:ReturnType<typeof reviewAppointment>|undefined
  let quota:Awaited<ReturnType<typeof prepareCreativeQuota>>|undefined
  const initial={assignment,event,writerLogin}
  const original={dealId,operator:reviewer,campaignId,campaignRevision:1,rootId:requestId,
    requestId,revision:initial.event.revision,writerId:sales.actorId,
    reviewerId:reviewer.actorId,directorId:director.actorId,attempt:1} as const
  const task=new AbortController()
  let switched=false,loseLookup=false,loseFinish=false,discarded=0
  let holdCommit=false,holdActions:unknown[]|undefined
  let transfer:AbortController|undefined
  function sources(expected:StaffScope,edition=initial,assets?:AssignedCreative['assets'],
    crm?:Pick<ExerciseDB,'query'>,publication?:AssignedCreative['publication'],media=records,
    partnerEvidence?:AssignedCreative['partnerEvidence']){
    const {assignment,event,writerLogin}=edition
    // These are synthetic source owners. Prove that the same transaction
    // passed through the existing providers, never that production holds locks.
    let active=false,committed=false,transaction:object|undefined
    const observed=new Set<string>()
    function observe(tx:object,kind:string){
      if(!active)return
      transaction??=tx
      assert.equal(tx,transaction)
      observed.add(kind)
    }
    // The synthetic independent appointment names only the first draft.
    // No inherited right to recover, read the revision or inspect its copy.
    const roster:RecoveryRoster={
      async original(tx,id,selected){
        observe(tx,'original')
        if(id!==reviewer.actorId||selected!==dealId)return null
        return {ticket:original,action:'lookup',invalidated:task.signal}
      },
      async pin(tx,id,selected,action,ticket){
        observe(tx,'appointment')
        if(id!==reviewer.actorId||selected!==dealId||action!=='lookup')return null
        assert.deepEqual(ticket,original)
        return {id:appointmentId,revision:appointmentRevision,action:'lookup',
          validUntil:choice.validUntil,withdrawn:revoked.signal.aborted,revoked:revoked.signal,
          ticket:switched?{...original,requestId:event.eventId,revision:event.revision}:original}
      },
      async stopped(tx,id,version){
        observe(tx,'stopped')
        return id===campaignId&&version===1?invalidated.aborted:null
      },
    }
    let finished=false,closed=false
    const session:CreativeSession={
      async query<T>(sql:string,args?:unknown[]){
        assert.ok(!closed)
        // Only the assigned salesperson may inspect this case's uncommitted
        // #9 agreement. Keep the archive, assignment and jobs on their lease.
        if(crm&&sql.includes('order_agreements')){
          const {lead,requestId,evidenceVersion}=assignment.target
          if(partnerEvidence&&sql.includes('join public.order_agreements a')){
            assert.ok(sql.trimStart().startsWith('select ')&&sql.includes('p.id=auth.uid()')&&
              sql.includes('join public.sales_lead_cases c')&&sql.includes("a.status='agreed'"))
            if(sql.includes('from public.price_offers')){
              assert.deepEqual(args,[dealId,sales.actorId,lead.leadId,lead.version,
                lead.clientId,lead.contactId,requestId,evidenceVersion])
            }else{
              assert.ok(sql.includes('left join public.order_agreements a')&&sql.includes('public.sales_referral_terms'))
              assert.deepEqual(args,sql.includes('as "reviewerActive"')?
                [dealId,sales.actorId,reviewer.actorId]:[dealId,sales.actorId])
            }
          }else{
            assert.ok(sql.includes('from sales_lead_queue q')&&sql.includes('left join order_agreements a'))
            assert.deepEqual(args,[sales.actorId,'sales',requestId,dealId,lead.contactId,lead.leadId,
              lead.clientId,lead.version,evidenceVersion])
          }
          return crm.query<T>(sql,args)
        }
        const result=await db.query<T>(sql,args)
        if(sql.includes('bao_jobs.finish('))finished=true
        if(sql.includes('bao_jobs.write_creative('))holdActions?.push(args?.[5])
        return result
      },
      async exec(command){
        assert.ok(!closed)
        await db.exec(command)
        active=command==='begin isolation level read committed'
        committed=command==='commit'
        if(active){observed.clear();transaction=undefined}
        if(command==='commit'&&holdCommit&&holdActions?.length){
          holdCommit=false
          throw Error('模擬保留の応答喪失')
        }
        if(command==='commit'&&loseLookup){
          loseLookup=false
          throw Error('照会の応答喪失')
        }
        if(command==='commit'&&finished&&loseFinish){
          loseFinish=false
          throw Error('模擬応答喪失')
        }
        finished=false
      },
      discard(){closed=true;discarded++},
    }
    const budget=quota?.read
    const host:Parameters<typeof connectCreativeService>[1]={writer:writerLogin,records:media,assets,approval,publication,partnerEvidence,
      async retain(tx,keys){
        assert.ok(active&&transaction===tx)
        const required=new Set<string>()
        for(const key of keys){
          assert.equal(key.campaignId,campaignId)
          assert.equal(key.campaignRevision,plan.revision)
          if(key.kind==='recovery'){
            for(const name of ['original','appointment','stopped'])required.add(name)
            assert.deepEqual([key.appointmentId,key.appointmentRevision,key.requestId,key.operatorId,key.action],
              [appointmentId,appointmentRevision,original.requestId,reviewer.actorId,'lookup'])
          }else{
            required.add(key.kind)
            if(key.kind==='rights')assert.deepEqual([key.permitId,key.permitRevision],[permitId,permit.revision])
            else if(key.kind==='quota'&&key.initialFor!==undefined){
              assert.deepEqual([key.requestId,key.initialFor],[requestId,event.eventId])
              assert.ok(key.expenseId&&key.initialFor!==requestId)
              assert.ok(expected.actorId===sales.actorId||expected.actorId===reviewer.actorId)
              const revision=keys.find(k=>k.kind==='quota'&&k.requestId===event.eventId)
              assert.ok(revision?.kind==='quota'&&revision.termsRevision===key.termsRevision&&
                revision.reservationId!==key.reservationId&&revision.expenseId!==key.expenseId)
              if(expected.actorId===reviewer.actorId)assert.ok(revision.expenseId)
            }else assert.equal(key.requestId,event.eventId)
          }
        }
        assert.deepEqual(observed,required)
        const originalOnly=keys[0].kind==='recovery'
        return {transaction:tx,records:keys,invalidated:originalOnly?task.signal:invalidated,
          confirmed:()=>committed&&transaction===tx}
      },
      quota:budget?async(tx,key)=>{observe(tx,'quota');return budget(tx,key)}:null,planning:{
      async plan(tx,actor,deal,id){
        observe(tx,'rights')
        assert.deepEqual(actor,expected)
        return deal===dealId&&id===campaignId?plan:null
      },
      async permit(tx,actor,id){
        observe(tx,'rights')
        assert.deepEqual(actor,expected)
        return id===permitId?permit:null
      },
    },async current(tx,actor,selected){
      observe(tx,'assignment')
      // The campaign, catalog and marketing grant remain synthetic. Actor,
      // assignment, contact evidence and its revision come from the service.
      assert.deepEqual(actor,expected)
      assert.equal(selected,dealId)
      const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,
        baseline:left.receipt,trial:right.receipt,choice,original:left.original}
      const {evidence,...sampleRecord}=left.live.record
      assert.ok(evidence)
      const record={...sampleRecord,ownerId:sales.actorId,reviewerId:reviewer.actorId,ref:event.lead,evidenceVersion}
      // Simulate withdrawal at the end of the application callback,
      // after writing the first ticket but before dispatching COMMIT.
      const pin=transfer
      if(pin)checkCreativeCommit(tx,()=>pin.abort())
      return {campaign,event,assignment,record,product,policy:pilot,invalidated:pin?.signal??invalidated}
    }}
    return {host,session,roster}
  }
  function readSummary(identify:Identify,expected:StaffScope,edition:typeof initial,assets:AssignedCreative['assets'],
    crm:Pick<ExerciseDB,'query'>|undefined,publication:NonNullable<AssignedCreative['publication']>,media=records,
    partnerEvidence?:AssignedCreative['partnerEvidence']){
    const lookup=connectCaseCampaign(dealId,expected.actorId,async(login,selected)=>{
      if(login.actor!==expected.actorId||selected!==dealId)return null
      const {host,session}=sources(expected,edition,assets,crm,publication,media,partnerEvidence)
      if(!host.quota)return null
      const issued={dealId,invalidated,service:{...host,quota:host.quota}}
      return {session,read:()=>approval===host.approval?issued:null}
    },identify)
    return lookup()
  }
  function connection(identify:Identify,expected:StaffScope,edition=initial,assets?:AssignedCreative['assets'],
    crm?:Pick<ExerciseDB,'query'>){
    const {host,session,roster}=sources(expected,edition,assets,crm)
    const worker=connectCreativeService(session,host,dealId,identify,roster)
    if(!revise||edition===initial||expected.actorId!==reviewer.actorId)return worker
    const issuer=host.quota&&appointment?
      appointment.bind({dealId,invalidated,service:{...host,quota:host.quota}}):null
    const commands=connectCaseRecheck(dealId,reviewer.actorId,async(login,selected)=>
      login.actor===reviewer.actorId&&selected===dealId?{session,read:()=>issuer}:null,identify)
    return {...worker,desk:{...worker.desk,...commands}}
  }

  const writer=()=>connection(writerLogin,sales)
  const manager=()=>connection(directorLogin,director).desk
  const author=()=>writer().desk
  if(revise){
    transfer=new AbortController()
    await assert.rejects(writer().register())
    assert.ok(transfer.signal.aborted)
    transfer=undefined
  }
  assert.equal(await writer().register(),'registered')
  assert.equal(await writer().register(),'existing')
  const brief=await manager().open(dealId)
  assert.ok(brief.state==='selected'&&brief.action==='brief'&&brief.version&&brief.medium==='web')
  assert.equal((await manager().save(dealId,brief.version,{action:'brief'})).state,'saved')

  const engine=new AgentExercise(pilot),retry=new AgentExercise(pilot)
  quota=await prepareCreativeQuota(writer(),start,campaignId,requestId,event)
  assert.equal(await writer().produce(engine,quota.planner),'recorded')
  assert.equal(await writer().produce(retry,mockPlanner),'lookup')
  assert.deepEqual([engine.history.length,engine.units,retry.history.length,retry.units],[1,2,0,0])
  const submission=await author().open(dealId)
  assert.ok(submission.state==='briefed'&&submission.action==='submit'&&submission.version)
  assert.equal((await author().save(dealId,submission.version,{action:'submit'})).state,'saved')
  const submitted=await author().open(dealId)
  assert.ok(submitted.state==='submitted'&&submitted.action===null&&!('text' in submitted))

  if(revise){
    assert.ok(quota)
    const initialExpense=await quota.verify(writer)
    const initialQuota=quota.read
    const independent=connection(reviewLogin,reviewer).desk
    const first=await independent.open(dealId)
    assert.ok(first.state==='submitted'&&first.action==='review'&&first.version&&first.text)
    const returned=await independent.save(dealId,first.version,{action:'return',
      review:{...accepted,decision:'revise',note:'最初に飲み物の量を確かめ、数量別の見積を案内してください。'}})
    assert.equal(returned.state,'saved')
    assert.equal((await writer().lookup()).stage,'returned')
    const stale=first.version
    // The caller completes the ordinary #9 follow-up, signs in again and
    // admits its own next sales request. Do not edit an old scope in place.
    return {requestId,async resume(next:DraftAssignment,operator:Identify,admin:Identify,manager:Identify,
      docsDb:ExerciseDB,exercise?:'held'|((id:string,desk:()=>ReturnType<typeof connectCreativeService>['desk'])=>Promise<'held'|'adopted'>)){
      assert.ok(docsDb&&docsDb!==db)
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
      quota=await prepareCreativeQuota(write(),start,campaignId,requestId,updated.event,initialExpense,initialQuota)
      loseFinish=true
      await assert.rejects(write().produce(engine,quota.planner),{next:'lookup'})
      assert.deepEqual([loseFinish,discarded],[false,1])
      // New connection, same receipt. No repeat invocation after a lost reply.
      assert.deepEqual([engine.history.length,engine.units,retry.history.length,retry.units],[2,4,0,0])
      const revisedExpense=await quota.verify(write)
      assert.deepEqual([initialExpense.amountJpy,revisedExpense.amountJpy],[63,42])
      assert.notEqual(initialExpense.evidenceId,revisedExpense.evidenceId)
      appointment=reviewAppointment({dealId,campaignId,ownerId:sales.actorId,reviewerId:reviewer.actorId,
        directorId:director.actorId,salesRequestId:next.requestId,requestId:revisedId,
        permitId,permitRevision:permit.revision,initialExpense,revisedExpense})
      const edited=await write().desk.open(dealId)
      assert.ok(edited.state==='returned'&&edited.version&&edited.action==='resubmit'&&
        edited.submittedRevision===lead.version&&edited.draftRevision===current.lead.version)
      assert.equal((await write().desk.save(dealId,edited.version,{action:'resubmit'})).state,'saved')
      const adopt={action:'adopt',review:accepted} as const
      assert.equal((await review().save(dealId,stale,adopt)).state,'hold')
      const pending=await review().open(dealId)
      assert.ok(pending.state==='submitted'&&pending.version&&pending.action==='review'&&pending.text&&
        pending.text!==first.text&&pending.submittedRevision===current.lead.version)
      assert.deepEqual(pending.correction,{revision:lead.version,note:'最初に飲み物の量を確かめ、数量別の見積を案内してください。'})
      assert.equal('correction' in await write().desk.open(dealId),false)
      assert.equal('correction' in await connection(manager,director,updated).desk.open(dealId),false)
      assert.equal((await write().desk.save(dealId,pending.version,adopt)).state,'hold')
      // The independent reviewer is authenticated, but only the assigned
      // recheck (including both expense records) can decide a revision.
      assert.equal((await review().save(dealId,pending.version,adopt)).state,'hold')
      const opened=await review().recheck(dealId)
      assert.ok(opened.state==='review'&&opened.text===pending.text&&opened.previous===pending.correction.note)
      await appointment.verify(review,opened)
      const outcome=typeof exercise==='function'?await exercise(dealId,review):exercise??'adopted'
      if(exercise==='held'){
        const reason={...accepted,decision:'hold' as const,note:'商品の表示条件を確かめてから再度確認します。',
          checks:{...accepted.checks,terms:false}}
        assert.deepEqual(await review().recheck(randomUUID()),{state:'blocked'})
        holdActions=[]
        holdCommit=true
        assert.deepEqual(await review().decideRevision(dealId,opened.stamp,opened.version,reason),{state:'unknown'})
        assert.deepEqual([holdCommit,discarded],[false,2])
        // No second write. The first action after losing the response is a
        // new authenticated read, with both expense originals pinned again.
        assert.deepEqual(await review().recheck(dealId),{state:'held',stamp:opened.stamp})
        assert.deepEqual(await review().decideRevision(dealId,opened.stamp,opened.version,accepted),{state:'blocked'})
      }else if(!exercise)assert.deepEqual(await review().decideRevision(dealId,opened.stamp,opened.version,accepted),
        {state:'adopted',stamp:opened.stamp})
      assert.ok(outcome==='held'||outcome==='adopted')
      await appointment.saved(review,opened.stamp,outcome,exercise!=='held')
      for(const desk of [write().desk,review(),connection(manager,director,updated).desk]){
        const view=await desk.open(dealId)
        assert.ok(view.state===outcome&&view.history&&view.adoptedRevision===(outcome==='held'?null:current.lead.version)&&
          view.action===null&&!('text' in view)&&!('correction' in view)&&!view.canContact&&!view.canPublish&&!view.canOrder&&!view.canSpend)
        assert.deepEqual(view.history.map(s=>[s.role,s.stage,s.revision]),[
          ['director','briefed',null],['writer','submitted',lead.version],['reviewer','returned',lead.version],
          ['writer','resubmitted',current.lead.version],['reviewer',outcome,current.lead.version]])
      }
      if(outcome==='held'){
        assert.equal((await review().save(dealId,pending.version,adopt)).state,'hold')
        assert.equal((await review().publication(dealId)).state,'hold')
        if(exercise==='held')assert.deepEqual(holdActions,['assess','advance'])
        return revisedId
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
      // Remember only the file edition already checked in this case. Never
      // reuse the reviewer's grant or choose a different file by recency.
      type FileSet=NonNullable<Awaited<ReturnType<CreativeLibraryRecords['originals']>>>
      const inspected:FileSet[]=[]
      await verifyStaffLibrary(subject,validUntil,{operator,admin,manager},async(login,actor,source)=>{
        let selected:FileSet|null=null
        const reader={...source,async originals(...args:Parameters<CreativeLibraryRecords['originals']>){
          selected=await source.originals(...args)
          return selected
        }}
        const result=await connection(login,actor,updated,reader).desk.materials(dealId)
        if(result.state==='available'){
          assert.deepEqual(actor,reviewer)
          assert.ok(selected)
          inspected.push(selected)
        }
        return result
      })
      assert.equal(inspected.length,1)
      const [registered]=inspected
      assert.deepEqual(registered.subject,subject)
      assert.equal(registered.materials.length,1)
      const reread=await connection(manager,director,updated).store.current(director,campaignId)
      assert.deepEqual({version:reread?.version,link:reread?.link},before)
      const at=await databaseTime(db)
      const adoption={campaignId,revision:1,requestId:revisedId,draftRevision:current.lead.version,
        directorId:director.actorId,ownerId:sales.actorId,dealId,adoptedSeal:active.link.edition.seal,
        adoptedVersion:active.version,medium:'web'}
      const execution={...adoption,mediaRevision:1,evidenceId:randomUUID(),executedAt:at,observedAt:at}
      // Synthetic appointment, advertising decision and use permission.
      // Neither the internal grant nor the execution supplies these records.
      const publication=()=>connection(manager,director,updated).desk.publication(dealId)
      const limits={canApprove:false,canPublish:false,canContact:false,canOrder:false,canSpend:false}
      assert.deepEqual(await publication(),{...limits,state:'unconfirmed'})
      const stopAd=new AbortController(),permissionId=randomUUID(),approvalId=randomUUID()
      const fromMs=at,untilMs=at+3600000
      const endDuty=new AbortController(),appointmentId=randomUUID()
      const appointmentFor=(id:string,signal:AbortSignal)=>({id,revision:1,actorId:director.actorId,action:'approve',
        decision:'allowed',subject:structuredClone(subject),use:'advertising',fromMs,untilMs,revoked:false,invalidated:signal} as const)
      const duty=appointmentFor(appointmentId,endDuty.signal)
      const placement={subject:structuredClone(subject),id:approvalId,revision:1,use:'advertising',
        approvedBy:{actorId:director.actorId,appointmentId,appointmentRevision:1},
        fromMs,untilMs,approvedAt:at,decision:'approved',permissionId,permissionRevision:2,
        revoked:false,invalidated:stopAd.signal} as const
      const adUse={subject:structuredClone(subject),id:permissionId,revision:2,use:'advertising',
        fromMs,untilMs,decision:'allowed',revoked:false,invalidated:new AbortController().signal} as const
      const access={approval:0,appointment:0,permission:0}
      approval={
        authority:advertisingDuty({subject,appointmentId,appointmentRevision:1,approvedAt:at,fromMs,untilMs,
          approvalId,approvalRevision:1,permissionId,permissionRevision:2},()=>databaseTime(db)).authority,
        async appointment(actor,deal,id){
          access.appointment++
          assert.deepEqual([actor,deal,id],[director,dealId,campaignId])
          return endDuty.signal.aborted?{...duty,decision:'stopped',invalidated:new AbortController().signal}:duty
        },
        async approval(actor,deal,id){
          access.approval++
          assert.deepEqual([actor,deal,id],[director,dealId,campaignId])
          return stopAd.signal.aborted?{...placement,revision:2,revoked:true,invalidated:new AbortController().signal}:placement
        },
        async permission(actor,deal,id){
          access.permission++
          assert.deepEqual([actor,deal,id],[director,dealId,campaignId])
          return adUse
        },
      }
      for(const desk of [write().desk,review()])assert.deepEqual(await desk.publication(dealId),{...limits,state:'hold'})
      assert.deepEqual(access,{approval:0,appointment:0,permission:0})
      assert.deepEqual(await publication(),{...limits,state:'matched',adoptedRevision:current.lead.version,
        medium:plan.medium,purpose:choice.purpose,fromMs,untilMs})
      endDuty.abort()
      assert.deepEqual(await publication(),{...limits,state:'hold'})
      stopAd.abort()
      assert.deepEqual(await publication(),{...limits,state:'hold'})
      assert.deepEqual(access,{approval:3,appointment:3,permission:1})

      // The director gets a separate synthetic review grant. The library
      // must open the registered generation again using the director login.
      // Neither the grant nor the two advertising records publishes a file.
      const {reference,kind,revision,sha256}=registered.materials[0]
      const material={reference,kind,revision,sha256,permissionRevision:2}
      const endReview=new AbortController(),endUse=new AbortController()
      const reviewGrant={...material,use:'internal-review' as const,approved:true,validUntil}
      const expiredGrant={...reviewGrant,permissionRevision:3,validUntil:new Date(at).toISOString()}
      const checks={placement:0,use:0,grants:0,files:0}
      const verifyDirector=(actor:StaffScope,deal:string,id:string)=>{
        assert.deepEqual([actor,deal,id],[director,dealId,campaignId])
      }
      const inventory:CreativeLibraryRecords={
        async permissions(actor,deal,id){
          checks.grants++
          verifyDirector(actor,deal,id)
          const expired=endReview.signal.aborted
          return {subject:structuredClone(subject),actorId:director.actorId,
            invalidated:expired?new AbortController().signal:endReview.signal,materials:[expired?expiredGrant:reviewGrant]}
        },
        async originals(actor,deal,id){
          checks.files++
          verifyDirector(actor,deal,id)
          return {subject:registered.subject,invalidated:registered.invalidated,materials:[{...material}]}
        },
      }
      // Separate synthetic media references for the proposed conversion.
      // No real attribution signature, ledger or charge is issued here.
      const captured={approvalId:randomUUID(),approvalRevision:1,permissionId:randomUUID(),permissionRevision:1}
      const adPermit={...adUse,id:captured.permissionId,revision:1,untilMs:Date.parse(validUntil),
        materials:[{...material}],invalidated:endUse.signal}
      const photoDutyId=randomUUID()
      const photoDuty=appointmentFor(photoDutyId,new AbortController().signal)
      const adPlacement={...placement,id:captured.approvalId,permissionId:adPermit.id,permissionRevision:adPermit.revision,
        approvedBy:{actorId:director.actorId,appointmentId:photoDutyId,appointmentRevision:1},
        untilMs:adPermit.untilMs,materials:[{...material}],invalidated:new AbortController().signal}
      approval={
        authority:advertisingDuty({...captured,subject,appointmentId:photoDutyId,appointmentRevision:1,
          approvedAt:at,fromMs,untilMs},()=>databaseTime(db)).authority,
        async appointment(actor,deal,id){
          verifyDirector(actor,deal,id)
          return photoDuty
        },
        async approval(actor,deal,id){
          checks.placement++
          verifyDirector(actor,deal,id)
          return adPlacement
        },
        async permission(actor,deal,id){
          checks.use++
          verifyDirector(actor,deal,id)
          return adPermit
        },
      }
      const placementDesk=(login:Identify,user:StaffScope)=>
        connection(login,user,updated,createCreativeLibrary(inventory,login)).desk
      const readPlacement=(login:Identify,user:StaffScope)=>placementDesk(login,user).publication(dealId)
      const held={...limits,state:'hold'}
      assert.deepEqual(await readPlacement(operator,sales),held)
      assert.deepEqual(await readPlacement(admin,reviewer),held)
      assert.deepEqual(checks,{placement:0,use:0,grants:0,files:0})
      assert.deepEqual(await publication(),{...limits,state:'unconfirmed'})
      assert.deepEqual(await readPlacement(manager,director),{...limits,state:'matched',adoptedRevision:current.lead.version,
        medium:plan.medium,purpose:choice.purpose,fromMs,untilMs:adPermit.untilMs,materials:[{kind:'photo',revision}]})
      const reads={media:0,link:0,cost:0}
      // The independent production feed has no sale, media allocation or
      // permission to spend. Read both receipts, even the returned edition.
      const usageGrant=new AbortController()
      const entries=[revisedExpense,initialExpense].map(expense=>({
        appliedTo:expense.requestId,expense:structuredClone(expense)}))
      let usageReads=0
      records={
        async drafts(actor,deal,id){
          usageReads++
          assert.deepEqual([actor,deal,id],[director,dealId,campaignId])
          return {adoption:structuredClone(adoption),entries,allocation:null,invalidated:usageGrant.signal}
        },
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
        assert.equal((await desk.usage(dealId)).state,'hold')
        const v=await desk.open(dealId)
        assert.ok(v.state==='adopted'&&v.observation===null&&!('measurement' in v))
      }
      assert.equal(usageReads,0)
      const checkedUsage=()=>connection(manager,director,updated).desk.usage(dealId)
      assert.deepEqual(await checkedUsage(),{state:'confirmed',drafts:2,amountJpy:105,
        canContact:false,canPublish:false,canOrder:false,canSpend:false})
      assert.equal(usageReads,1)
      assert.deepEqual(reads,{media:0,link:0,cost:0})
      const metrics=await connection(manager,director,updated).desk.open(dealId)
      assert.ok(metrics.state==='adopted'&&metrics.measurement==='hold'&&metrics.observation&&
        metrics.observation.impressions===12&&metrics.observation.clicks===0&&
        metrics.observation.visits===null&&metrics.observation.values===null)
      assert.deepEqual(reads,{media:1,link:1,cost:0})
      const unconfirmedCosts={...held,observation:null,costs:null}
      const deniedReads=async()=>{
        for(const [login,user] of [[operator,sales],[admin,reviewer]] as const){
          assert.equal((await login())?.actor,user.actorId)
          assert.deepEqual(await placementDesk(login,user).reconcile(dealId),unconfirmedCosts)
        }
      }
      const proposal={...execution,placement:captured}
      const production={drafts:[initialExpense,revisedExpense] as const,
        invalidated:AbortSignal.any([usageGrant.signal,endReview.signal,endUse.signal,registered.invalidated,
          photoDuty.invalidated,adPlacement.invalidated])}
      const placements=approval,readDrafts=records.drafts
      assert.ok(placements&&readDrafts)
      const campaign=(crm:Pick<ExerciseDB,'query'>)=>{
        const subject=(login:Identify,user:StaffScope)=>({login,
          store:connection(login,user,updated,undefined,crm).store,assets:createCreativeLibrary(inventory,login),
          summary:(identify:Identify,publication:NonNullable<AssignedCreative['publication']>,
            media:NonNullable<AssignedCreative['records']>,partnerEvidence:NonNullable<AssignedCreative['partnerEvidence']>)=>
            // Files use the existing authenticated asset owner. The
            // transaction-local invoice reader has no file permissions.
            readSummary(identify,user,updated,createCreativeLibrary(inventory,login),crm,publication,media,partnerEvidence)})
        return {approval:placements,usage:readDrafts,job:creativeTicket(updated.event,sales.actorId,campaignId),
          owner:subject(operator,sales),independent:subject(admin,reviewer),director:subject(manager,director)}
      }
      await verifyAdoptedOutcome(docsDb,operator,manager,current,proposal,{...production,campaign},async(candidate,expectReads,crm)=>{
        usageGrant.abort()
        assert.equal((await checkedUsage()).state,'hold')
        const previous=records
        records=candidate
        try{
          const reopen=()=>connection(manager,director,updated,createCreativeLibrary(inventory,manager),crm).desk
          const unverified=await reopen().open(dealId)
          assert.ok(unverified.state==='hold'&&!('observation' in unverified)&&!unverified.canSpend)
          await deniedReads()
          assert.deepEqual(checks,{placement:4,use:4,grants:3,files:3})
          expectReads(1)
          // Active approval for the registered photo cannot replace the
          // absent signature, production allocation or accounting costs.
          assert.deepEqual(await reopen().reconcile(dealId),unconfirmedCosts)
          assert.deepEqual(checks,{placement:5,use:5,grants:4,files:4})
          expectReads(2)
          endReview.abort()
          assert.deepEqual(await readPlacement(manager,director),held)
          endUse.abort()
          assert.deepEqual(await readPlacement(manager,director),held)
          await deniedReads()
          assert.deepEqual(checks,{placement:7,use:7,grants:5,files:4})
          assert.deepEqual(await reopen().reconcile(dealId),unconfirmedCosts)
          assert.deepEqual(checks,{placement:8,use:8,grants:5,files:4})
          expectReads(2)
        }finally{records=previous}
      })
      const unchanged=await connection(manager,director,updated).store.current(director,campaignId)
      assert.deepEqual({version:unchanged?.version,link:unchanged?.link},before)
      const original=await connection(manager,director,updated).desk.open(dealId)
      assert.deepEqual(original,metrics)
      const {rows}=await db.query(`select request_id,revision::integer,status,attempts,result_id,
        creative_archive->>'rootId' as root,creative_archive#>>'{copy,previous}' as prior,
        creative_archive#>>'{copy,assessment,decision}' as decision,
        creative_archive#>>'{copy,assessment,reviewerId}' as reviewer
        from bao_jobs.work where kind='draft' and owner_id=auth.uid() and source_id=$1 order by revision`,[campaignId])
      // Same authenticated operator and case, a different valid assignment
      // after disconnect. Only the original work item can answer the lookup.
      loseLookup=true
      await assert.rejects(connection(admin,reviewer,updated).lookupRecovery(),{next:'lookup'})
      assert.equal(discarded,2)
      switched=true
      await assert.rejects(connection(admin,reviewer,updated).lookupRecovery())
      switched=false
      assert.deepEqual(await connection(admin,reviewer,updated).lookupRecovery(),
        {requestId,revision:lead.version,attempt:1,status:'done'})
      await assert.rejects(connection(admin,reviewer,updated).recover())
      await assert.rejects(connection(manager,director,updated).lookupRecovery())
      revoked.abort()
      await assert.rejects(connection(admin,reviewer,updated).lookupRecovery())
      const done={root:requestId,status:'done',attempts:1,reviewer:reviewer.actorId}
      assert.deepEqual(rows,[
        {...done,request_id:requestId,result_id:requestId,revision:lead.version,decision:'revise',prior:null},
        {...done,request_id:revisedId,result_id:revisedId,revision:current.lead.version,decision:'recommend',prior:requestId}])
      // The CRM owner looks identical after the second connection's
      // transfer. Only the original receipt records the intervening change.
      assert.ok(transferDuringRead)
      const issuer=randomUUID()
      let queries=0,restored=false
      const summary=()=>readSummary(manager,director,updated,undefined,undefined,async(actorId,id)=>{
        assert.deepEqual([actorId,id],[director.actorId,dealId])
        ++queries
        if(queries===2){
          await transferDuringRead(next.requestId)
          restored=true
        }
        return {actorId,dealId,companyId:issuer,campaignId,campaignRevision:1,invalidated,source:null}
      })
      assert.deepEqual(await summary(),{state:'hold'})
      assert.deepEqual(await summary(),{state:'hidden'})
      assert.ok(restored&&!invalidated.aborted)
      assert.deepEqual(await summary(),{state:'hidden'})
      assert.equal(queries,2)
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
