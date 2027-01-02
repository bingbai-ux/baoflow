// Private case service. Pin the set of issuers, never the data they return.
// Each owner still reads its own current original on the supplied transaction.
import { staffForLeads } from '../leads/repository'
import { caseCampaign, type CampaignCaseDisplay, type CampaignSummarySource } from './campaign-case'
import { stableRecord } from './archive'
import { bindAssignedDraftPin, readAssignedDraftOriginal, type AssignedDraftSources, type CreativeDispatch } from './creative-assigned'
import { connectCreativeService } from './creative-owner'
import { appointedCreativeQuota, type CreativeQuotaReader } from './creative-quota'
import type { RecoveryRoster } from './creative-recovery'
import { checkCreativeCommit, type CreativeSession } from './creative-transaction'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import type { SalesQuota } from './sales-quota'

type Service=Parameters<typeof connectCreativeService>[1]
type IssuedDispatch=Pick<CreativeDispatch,'original'|'claimAssignedDraft'> & Readonly<{
  sources:AssignedDraftSources|null;pin?:never
}>
export type CreativeIssuer=Readonly<{
  dealId:string
  service:Omit<Service,'dispatch'> & {dispatch:IssuedDispatch;quota:CreativeQuotaReader}
  roster:RecoveryRoster
  // Invalidate on owner replacement, even on a temporary change. This
  // signal is separate from a worker's right to start a particular job.
  invalidated:AbortSignal
}>

// Read-only projection of the independent appointment owner's existing
// records. Invalidate on any change, including an undo, through commit ACK.
type Expense=NonNullable<SalesQuota['expense']>
export type CreativeReviewAppointment=Readonly<{
  dealId:string;campaignId:string;reviewerId:string;ownerId:string;directorId:string
  salesRequestId:string;requestId:string;permitId:string;permitRevision:number
  initialExpense:Expense;revisedExpense:Expense;invalidated:AbortSignal
}>

// A review never starts a worker or restarts a job. The independent
// reviewer uses the existing completed draft and its registered assignment.
export type CreativeReviewIssuer=Pick<CreativeIssuer,'dealId'|'invalidated'> & Readonly<{
  service:Pick<CreativeIssuer['service'],'planning'|'writer'|'current'|'quota'|'retain'>
  appointment?:()=>CreativeReviewAppointment|null
}>

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('制作の受付・担当・権利・費用の発行元を再確認してください')
}

// read() returns the current server binding synchronously, without I/O.
// Reopening after a lost ACK still requires the original, an independent
// recovery appointment and the existing retained database decision.
export function connectIssuedCreativeService(session:CreativeSession,dealId:string,
  read:()=>CreativeIssuer|null,identify?:Parameters<typeof connectCreativeService>[3]){
  check(typeof window==='undefined'&&canonicalId(dealId))
  const issued=read()
  check(issued&&issued.dealId===dealId&&issued.service?.dispatch&&issued.service.planning&&issued.roster)
  const {service,roster}=issued
  const {dispatch}=service
  check(!('pin' in dispatch)&&'sources' in dispatch)
  const {sources}=dispatch
  const {guarded,active,bindings}=bindOwners(issued,dealId,read,()=>{
    check(issued.roster===roster&&service.dispatch===dispatch)
    return [dispatch.original,dispatch.claimAssignedDraft,roster.original,roster.pin,roster.stopped]
  })
  // A new appointment/retirement provider requires a fresh opening to
  // start work. It cannot revoke a separately authorised receipt lookup.
  const pin=bindAssignedDraftPin(sources,()=>dispatch.sources===sources&&!('pin' in dispatch))
  const selected:CreativeDispatch={
    original:guarded(readAssignedDraftOriginal(dispatch.original.bind(dispatch))),
    pin:guarded(pin),
    claimAssignedDraft:dispatch.claimAssignedDraft,
  }
  return connectCreativeService(session,{
    ...service,...bindings,
    get dispatch(){active();return selected},
    get publication(){active();return service.publication},
    get quota(){active();return bindings.quota},
  },dealId,identify,{
    original:guarded(roster.original.bind(roster)),pin:guarded(roster.pin.bind(roster)),
    stopped:guarded(roster.stopped.bind(roster)),
  })
}

