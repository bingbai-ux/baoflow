// Private campaign owner. Reads use the existing CRM owner connection.
// Every write resolves a second, authenticated human and pins the campaign,
// permissions and assignment for the duration of the owner's transaction.
import { createHash } from 'node:crypto'
import type { JobRequest, StaffScope } from '../contracts/work'
import { bindingRecord, receiptInOrder, stableRecord, type Binding, type GrowthArchive, type Saved } from './archive'
import type { Campaign } from './campaign'
import { checkCreativeCase, type CaseCreativeStore } from './case-creative'
import { databaseTime } from './clock'
import { isAssignedClaim, type AssignedClaim, type bindCreativeDispatch } from './creative-assigned'
import { checkCreativeCommit, recordRehearsalClaim } from './creative-transaction'
import { createCaseCreativeStore, creativeSelection, type CreativePersistence } from './creative-handoff'
import type { CreativePlanReader } from './creative-plan'
import { isAppointedCreativeQuota, verifyCreativeQuota, type CreativeQuotaReader } from './creative-quota'
import { creativeTicket } from './creative-receipt'
import { connectCreativeRecovery, type ResolveCreativeRecovery } from './creative-recovery'
import type { Database, Transaction } from './crm-save'
import { draftInput, renderPlan, type DraftInput } from './editorial'
import { checkDraft, remainingLease, type AgentExercise, type DraftLease, type ExerciseModel, type PilotPolicy } from './engine'
import { requireActive } from './job-store'
import { assess, canonicalId } from './lead'
import { requireReview } from './review'

type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
type Link=NonNullable<Assignment['link']>
type Scope=NonNullable<Awaited<ReturnType<CaseCreativeStore['resolve']>>>
type Current=Readonly<{
  actor:StaffScope; writerId:string; reviewerId:string; campaign:Omit<Campaign,'production'>
  scope:Omit<Scope,'ownerDb'|'planning'>; policy:PilotPolicy;salesRequestId?:string
}>
export interface CreativeHost extends Pick<CaseCreativeStore,'accounting'|'report'|'measurement'> {
  db:Database & Transaction
  planning:CreativePlanReader
  quota?:CreativeQuotaReader|null
  assignedClaim?:AssignedClaim
  // Resolve the current duty from the authenticated session and the
  // original registration. Holds stay possible after a campaign stop.
  resolveRecovery:ResolveCreativeRecovery
  // One server-resolved case per request. For writes, authenticate the
  // operator independently, then pin the CRM owner, marketing assignment,
  // selection, creative use rights and contact grant before the job rows.
  resolve(db:Transaction,lock:boolean):Promise<Current|null>
}

type Identity=Readonly<{
  campaignId:string;campaignRevision:number;dealId:string;intakeId:string;leadId:string
  clientId:string;contactId:string;requestId:string;revision:number;writerId:string;reviewerId:string
  directorId:string;attempt:number;rootId:string;authority:string
}>
type Stored=Identity & Readonly<{
  version:number;link:Link|null;binding:string;copy:Saved|null;units:number|null
}>
type Row=DraftLease & Readonly<{id:string;data:Stored;started:number|null}>
type Frame={current:Current;job:JobRequest;key:Identity;root:Row;row:Row;at:number}
const digest=(x:unknown)=>createHash('sha256').update(stableRecord(x)).digest('hex')
function need(ok:unknown):asserts ok{
  if(!ok)throw Error('制作の元依頼・担当・利用許諾・原稿の保存先を確認してください')
}
function immutable():never{throw Error('制作の登録と審査は元の依頼から行ってください')}
function same(a:unknown,b:unknown){return stableRecord(a)===stableRecord(b)}
function project(c:Current) {
  const {writerId,reviewerId,campaign}=c
  return {writerId,reviewerId,campaign:{...campaign,production:null},version:1,link:null} satisfies Assignment
}
function coordinates(c:Current,rootId:string,attempt:number):Identity {
  const {writerId,reviewerId,campaign:{id:campaignId,revision:campaignRevision,directorId},
    scope:{event,target:{dealId,requestId:intakeId,lead,evidenceVersion}}}=c
  const {leadId,clientId,contactId}=lead
  const job=creativeTicket(event,writerId,campaignId)
  need(same(event.lead,lead)&&campaignId===c.scope.campaignId&&Number.isSafeInteger(campaignRevision)&&
    campaignRevision>0&&Number.isSafeInteger(evidenceVersion)&&evidenceVersion>0&&
    [dealId,intakeId,leadId,clientId,contactId,rootId,directorId,reviewerId].every(canonicalId)&&
    new Set([campaignId,job.request_id,leadId,intakeId,dealId]).size===5&&
    new Set([writerId,directorId,reviewerId]).size===3&&c.policy.disabled===false)
  return {campaignId,campaignRevision,dealId,intakeId,leadId,clientId,contactId,requestId:event.eventId,
    revision:event.revision,writerId,reviewerId,directorId,attempt,rootId,
    authority:digest([creativeSelection(project(c)),c.policy,evidenceVersion])}
}
function live(c:Current){
  requireActive(c.campaign.invalidated,c.scope.invalidated)
  need(c.scope.source.campaignId===c.campaign.id)
}

async function principal(host:CreativeHost,db:Transaction,lock:boolean){
  const c=await host.resolve(db,lock)
  need(c)
  live(c)
  checkCreativeCommit(db,()=>live(c))
  const {actor,writerId,reviewerId,campaign:{directorId}}=c
  need(actor.role==='sales'?actor.actorId===writerId:actor.role==='admin'&&
    [reviewerId,directorId].includes(actor.actorId))
  const people=await db.query<{id:string;role:string}>(`
    select id,role::text as role from public.profiles
    where auth.uid()=$1 and id in ($1,$2,$3)
      and current_setting('transaction_isolation')='read committed'
    order by id ${lock?'for share nowait':''}`,[writerId,reviewerId,directorId])
  need(people.rows.length===3&&[writerId,reviewerId,directorId].every((id,i)=>
    people.rows.some(p=>p.id===id&&p.role===(i===0?'sales':'admin'))))
  return c
}

// Lock the original before a correction. A duplicate origin or more than
// one correction is a conflict. Never guess a winner by newest timestamp.
async function chain(db:Transaction,c:Current,lock:boolean){
  const {rows}=await db.query<Row>(`
    select id::text,kind,owner_id,request_id,source_id,revision::int,status,attempts,result_id,
           lease_until::text,floor(extract(epoch from started_at)*1000)::float8 as started,
           creative_archive as data
      from bao_jobs.work where kind='draft' and source_id=$1 and auth.uid()=$2
      order by revision,id limit 3 ${lock?'for update nowait':''}`,[c.campaign.id,c.writerId])
  need(rows.length<=2)
  for(const r of rows){
    const a=r.data
    need(a&&a.campaignId===r.source_id&&a.writerId===r.owner_id&&r.owner_id===c.writerId&&
      a.revision===r.revision&&a.requestId===r.request_id&&a.attempt===r.attempts&&
      a.rootId===rows[0].request_id&&a.campaignId===c.campaign.id&&
      a.campaignRevision===c.campaign.revision&&a.directorId===c.campaign.directorId&&
      a.reviewerId===c.reviewerId&&a.dealId===c.scope.target.dealId&&
      ((r.status==='done'&&r.result_id===r.request_id&&a.copy&&a.binding&&a.units!==null)||
        (r.status!=='done'&&r.result_id===null&&!a.copy&&a.units===null)))
  }
  if(rows.length){
    const root=rows[0].data
    need(root.version>=1&&Number.isSafeInteger(root.version)&&
      (root.link?root.link.history?.length===root.version-1:root.version===1))
    if(rows.length===2){
      const next=rows[1].data,prior=root.copy?.assessment
      need(prior&&prior.decision==='revise'&&prior.requestId===root.requestId&&
        next.revision>root.revision&&next.link===null&&next.version===0&&
        next.authority===root.authority&&(!next.copy||same(next.copy.prior,prior)))
    }
  }
  return rows
}
function matches(r:Row,key:Identity){
  return Object.entries(key).every(([k,v])=>r.data[k as keyof Identity]===v)
}
function creativeBinding(c:Current,job:JobRequest,stamp:string):Binding{
  return {job,policy:c.policy,reviewerId:c.reviewerId,assignment:'marketing',stamp}
}
async function frame(db:Transaction,c:Current,lock:boolean):Promise<Frame>{
  const rows=await chain(db,c,lock),root=rows[0],row=rows.at(-1)
  need(root&&row&&!['review','failed'].includes(row.status))
  const key=coordinates(c,root.request_id,row.attempts)
  need(matches(row,key))
  const job=creativeTicket(c.scope.event,c.writerId,c.campaign.id)
  // Even before drafting, the selected SKU and version alone cannot
  // establish that the contents still match the original request.
  const {record,product}=await c.scope.source.current()
  const bound=creativeBinding(c,job,stableRecord([record,product]))
  need(row.data.binding===digest(bindingRecord(bound)))
  return {current:c,job,key,root,row,at:await databaseTime(db)}
}
// Private adapter. The operator and current writer come from principal()
// inside this transaction. A caller can never supply a replacement archive.
// #11 builds it from a typed change and requires the exact previous record.
type Mutation=
  | {action:'register';input:Identity & Pick<Stored,'binding'>}
  | {action:'produce';input:{copy:Saved;units:number}}
  | {action:'assess';input:{assessment:NonNullable<Saved['assessment']>;read:number}}
  | {action:'advance';input:Link}