// The appointment records the two editions, never their prices. The three
// private readers are already scoped by their owners and take no proposed
// review data. Each returns the same live edition until it is invalidated.
type ExpenseRef=Pick<Expense,'requestId'|'jobId'|'attempt'|'evidenceId'|'revision'>
type Mandate=Omit<CreativeReviewAppointment,'initialExpense'|'revisedExpense'> & Readonly<{
  initialExpense:ExpenseRef;revisedExpense:ExpenseRef
}>
type IssuedExpense=Readonly<{expense:Expense;invalidated:AbortSignal}>
export type CreativeReviewSources=Readonly<{
  appointment():Mandate|null
  initial():IssuedExpense|null
  revised():IssuedExpense|null
}>

export function bindCreativeReviewAppointment(sources:CreativeReviewSources|null,dealId?:string):NonNullable<CreativeReviewIssuer['appointment']>{
  const missing=()=>null
  if(typeof window!=='undefined'||!sources)return missing
  const {appointment,initial,revised}=sources
  if(typeof appointment!=='function'||typeof initial!=='function'||typeof revised!=='function'||initial===revised)return missing
  const grant=appointment.call(sources)
  if(!grant||dealId!==undefined&&grant.dealId!==dealId||
    !(grant.invalidated instanceof AbortSignal)||grant.invalidated.aborted)return missing
  const first=initial.call(sources),next=revised.call(sources)
  const matches=(ref:ExpenseRef,row:IssuedExpense)=>{
    if(!row.expense||!(row.invalidated instanceof AbortSignal)||row.invalidated.aborted)return false
    const {requestId,jobId,attempt,evidenceId,revision,ownerId}=row.expense
    return ownerId===grant.ownerId&&stableRecord(ref)===stableRecord({requestId,jobId,attempt,evidenceId,revision})
  }
  if(!first||!next||!matches(grant.initialExpense,first)||!matches(grant.revisedExpense,next))return missing
  const originals=[grant,first,next]
  const edition=stableRecord(originals),signals=originals.map(row=>row.invalidated)
  const changed=new AbortController(),invalidated=AbortSignal.any([...signals,changed.signal])
  const view=Object.freeze({...grant,initialExpense:first.expense,revisedExpense:next.expense,invalidated})
  // pinAppointment rechecks this binding through the existing writer's ACK.
  // appointedCreativeQuota still verifies both jobs on that transaction.
  return ()=>{
    if(invalidated.aborted)return null
    if(sources.appointment!==appointment||sources.initial!==initial||sources.revised!==revised||
      sources.appointment()!==grant||sources.initial()!==first||sources.revised()!==next||
      originals.some((row,i)=>row.invalidated!==signals[i])||stableRecord(originals)!==edition)changed.abort()
    return invalidated.aborted?null:view
  }
}

const reviewReaders=(service:CreativeReviewIssuer['service'])=>[
  service.writer,service.current,service.retain,service.quota,service.planning.plan,service.planning.permit,
]

// Bind once per authenticated opening. A new host, mandate or receipt
// requires a new binding even if the same edition is later restored.
export function bindCreativeReviewIssuer(host:Omit<CreativeReviewIssuer,'appointment'>,
  sources:CreativeReviewSources|null):CreativeReviewIssuer{
  const {dealId,service,invalidated:owner}=host
  check(typeof window==='undefined'&&canonicalId(dealId)&&owner instanceof AbortSignal)
  const {planning}=service,readers=reviewReaders(service)
  const read=bindCreativeReviewAppointment(owner.aborted?null:sources,dealId)
  const selected=read()
  const changed=new AbortController()
  const invalidated=AbortSignal.any([owner,selected?.invalidated??AbortSignal.abort(),changed.signal])
  const record=selected&&Object.freeze({...selected,invalidated})
  return Object.freeze({dealId,service,invalidated,appointment(){
    if(invalidated.aborted)return null
    try{
      if(host.dealId===dealId&&host.invalidated===owner&&host.service===service&&service.planning===planning&&
        reviewReaders(service).every((reader,i)=>reader===readers[i])&&
        read()===selected&&!invalidated.aborted)return record
    }catch(error){
      // A failed read cannot be healed by a later successful lookup on
      // this same opening. The case must resolve its owners again.
      changed.abort()
      throw error
    }
    changed.abort()
    return null
  }})
}