async function commitCreative(tx:Transaction,c:Current,previous:Pick<Row,'id'|'attempts'|'status'> & {data:Stored|null},
  operation:Mutation,next:Stored){
  live(c)
  const {data,status,attempts,id}=previous
  const {rows}=await tx.query<{id:string;data:Stored}>(
    'select id::text,data from bao_jobs.write_creative($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb)',
    [id,status,attempts,data===null?null:JSON.stringify(data),c.actor.actorId,operation.action,JSON.stringify(operation.input)])
  need(rows.length===1&&rows[0].id===id&&same(rows[0].data,next))
  live(c)
  return rows[0].data
}

function projection(tx:Transaction,f:Frame){
  const {current:c,root,row,job}=f
  const {event,source}=c.scope
  const refresh=async()=>{
    const active=await frame(tx,c,false)
    need(same(active.root,root)&&same(active.row,row)&&same(active.job,job))
    live(c)
    return active
  }
  const archive:GrowthArchive={
    async read(binding){
      const latest=await refresh()
      const {copy,binding:stamp}=latest.row.data
      need(copy?.times&&stamp===digest(bindingRecord(binding))&&copy.attempt===1&&
        copy.draft.requestId===job.request_id&&copy.times.started===row.started)
      const saved=structuredClone({...copy,times:{...copy.times,read:latest.at}})
      need(receiptInOrder(saved))
      return saved
    },
    observe:immutable,decide:immutable,reserve:immutable,finish:immutable,hold:immutable,assess:immutable,
  }
  const current={...source,archive,async lookup(ticket:JobRequest){
    need(same(ticket,job))
    const {status,lease_until,result_id,attempts}=(await refresh()).row
    return {...job,status,lease_until,result_id,attempts}
  }}
  const production=row.status==='done'?{owner:{role:'sales' as const,actorId:c.writerId},
    source:current,policy:c.policy,event,previous:row.data.copy!.previous,basedOn:c.campaign.choice,outcome:null}:null
  const assigned:Assignment={writerId:c.writerId,reviewerId:c.reviewerId,version:root.data.version,
    link:structuredClone(root.data.link),campaign:{...c.campaign,production}}
  return {actor:c.actor,scope:{...c.scope,source:current},assigned}
}