function pinAppointment(issued:CreativeReviewIssuer){
  // Every revised decision needs its own assignment. Worker recovery
  // appointments and historic sign-ins cannot authorize this read.
  const read=issued.appointment
  check(typeof read==='function')
  const record=read.call(issued)
  check(record)
  const {dealId,campaignId,reviewerId,ownerId,directorId,salesRequestId,requestId,permitId,permitRevision,
    initialExpense:first,revisedExpense:next,invalidated}=record
  const amount=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
  check(first&&next&&dealId===issued.dealId&&
    [dealId,campaignId,reviewerId,ownerId,directorId,salesRequestId,requestId,first.requestId,permitId].every(canonicalId)&&
    new Set([reviewerId,ownerId,directorId]).size===3&&new Set([salesRequestId,first.requestId,requestId]).size===3&&
    amount(permitRevision)&&permitRevision>0&&next.requestId===requestId&&
    first.jobId!==next.jobId&&first.evidenceId!==next.evidenceId&&
    [first,next].every(e=>e.confirmed===true&&e.ownerId===ownerId&&e.attempt===1&&
      typeof e.jobId==='string'&&/^[1-9]\d*$/.test(e.jobId)&&typeof e.evidenceId==='string'&&
      !!e.evidenceId&&e.evidenceId===e.evidenceId.trim()&&amount(e.revision)&&e.revision>0&&
      typeof e.model==='string'&&e.model.trim()&&amount(e.units)&&amount(e.amountJpy)))
  const version=stableRecord(record)
  return {record,active(){
    check(issued.appointment===read&&read.call(issued)===record&&record.invalidated===invalidated&&
      stableRecord(record)===version)
    requireActive(invalidated)
  }}
}

export type ReviewGuard=(actor:string,owner:string)=>boolean
export type KeepReviewGuard=(guard:ReviewGuard,beforeReply?:()=>Promise<void>)=>void
export function connectIssuedCreativeReview(session:CreativeSession,dealId:string,
  read:()=>CreativeReviewIssuer|null,identify?:Parameters<typeof connectCreativeService>[3],
  keep?:KeepReviewGuard){
  check(typeof window==='undefined'&&canonicalId(dealId))
  const issued=read()
  check(issued&&issued.dealId===dealId&&issued.service?.planning)
  const pin=pinAppointment(issued),a=pin.record
  const {bindings,active}=bindOwners(issued,dealId,read,()=>{
    pin.active()
    return []
  })
  // The existing storage readers still validate the full #11 chain, terms,
  // usage and grant. Only compare the independent appointment's coordinates.
  const quota=appointedCreativeQuota(bindings.quota,a.campaignId,a.initialExpense,a.revisedExpense)
  const assigned:ReviewGuard=(actor,owner)=>{
    active()
    return actor===a.reviewerId&&owner===a.ownerId
  }
  const desk=connectCreativeService(session,{
    ...bindings,get quota(){active();return quota},
    async current(tx,actor,id,lock){
      if(actor.role!=='admin'||actor.actorId!==a.reviewerId)return null
      const row=await bindings.current(tx,actor,id,lock)
      if(!row||row.assignment.reviewerId!==actor.actorId)return null
      check(id===a.dealId&&row.assignment.target.dealId===id&&row.assignment.ownerId===a.ownerId&&
        row.assignment.requestId===a.salesRequestId&&row.event.eventId===a.requestId&&
        row.campaign.directorId===a.directorId&&row.campaign.id===a.campaignId)
      return {...row,invalidated:AbortSignal.any([row.invalidated,a.invalidated])}
    },
    planning:{...bindings.planning,async plan(...args){
      const plan=await bindings.planning.plan(...args)
      check(plan&&plan.permitId===a.permitId&&plan.permitRevision===a.permitRevision)
      return plan
    }},
    async retain(tx,keys){
      check(keys.length===4&&keys.every(k=>k.campaignId===a.campaignId)&&
        keys.some(k=>k.kind==='assignment'&&k.dealId===a.dealId&&k.salesRequestId===a.salesRequestId&&k.requestId===a.requestId)&&
        keys.some(k=>k.kind==='rights'&&k.permitId===a.permitId&&k.permitRevision===a.permitRevision)&&
        [a.initialExpense,a.revisedExpense].every(expense=>keys.some(k=>k.kind==='quota'&&
          k.initialFor===(expense===a.initialExpense?a.requestId:undefined)&&k.requestId===expense.requestId&&
          k.expenseId===expense.evidenceId&&k.expenseRevision===expense.revision)))
      return bindings.retain(tx,keys)
    },
  },dealId,identify).reviewDesk(verify=>keep?.(assigned,verify))
  // The CRM and current login are read asynchronously. Retain the same
  // appointment and both expense editions through that last comparison.
  keep?.(assigned)
  return desk
}

// The statement selects accounting, never the approval or its appointment.
// Do not bind a dispatch, recovery roster or review authority to a case read.
export type CreativeCampaignIssuer=Pick<CreativeIssuer,'dealId'|'invalidated'> & Readonly<{
  service:CreativeReviewIssuer['service'] & Pick<Service,'approval'|'publication'|'assets'|'records'|'partnerEvidence'>
}>
type ResolveCampaign=(...args:Parameters<CampaignSummarySource>)=>Promise<Readonly<{
  session:CreativeSession;read:()=>CreativeCampaignIssuer|null
}>|null>