function connectStorage(host:CreativeHost,reviewQuota?:CreativeQuotaReader){
  async function view(tx:Transaction,f:Frame){
    const result=projection(tx,f)
    if(!reviewQuota)return result
    const {current:c,row,root}=f
    // A completed correction is the only review target. Its original and
    // its own charge must both belong to the first attempt of their ticket.
    need(c.actor.role==='admin'&&c.actor.actorId===c.reviewerId&&typeof c.salesRequestId==='string'&&canonicalId(c.salesRequestId)&&
      root.id!==row.id&&root.status==='done'&&row.status==='done'&&
      root.attempts===1&&root.data.copy?.attempt===1&&row.attempts===1&&row.data.copy?.attempt===1&&
      root.data.units!==null&&row.data.units!==null&&host.quota===reviewQuota)
    checkDraft(row,f.job,1)
    const cost=await checkQuota(reviewQuota,tx,f,row.data.units)
    const reviewEvidence={
      version:digest([c.salesRequestId,root.id,row.id,cost.initialReceipt,cost.receipt]),
      current(at:number){need(host.quota===reviewQuota);cost.current(at)},
    }
    return {...result,assigned:{...result.assigned,reviewEvidence}}
  }
  const frames=new WeakMap<Transaction,Frame>()
  const storage:CreativePersistence={
    transaction:run=>host.db.transaction(run),
    async pin(tx,dealId,id){
      const c=await principal(host,tx,true)
      need(id===c.campaign.id&&dealId===c.scope.target.dealId)
      const sealed=await frame(tx,c,true)
      frames.set(tx,sealed)
      return view(tx,sealed)
    },
    async assess(tx,review){
      const sealed=frames.get(tx)
      need(sealed)
      const {current:c,row}=sealed
      const {copy,binding}=row.data
      const {assessment,attempt}=review
      need(c.actor.role==='admin'&&c.actor.actorId===c.reviewerId&&c.reviewerId===assessment.reviewerId&&
        row.status==='done'&&row.attempts===attempt&&attempt===1&&copy?.times&&!copy.assessment&&
        assessment.requestId===row.request_id&&digest(bindingRecord(review.binding))===binding&&
        sealed.root.data.link?.stage==='submitted'&&sealed.root.data.link.edition.requestId===row.request_id)
      requireReview(assessment)
      const current={...copy,assessment,times:{...copy.times,recorded:assessment.at,read:await databaseTime(tx)}}
      need(receiptInOrder(current))
      live(c)
      const data=await commitCreative(tx,c,row,{action:'assess',input:{assessment,read:current.times.read}},
        {...row.data,copy:current})
      sealed.row={...row,data}
      if(sealed.row.id===sealed.root.id)sealed.root=sealed.row
      return 1
    },
    async replace(tx,campaignId,version,link){
      const sealed=frames.get(tx)
      need(sealed)
      const {root,current:c}=sealed
      need(c.campaign.id===campaignId&&root.data.version===version&&link.history?.length===version&&
        link.history.at(-1)?.actorId===c.actor.actorId&&link.history.at(-1)?.fromVersion===version)
      live(c)
      await commitCreative(tx,c,root,{action:'advance',input:link},{...root.data,version:version+1,link})
      return 1
    },
  }
  return createCaseCreativeStore({
    async resolve(actor,dealId){
      const c=await principal(host,host.db,false)
      need(c.scope.target.dealId===dealId&&same(actor,c.actor))
      return {...c.scope,ownerDb:host.db}
    },
    async current(actor,campaignId){
      const c=await principal(host,host.db,false)
      need(c.campaign.id===campaignId&&same(actor,c.actor))
      const entity=await frame(host.db,c,false)
      return (await view(host.db,entity)).assigned
    },
    report:host.report?.bind(host),measurement:host.measurement?.bind(host),
    get accounting(){return host.accounting},
  },storage,host.planning)
}

// Store only a fingerprint of the product, grant, source event and policy.
// Control of the brief and access to the customer record are independent.
async function authority(host:CreativeHost,tx:Transaction,c:Current,rootId:string){
  need(c.actor.actorId===c.writerId&&c.actor.role==='sales')
  const assigned=project(c)
  const projectCheck=await checkCreativeCase({...c.scope,ownerDb:tx,
    planning:{actor:c.actor,reader:host.planning}},assigned)
  const {source,event}=c.scope
  const job=creativeTicket(event,c.writerId,c.campaign.id)
  const {record,product}=structuredClone(await source.current())
  const input=draftInput(product,record,'marketing',c.policy.knowledge,await databaseTime(tx))
  need(record.ownerId===c.writerId&&record.reviewerId===c.reviewerId&&input.purpose===c.campaign.choice.purpose)
  const binding=creativeBinding(c,job,stableRecord([record,product]))
  const series=[...projectCheck.series]
  // An explicit revision stays with the brief and the prior return.
  series[2]=rootId
  const selection=digest([creativeSelection(assigned),series])
  async function confirm(){
    await projectCheck.reread()
    const now=await databaseTime(tx)
    projectCheck.current(now)
    const latest=await source.current()
    need(stableRecord([latest.record,latest.product])===binding.stamp)
    projectCheck.current(await databaseTime(tx))
    checkCreativeCommit(tx,at=>projectCheck.current(at))
    live(c)
  }
  return {selection,job,binding,input,confirm,score:assess(record.ratings).points}
}
const params=(job:JobRequest)=>[job.owner_id,job.request_id,job.source_id,job.revision]

async function register(host:CreativeHost,tx:Transaction){
  const c=await principal(host,tx,true)
  const rows=await chain(tx,c,true)
  const first=rows[0],request=c.scope.event.eventId
  const rootId=first?.request_id??request
  const key=coordinates(c,rootId,0)
  const owner=await authority(host,tx,c,rootId)
  const existing=rows.at(-1)
  if(existing&&existing.request_id===request){
    need(existing.data.binding===digest(bindingRecord(owner.binding))&&
      matches(existing,{...key,attempt:existing.attempts})&&
      (!first.data.link||first.data.link.selection===owner.selection))
    await owner.confirm()
    return 'existing' as const
  }
  if(first){
    const prior=first.data.copy?.assessment
    need(rows.length===1&&first.data.link?.stage==='returned'&&first.data.link.selection===owner.selection&&
      first.data.authority===key.authority&&first.data.revision<key.revision&&
      prior?.decision==='revise'&&prior.reviewerId===c.reviewerId&&prior.requestId===rootId&&
      first.data.link.edition.requestId===rootId&&digest(prior)===first.data.link.assessment)
  }
  const result=await tx.query<{id:string}>('select bao_jobs.enqueue_draft($1,$2,$3,$4)::text as id',params(owner.job))
  need(result.rows.length===1&&result.rows[0].id)
  const input={...key,binding:digest(bindingRecord(owner.binding))}
  const data:Stored={...input,version:first?0:1,link:null,copy:null,units:null}
  await commitCreative(tx,c,{id:result.rows[0].id,status:'queued',attempts:0,data:null},
    {action:'register',input},data)
  const stored=await frame(tx,c,true)
  need(same(stored.row.data,data)&&stored.root.request_id===rootId)
  await owner.confirm()
  return 'registered' as const
}

async function intent(host:CreativeHost,tx:Transaction,f:Frame){
  const {current:c,root,row}=f
  const facts=await authority(host,tx,c,root.request_id)
  need(row.data.binding===digest(bindingRecord(facts.binding))&&facts.selection===root.data.link?.selection&&
    root.data.link.stage===(row.id===root.id?'briefed':'returned'))
  const prior=row.id===root.id?null:root.data.copy!.assessment
  if(prior)need(prior.decision==='revise'&&prior.reviewerId===c.reviewerId&&
    root.data.link.stage==='returned'&&digest(prior)===root.data.link.assessment)
  return {...facts,prior,seal:digest([bindingRecord(facts.binding),f.key,facts.input,facts.selection,
    root.data.version,root.data.link,prior,same(row,root)])}
}

function quotaTarget({row,job,key}:Frame){
  const {rootId,campaignRevision,authority}=key
  return {job,jobId:row.id,attempt:row.attempts,rootId,campaignRevision,authority,binding:row.data.binding}
}

// Use the original #11 row and its archived binding on every correction.
// The revised CRM event cannot supply the first job or its consumed units.
function checkQuota(read:CreativeQuotaReader,tx:Transaction,f:Frame,units:number|null){
  const {current:c,row,root}=f
  const target=quotaTarget(f)
  if(root.id===row.id)return verifyCreativeQuota(read,tx,target,c.policy,units)
  const {kind,owner_id,source_id,request_id,revision}=root
  const job={kind,owner_id,source_id,request_id,revision}
  checkDraft(root,job,1)
  need(root.data.copy?.attempt===1&&root.data.units!==null&&
    (!row.data.copy||row.data.copy.previous===request_id)&&root.data.intakeId===row.data.intakeId&&
    root.data.leadId===row.data.leadId&&root.data.clientId===row.data.clientId&&root.data.contactId===row.data.contactId)
  const {draft}=root.data.copy
  need(draft.requestId===request_id&&draft.revision===revision&&draft.writerId===owner_id)
  const original=quotaTarget({...f,row:root,key:root.data,job})
  return verifyCreativeQuota(read,tx,target,c.policy,units,{target:original,units:root.data.units})
}

function dispatchReceipt({row,key}:Frame){
  const {dealId,campaignRevision,rootId,writerId,campaignId,requestId,revision}=key
  return {dealId,campaignRevision,rootId,ownerId:writerId,sourceId:campaignId,requestId,revision,jobId:row.id}
}