// Bind only the server-selected case and viewer. Each opening, including
// the breakdown, resolves the current login and issuer without caching a view.
export function connectCaseCampaign(dealId:string,actorId:string,resolve:ResolveCampaign|null,
  identify=staffForLeads):()=>Promise<CampaignCaseDisplay>{
  const source=resolve&&createIssuedCampaignSource(resolve,identify)
  return async function lookup(){
    if(arguments.length||!source)return {state:'hidden'}
    return caseCampaign(dealId,actorId,source,identify)
  }
}

export function createIssuedCampaignSource(resolve:ResolveCampaign,identify=staffForLeads):CampaignSummarySource{
  return async(login,dealId)=>{
    const actor=login.actor
    if(typeof window!=='undefined'||!canonicalId(actor)||!canonicalId(dealId))return null
    const source=await resolve(login,dealId)
    const issued=source?.read()
    if(!source||!issued||issued.dealId!==dealId||issued.invalidated.aborted)return null
    const {service}=issued
    const {approval,assets,records,publication,partnerEvidence}=service
    if(!publication)return null
    // Pin the actual readers, including optional appointments. Do not read
    // records.accounting: it cannot replace the separately issued statement.
    const readers=()=>[service.approval,service.assets,service.records,service.partnerEvidence,
      partnerEvidence?.history,partnerEvidence?.postings,partnerEvidence?.referral,
      partnerEvidence?.confirmedReorder,partnerEvidence?.review,partnerEvidence?.payments,
      approval?.approval,approval?.appointment,approval?.authority,approval?.permission,
      assets?.permissions,assets?.reviewUse,assets?.originals,assets?.content,
      records?.media,records?.attribution,records?.expenses,records?.drafts]
    const fixed=readers()
    const {bindings,guarded,active}=bindOwners(issued,dealId,()=>source.read(),()=>{
      check(readers().every((reader,i)=>reader===fixed[i]))
      return [service.publication]
    })
    const {summary}=connectCreativeService(source.session,{
      ...bindings,approval,assets,records,partnerEvidence,publication:guarded(publication.bind(service)),
    },dealId,guarded(async()=>{
      const current=await identify()
      return current?.actor===actor?current:null
    })).desk
    const read=guarded(summary)
    return {async summary(keep){
      try{return await read(current=>keep?.(()=>{active();return current()}))}
      catch{return {state:'hidden'} as const}
    }}
  }
}

function bindOwners(issued:CreativeReviewIssuer,dealId:string,read:()=>CreativeReviewIssuer|null,
  additional:()=>readonly unknown[]){
  const {service,invalidated}=issued
  const {planning,writer,current,quota,retain}=service
  const owners=()=>[...reviewReaders(service),...additional()]
  const bound=owners()
  check(bound.every(owner=>typeof owner==='function'))
  const active=()=>{
    check(read()===issued&&issued.dealId===dealId&&issued.invalidated===invalidated&&
      issued.service===service&&service.planning===planning&&owners().every((owner,i)=>owner===bound[i]))
    requireActive(invalidated)
  }
  function guarded<Args extends unknown[],T>(readOwner:(...args:Args)=>Promise<T>){
    return async(...args:Args)=>{
      active()
      const result=await readOwner(...args)
      active()
      return result
    }
  }
  active()
  const bindings:CreativeReviewIssuer['service']={
    quota:guarded(quota.bind(service)),
    planning:{plan:guarded(planning.plan.bind(planning)),permit:guarded(planning.permit.bind(planning))},
    writer:guarded(writer.bind(service)),
    current:guarded(current.bind(service)),
    async retain(tx,keys){
      active()
      const held=await retain.call(service,tx,keys)
      active()
      if(!held)return null
      const confirm=held.confirmed
      check(typeof confirm==='function')
      function retained(){
        active()
        check(held?.confirmed===confirm)
      }
      checkCreativeCommit(tx,retained)
      // Do not snapshot mutable ownership or approval coordinates. The
      // transaction owner must still detect their replacement through ACK.
      return {
        get transaction(){return held.transaction},
        get records(){return held.records},
        get invalidated(){return held.invalidated},
        confirmed(){
          retained()
          const result=confirm.call(held)
          retained()
          return result
        },
      }
    },
  }
  return {active,guarded,bindings}
}