// Synthetic planner only. Acquisition is committed before model work.
// A lost acknowledgement leaves the same receipt for lookup, never a retry.
async function produce(host:CreativeHost,read:CreativeHost['quota'],assigned:AssignedClaim|undefined,
  engine:AgentExercise,model:ExerciseModel<DraftInput>){
  // A quota reader alone does not appoint a worker. The only unassigned
  // path is the isolated synthetic rehearsal. Never downgrade a binding.
  const bound=()=>host.assignedClaim===assigned&&host.quota===read&&
    (assigned===undefined?process.env.BAO_TEST_STACK==='isolated'&&(read===undefined||typeof read==='function'):
      isAssignedClaim(assigned)&&typeof read==='function')
  need(bound())
  const claim=await host.db.transaction(async tx=>{
    const c=await principal(host,tx,true)
    need(c.actor.role==='sales'&&same(c.policy,engine.policy)&&!engine.stopped&&
      model.kind==='synthetic'&&model.version===c.policy.model)
    const first=await frame(tx,c,true)
    if(first.row.status!=='queued')return null
    need(first.row.attempts===0&&bound())
    const signals=[c.scope.invalidated,c.campaign.invalidated]
    if(assigned!==undefined){
      const acquired=await assigned(tx,dispatchReceipt(first))
      if(!acquired)return null
      need(acquired.id===first.row.id)
      signals.push(acquired.invalidated)
    }else{
      const result=await tx.query<{id:string}>(
        'select id::text from bao_jobs.claim_draft($1,$2,$3,$4)',params(first.job))
      if(result.rows.length===0)return null
      need(result.rows.length===1&&result.rows[0].id===first.row.id)
      if(read)recordRehearsalClaim(tx,first.job.request_id)
    }
    const active=await frame(tx,c,true)
    const target=await intent(host,tx,active)
    const permit=read&&await checkQuota(read,tx,active,null)
    await target.confirm()
    const now=await databaseTime(tx)
    permit?.current(now)
    need(bound()&&!engine.stopped)
    checkCreativeCommit(tx,()=>need(bound()&&!engine.stopped))
    const {id,attempts,lease_until,status,result_id}=active.row
    const lease={...active.job,attempts,lease_until,status,result_id}
    remainingLease(lease,active.job,now)
    return {lease,id,job:active.job,now,seal:target.seal,input:target.input,permit,
      prior:!!target.prior,scope:signals}
  })
  if(!claim)return 'lookup' as const
  const {job,lease,id,scope,prior}=claim
  const started=claim.permit?await databaseTime(host.db):claim.now
  claim.permit?.current(started)
  need(bound()&&started>=claim.now)
  requireActive(...scope)
  const text=await engine.run(job,lease,started,['creative:'+job.source_id+':'+(prior?'revision':'initial')],
    model,claim.input,answer=>renderPlan(claim.input,answer,prior))
  const used=engine.history.filter(r=>same(r.job,job)&&r.result==='received'&&r.attempt===1)
  need(used.length===1&&!engine.stopped)
  await host.db.transaction(async tx=>{
    const c=await principal(host,tx,true)
    const f=await frame(tx,c,true)
    const target=await intent(host,tx,f)
    const {row}=f
    need(!engine.stopped&&same(c.policy,engine.policy)&&row.id===id&&target.seal===claim.seal&&
      row.lease_until===lease.lease_until&&row.started!==null&&row.attempts===1&&row.data.copy===null)
    requireActive(...scope)
    need(bound())
    const actual=read&&await checkQuota(read,tx,f,used[0].units)
    need(actual?.reservation===claim.permit?.reservation&&actual?.initialReceipt===claim.permit?.initialReceipt)
    const now=await databaseTime(tx)
    claim.permit?.current(now)
    actual?.current(now)
    remainingLease(row,job,now)
    need(now>=started&&now>=Date.parse(c.scope.event.occurredAt))
    const saved:Saved={
      attempt:1,prior:target.prior,previous:target.prior?.requestId??null,assessment:null,
      draft:{requestId:job.request_id,revision:job.revision,writerId:job.owner_id,assignment:'marketing',
        text,score:target.score,at:now},
      times:{started:row.started,finished:now,recorded:null,handed:null,read:now},
    }
    need(receiptInOrder(saved))
    const binding=digest(bindingRecord(target.binding))
    need(binding===row.data.binding)
    const input={copy:saved,units:used[0].units}
    await commitCreative(tx,c,row,{action:'produce',input},{...row.data,...input})
    const done=await tx.query<{status:string}>("select bao_jobs.finish($1,$2,'done',$3) as status",
      [id,row.attempts,job.request_id])
    need(done.rows.length===1&&done.rows[0].status==='done')
    const current=await frame(tx,c,true)
    need(current.row.status==='done'&&same(current.row.data.copy,saved)&&current.row.data.binding===binding&&
      current.row.data.units===input.units)
    const verified=read&&await checkQuota(read,tx,current,input.units)
    need(verified?.receipt===actual?.receipt&&verified?.initialReceipt===actual?.initialReceipt)
    await target.confirm()
    if(verified){
      const at=await databaseTime(tx)
      need(at>=now)
      claim.permit?.current(at)
      actual?.current(at)
      verified.current(at)
    }
    need(bound()&&!engine.stopped)
    requireActive(...scope)
    checkCreativeCommit(tx,at=>{
      requireActive(...scope)
      need(bound()&&!engine.stopped)
      claim.permit?.current(at)
    })
  })
  return 'recorded' as const
}

export function connectCreativeCase(host:CreativeHost,dispatch?:ReturnType<typeof bindCreativeDispatch>){
  need(typeof window==='undefined'&&typeof host.resolveRecovery==='function')
  const {quota:read,assignedClaim}=host
  const recovery=connectCreativeRecovery(host.db,host.resolveRecovery.bind(host))
  return {
    store:connectStorage(host),
    reviewStore(){
      need(read&&host.quota===read&&isAppointedCreativeQuota(read))
      return connectStorage(host,read)
    },
    // This private selector describes the queued registration, not the
    // first attempt. The independent quota owner still supplies a reservation.
    // Acquisition rechecks it on its own transaction before starting work.
    async quotaRequest(){
      need(arguments.length===0&&host.assignedClaim===assignedClaim&&
        (assignedClaim===undefined?dispatch===undefined:dispatch?.claim===assignedClaim&&isAssignedClaim(assignedClaim)))
      const {target,verify}=await host.db.transaction(async tx=>{
        const c=await principal(host,tx,false)
        need(c.actor.role==='sales')
        const first=await frame(tx,c,false)
        const {row}=first
        need(row.status==='queued'&&row.attempts===0&&row.started===null&&row.lease_until===null&&
          typeof row.id==='string'&&/^[1-9]\d*$/.test(row.id))
        const grant=await intent(host,tx,first)
        await grant.confirm()
        // Match the retained ticket on this writer. No worker pin, quota
        // reservation or acquisition is authorised by this lookup.
        const original=await dispatch?.match(tx,dispatchReceipt(first))
        const verify=()=>{
          need(host.assignedClaim===assignedClaim&&dispatch?.claim===assignedClaim)
          original?.current()
        }
        checkCreativeCommit(tx,verify)
        const current=await principal(host,tx,false)
        need(current.actor.role==='sales'&&current.writerId===c.writerId&&current.salesRequestId===c.salesRequestId)
        const last=await frame(tx,current,false)
        need(same(first.row,last.row)&&same(first.root,last.root))
        live(c)
        live(current)
        verify()
        return {target:quotaTarget(last),verify}
      })
      verify()
      return target
    },
    register:()=>host.db.transaction(tx=>register(host,tx)),
    produce:(engine:AgentExercise,model:ExerciseModel<DraftInput>)=>produce(host,read,assignedClaim,engine,model),
    // These are private worker projections. The case UI uses handoff.open().
    lookup:()=>host.db.transaction(async tx=>{
      const c=await principal(host,tx,false)
      const f=await frame(tx,c,false)
      const grant=await authority(host,tx,c,f.root.request_id)
      need(f.row.data.binding===digest(bindingRecord(grant.binding))&&
        (!f.root.data.link||grant.selection===f.root.data.link.selection))
      const actual=read&&f.row.status==='done'
        ?await checkQuota(read,tx,f,f.row.data.units):null
      if(actual){
        const latest=await frame(tx,c,false)
        need(same(latest.root,f.root)&&same(latest.row,f.row))
      }
      await grant.confirm()
      if(actual)actual.current(await databaseTime(tx))
      need(host.quota===read)
      live(c)
      return {requestId:f.row.request_id,stage:f.root.data.link?.stage??'selected',
        amountJpy:actual?.amountJpy??null,
        status:f.row.status,attempt:f.row.attempts,version:f.root.data.version,units:f.row.data.units}
    }),
    lookupRecovery:recovery.lookup,
    recover:recovery.recover,
  }
}
