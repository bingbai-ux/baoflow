// Internal owner connection only. The administrator accepts a version before
// the sales operator can enqueue. Never grant a browser access to these calls.
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { bindIssuedCommunication, createCommunicationInbox, type CommunicationEdition,
  type CommunicationReader, type RecordedObservation, type ScheduledContact } from './communication'
import { CrmReadError } from './crm'
import { transactionPins, type Transaction } from './crm-save'
import { readSalesIntake } from './intake'
import { draftJob, draftReceipt, requireActive, type DraftAssignment, type DraftRegistry } from './job-store'
import { canonicalId } from './lead'
import { bindAssignedPartnerHistory, type AssignedPartnerEvidence } from './partner-orders'
import { createSalesCase, type SalesCaseFactory } from './sales-case'
import { createSalesStorage, type SalesStorageSource } from './sales-storage'
import { readSalesReceipts, type FollowAuthority } from './sales-follow'
import { createSalesRuntime, type SalesHost } from './sales-runtime'
import { createSalesWorkflow, type SalesRuntime } from './workflow'

type Delivery=Parameters<FollowAuthority['inspect']>[0]
type Records=NonNullable<Awaited<ReturnType<SalesStorageSource>>>
type Ticket=Readonly<{jobId:string;ownerId:string;requestId:string;attempt:number}>
type Recovery=NonNullable<Awaited<ReturnType<NonNullable<DraftRegistry['recovery']>>>>
type Concession=Readonly<{jobId:string;scope:Delivery;state:'unsent'|'unknown';evidenceId:string;invalidated:AbortSignal}>
type Connection=NonNullable<Awaited<ReturnType<SalesHost['ownerDb']>>>
export type AssignedSales=Pick<SalesHost,'evidence'|'planner'|'brandLibrary'|'policy'|'companyEvidence'> & {
  ownerId:string;dealId:string;db:Connection
  // Re-read all mutable inputs on this transaction. The revocation channel
  // covers changes while preparing a draft outside the transaction.
  current:(assignment:DraftAssignment)=>AbortSignal
  // Independent, transaction-local records. Pin the current facts through
  // commit. No remote I/O, supplied balances, receipt selection or retries.
  budget:(tx:Transaction,a:DraftAssignment)=>Promise<Omit<Records,'expense'>|null>
  expense:(tx:Transaction,ticket:Ticket)=>Promise<Records['expense']>
  recovery?:(tx:Transaction,ticket:Ticket)=>Promise<Omit<Recovery,'lease'>|null>
  // No adapter means lookup only. No evidence means outcome unknown.
  delivery:((tx:Transaction,scope:Delivery,jobId:string)=>Promise<Concession|null>)|null
  // The follow-up concession above is not a record of dispatch. Only an
  // independent, current attribution can link the handed draft to #9.
  communication?:CommunicationReader['original']|Parameters<typeof bindIssuedCommunication>[0]
  // A private, independently versioned link to the original handoff.
  // Invalidate on any change of assignment, licence or correspondence.
  scheduledContact?:(receipt:Readonly<{actorId:string;dealId:string;handoffId:string;scheduleId:string}>)=>
    Promise<ScheduledContact|null>
  partnerEvidence?:AssignedPartnerEvidence|null
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
function check(value:unknown):asserts value{
  if(!value)throw new CrmReadError('unavailable')
}

// Capture the registration once for both reads. A removed or replaced
// issuer must never reopen this assignment as a receipt-only consultation.
function communicationReader(source:AssignedSales):CommunicationReader['original']|undefined{
  const {communication,ownerId,dealId}=source
  if(communication===undefined)return undefined
  const read=typeof communication==='function'?communication:bindIssuedCommunication(communication)
  const current=()=>source.communication===communication&&source.ownerId===ownerId&&source.dealId===dealId
  return async key=>{
    if(!current()||key.actorId!==ownerId||key.target.dealId!==dealId)return null
    const record=await read.call(source,key)
    return current()?record:null
  }
}

// Called only after authenticating the independent administrator. The DB pins
// the consultation edition, owner, contact, permission and reviewer together.
export async function acceptSalesAssignment(tx:Transaction,a:DraftAssignment){
  check(typeof window==='undefined')
  const frozen=structuredClone(a)
  draftJob(frozen)
  const {rows}=await tx.query<{id:string}>('select bao_evidence.assign_sales($1::jsonb) as id',[frozen])
  check(rows.length===1&&rows[0].id===frozen.requestId&&same(a,frozen))
  return frozen.requestId
}

// The private resolver supplies one existing sales assignment, never a
// creative grant. Keep the same owner readers across lookup, reservation,
// settlement and recovery. current() must invalidate on any replacement,
// including change then undo, until the database owner decides the write.
export function bindIssuedSales(original:DraftAssignment,read:()=>AssignedSales|null):AssignedSales{
  check(typeof window==='undefined')
  const assignment=structuredClone(original)
  draftJob(assignment)
  const source=read()
  check(source&&source.ownerId===assignment.ownerId&&source.dealId===assignment.target.dealId)
  const {db,ownerId,dealId,current,budget,expense,recovery,evidence,policy,planner,brandLibrary,delivery,scheduledContact}=source
  const communication=communicationReader(source)
  const partner=source.partnerEvidence
  const owners=()=>[source.current,source.budget,source.expense,source.recovery,source.evidence,
    source.delivery,source.communication,source.scheduledContact,source.brandLibrary,db.query,db.transaction,planner.generate,
    'companyEvidence' in source,source.companyEvidence,source.companyEvidence?.declaration,source.companyEvidence?.company]
  const bound=owners(),terms=stableRecord([policy,planner.kind,planner.version])
  const revoked=current.call(source,structuredClone(assignment))
  const active=()=>{
    requireActive(revoked)
    check(read()===source&&source.ownerId===ownerId&&source.dealId===dealId&&source.db===db&&
      source.policy===policy&&source.planner===planner&&stableRecord([policy,planner.kind,planner.version])===terms&&
      same(original,assignment)&&owners().every((fn,i)=>fn===bound[i]))
    requireActive(revoked)
  }
  active()
  // The guards live only during the owner's transaction. Keep its actual
  // connection and locks. Do not open a second connection or retry on loss.
  const pending=transactionPins<Set<AbortSignal>>()
  const pins=(tx:Transaction)=>{
    active()
    const signals=pending.get(tx)
    check(signals)
    requireActive(...signals)
    return signals
  }
  const connection:Connection={
    async query<T>(sql:string,args:(string|number)[]){
      active()
      const result=await db.query<T>(sql,args)
      active()
      return result
    },
    async transaction(run){
      active()
      const signals=new Set<AbortSignal>()
      let started=false
      const result=await db.transaction(async tx=>{
        check(!started)
        started=true
        return pending.run(tx,signals,async()=>{
          active()
          const value=await run(tx)
          pins(tx)
          return value
        })
      })
      check(started)
      active()
      requireActive(...signals)
      return result
    },
  }
  const match=(a:DraftAssignment)=>{active();check(same(a,assignment))}
  let jobId:string|undefined
  function ticket(tx:Transaction,t:Ticket){
    pins(tx)
    check(t.ownerId===ownerId&&t.requestId===assignment.requestId&&t.attempt===1&&/^[1-9]\d*$/.test(t.jobId))
    jobId??=t.jobId
    check(t.jobId===jobId)
  }
  return {
    ownerId,dealId,db:connection,policy,
    ...('companyEvidence' in source?{companyEvidence:source.companyEvidence}:{}),
    get partnerEvidence(){return partner&&read()===source&&source.partnerEvidence===partner?partner:null},
    current(a){
      match(a)
      const signal=current.call(source,a)
      active()
      requireActive(signal)
      return AbortSignal.any([revoked,signal])
    },
    async budget(tx,a){
      match(a)
      pins(tx)
      const row=await budget.call(source,tx,a)
      pins(tx)
      return row
    },
    async expense(tx,t){
      ticket(tx,t)
      const row=await expense.call(source,tx,t)
      pins(tx)
      check(!row||row.jobId===jobId&&row.requestId===assignment.requestId&&row.ownerId===ownerId&&row.attempt===1)
      return row
    },
    recovery:recovery?async(tx,t)=>{
      ticket(tx,t)
      const duty=await recovery.call(source,tx,t)
      const signals=pins(tx)
      if(!duty)return null
      check(duty.jobId===jobId&&canonicalId(duty.operatorId)&&duty.operatorId!==ownerId)
      requireActive(duty.revoked)
      signals.add(duty.revoked)
      return duty
    }:undefined,
    delivery:delivery?async(tx,scope,id)=>{
      match(scope.assignment)
      ticket(tx,{ownerId,requestId:scope.assignment.requestId,jobId:id,attempt:1})
      const row=await delivery.call(source,tx,scope,id)
      const signals=pins(tx)
      if(row){requireActive(row.invalidated);signals.add(row.invalidated)}
      return row
    }:null,
    async evidence(a){
      match(a)
      const item=await evidence.call(source,a)
      active()
      return item
    },
    planner:{...planner,async generate(input,signal){
      active()
      const result=await planner.generate(input,AbortSignal.any([revoked,signal]))
      active()
      return result
    }},
    brandLibrary:brandLibrary?async(actor,a)=>{
      match(a)
      const value=await brandLibrary.call(source,actor,a)
      active()
      return value
    }:undefined,
    scheduledContact:scheduledContact?async receipt=>{
      active()
      check(receipt.actorId===ownerId&&receipt.dealId===dealId&&receipt.handoffId===assignment.requestId)
      const row=await scheduledContact.call(source,receipt)
      active()
      return row&&{...row,invalidated:AbortSignal.any([revoked,row.invalidated])}
    }:undefined,
    communication:communication?async key=>{
      active()
      check(key.actorId===ownerId&&key.draftId===assignment.requestId&&same(key.target,assignment.target))
      // The issuer may hand each read its own withdrawal signal. Keep
      // both observations live, even when the same grant is restored.
      const signal=current.call(source,structuredClone(assignment))
      requireActive(signal)
      active()
      const value=await communication(key)
      active()
      requireActive(signal)
      return value&&{...value,invalidated:AbortSignal.any([revoked,signal,value.invalidated])}
    }:undefined,
  }
}

// The same private receipt must support both consuming the concession and
// reading its saved follow. Check the handoff without selecting any copy.
const handed=`
  j.kind='draft' and j.request_id=k.id and j.owner_id=auth.uid()
  and j.owner_id::text=k.payload->>'ownerId' and j.source_id::text=k.payload#>>'{target,lead,leadId}'
  and j.revision::text=k.payload#>>'{target,lead,version}'
  and j.status='done' and j.result_id=k.id and j.attempts=1
  and j.sales_archive @> '{"state":"received","withdrawn":false,"attempt":1}'::jsonb
  and j.sales_archive->>'jobId'=j.id::text and j.sales_archive->>'requestId'=k.id::text
  and j.sales_archive->>'clientId'=k.payload#>>'{target,lead,clientId}'
  and jsonb_typeof(j.sales_archive->'handed')='number'
  and j.sales_archive#>>'{assessment,requestId}'=k.id::text
  and j.sales_archive#>>'{assessment,reviewerId}'=k.actor::text
  and j.sales_archive#>>'{assessment,decision}'='recommend'`

export function connectAssignedSales(source:AssignedSales){
  const {db,ownerId,dealId,current,delivery}=source
  check(typeof window==='undefined'&&canonicalId(ownerId)&&canonicalId(dealId))
  const match=(a:DraftAssignment)=>{
    draftJob(a)
    check(a.ownerId===ownerId&&a.target.dealId===dealId)
    const signal=current(structuredClone(a))
    requireActive(signal)
    return signal
  }
  // Only the same edition can be operated on. A following version is
  // readable solely to recover its exact already committed follow event.
  async function find(tx:Transaction,registered:boolean,lock=false,previous=false){
    const {rows}=await tx.query<{assignment:DraftAssignment;registered:boolean}>(`
      select k.payload as assignment, k.result->>'registeredAt' is not null as registered
        from bao_spec.commands k
        join public.deals d on d.id=k.deal_id and d.archived_at is null and d.sales_user_id=$1
          and d.client_id::text=k.payload#>>'{target,lead,clientId}' and d.contact_id::text=k.payload#>>'{target,lead,contactId}'
        join public.sales_leads l on l.id::text=k.payload#>>'{target,lead,leadId}' and l.owner_id=$1
          and l.client_id=d.client_id and not l.retired and l.lost_reason is null
        join public.profiles p on p.id=$1 and p.role='sales'
        join public.profiles r on r.id=k.actor and r.role='admin' and r.id<>p.id
       where k.action='sales.assignment' and auth.uid()=$1 and k.deal_id=$2
         and k.actor::text=k.payload->>'reviewerId' and k.payload->>'ownerId'=$1::text
         and k.id::text=k.payload->>'requestId' and k.result->>'revokedAt' is null
         and l.version=(k.payload#>>'{target,lead,version}')::integer+${previous?1:0}
         ${previous?`and jsonb_typeof(k.result->'deliveryEvidence')='string'
           and btrim(k.result->>'deliveryEvidence')<>'' and exists(
           select from bao_jobs.work j where ${handed})
           and exists(
           select from public.sales_lead_events e where e.actor_id=p.id and e.owner_id=p.id
             and e.lead_id=l.id and e.version=l.version and e.action='follow'
             and e.request_id::text=k.result->>'followId')`:''}
       limit 2 ${lock?'for update of k nowait':''}`,[ownerId,dealId])
    if(!rows.length)return null
    check(rows.length===1)
    const [{assignment,registered:bound}]=rows
    if(registered&&!bound)return null
    return {assignment,revoked:match(assignment)}
  }
  async function pinScope(tx:Transaction,a:DraftAssignment){
    const live=match(a)
    const {rows}=await tx.query<{id:string}>('select bao_evidence.pin_sales_scope($1::jsonb) as id',[a])
    check(rows.length===1&&rows[0].id===a.requestId)
    requireActive(live)
    return live
  }
  const registry:SalesHost['storage']['registry']={
    async find(tx,actor,id){
      check(actor===ownerId&&id===dealId)
      return (await find(tx,true))?.assignment??null
    },
    async previousFollow(tx,actor,id){
      check(actor===ownerId&&id===dealId)
      return (await find(tx,true,false,true))?.assignment??null
    },
    lockScope:pinScope,
    async register(tx,a){
      const row=await find(tx,false,true)
      check(row&&same(row.assignment,a))
      const {rows}=await tx.query(`update bao_spec.commands
        set result=jsonb_build_object('registeredAt',clock_timestamp())
        where action='sales.assignment' and id=$1 and deal_id=$2 and payload=$3::jsonb
          and auth.uid()=$4 and actor=$5 and result is null returning id`,
        [a.requestId,dealId,a,ownerId,a.reviewerId])
      check(rows.length===1)
      requireActive(row.revoked)
    },
    async pin(tx,a){
      const row=await find(tx,true,true)
      check(row&&same(row.assignment,a))
      return row.revoked
    },
    recovery:source.recovery?async(tx,jobId)=>{
      const grant=await find(tx,true)
      check(grant)
      const {assignment:a,revoked}=grant
      const work=await draftReceipt(tx,a)
      check(work?.id===jobId&&work.lease.attempts===1)
      const duty=await source.recovery!(tx,{jobId,ownerId,requestId:a.requestId,attempt:work.lease.attempts})
      requireActive(revoked)
      if(!duty)return null
      check(duty.jobId===jobId&&canonicalId(duty.operatorId))
      requireActive(duty.revoked)
      return {...duty,lease:work.lease,revoked:AbortSignal.any([revoked,duty.revoked])}
    }:undefined,
  }
  // Called under the existing owner budget lock. Resolve the exact ticket
  // before requesting any independent cost. No receipt or amount from UI.
  const storage=createSalesStorage(async(tx,a)=>{
    const signal=match(a)
    const {rows}=await tx.query<{id:string;attempts:number;reserved:boolean}>(`
      select j.id::text as id,j.attempts,j.sales_archive is not null as reserved
        from bao_jobs.work j join bao_spec.commands k on k.id=j.request_id
       where j.kind='draft' and j.owner_id=auth.uid() and j.owner_id=$1 and j.request_id=$2
         and j.source_id=$3 and j.revision=$4 and k.action='sales.assignment'
         and k.deal_id=$5 and k.payload=$6::jsonb and k.result->>'registeredAt' is not null
         and k.result->>'revokedAt' is null and k.actor=$7`,
    [ownerId,a.requestId,a.target.lead.leadId,a.target.lead.version,dealId,a,a.reviewerId])
    const ticket=rows[0]
    check(rows.length===1&&/^[1-9]\d*$/.test(ticket.id)&&typeof ticket.reserved==='boolean'&&
      (!ticket.reserved||ticket.attempts===1)&&typeof source.expense==='function')
    const budget=await source.budget(tx,structuredClone(a))
    check(budget&&same(budget.policy,source.policy)&&budget.terms?.ownerId===ownerId&&
      typeof budget.stopped==='boolean')
    requireActive(signal)
    const expense=ticket.reserved?await source.expense(tx,{jobId:ticket.id,ownerId,
      requestId:a.requestId,attempt:ticket.attempts}):null
    requireActive(signal)
    return {...budget,expense}
  })
  // Only a current registered assignment can open the independent company
  // records. A new lead revision needs its own registration, even if the
  // assigned seller, company and entered amount are unchanged.
  const documents=source.companyEvidence
  type Company=NonNullable<typeof documents>
  const declare=documents?.declaration,research=documents?.company
  async function published<T extends {invalidated:AbortSignal}>(scope:Parameters<Company['company']>[0],
    read:()=>Promise<T|null>){
    const verify=()=>check(scope.ownerId===ownerId&&scope.target.dealId===dealId&&
      source.companyEvidence===documents&&documents?.declaration===declare&&documents?.company===research)
    verify()
    const grant=await db.transaction(tx=>find(tx,true))
    check(grant&&same(grant.assignment.target,scope.target))
    verify()
    const row=await read()
    verify()
    requireActive(grant.revoked)
    return row&&{...row,invalidated:AbortSignal.any([grant.revoked,row.invalidated])}
  }
  // An unavailable purchase source must not replace the other company
  // records, or follow a new registration in the middle of this read.
  const annual=documents?.annualSpend
  const clearance=annual?.clearance,statement=annual?.statement
  const currentAnnual=()=>documents?.annualSpend===annual&&annual?.clearance===clearance&&annual?.statement===statement
  const purchases:Company['annualSpend']=annual&&{
    clearance:key=>published(key,()=>{
      check(currentAnnual()&&clearance)
      return clearance.call(annual,key)
    }),
    statement:key=>published(key,()=>{
      check(currentAnnual()&&statement)
      return statement.call(annual,key)
    }),
  }
  const companyEvidence:Company|null=documents&&declare&&research?{
    declaration:key=>published(key,()=>declare.call(documents,key)),
    company:key=>published(key,()=>research.call(documents,key)),
    get annualSpend(){return currentAnnual()?purchases:null},
  }:null
  const runtime=createSalesRuntime({
    ...('companyEvidence' in source?{companyEvidence}:{}),
    jobs:'targeted',policy:source.policy,planner:source.planner,brandLibrary:source.brandLibrary,
    evidence:a=>source.evidence(a),ownerDb:async id=>id===ownerId?db:null,
    storage:{...storage,registry},
    async assignment(key,tx){
      const grant=tx?await find(tx,false,true):await db.transaction(t=>find(t,false))
      if(!grant)return null
      return ('dealId' in key?key.dealId===dealId:key.requestId===grant.assignment.requestId)?grant:null
    },
  })
  // Read the same registered handoff used by the writer. Never consume
  // another delivery concession, pin a job, or obtain the original copy.
  async function readReceipts(){
    check(source.policy.disabled===false)
    return db.transaction(async tx=>{
      const active=await find(tx,true)
      const grant=active??await find(tx,true,false,true)
      check(grant)
      const {assignment:a,revoked}=grant
      const {rows}=await tx.query<{handoff:string;schedule:string|null;handed:number}>(`
        select j.request_id::text as handoff,k.result->>'followId' as schedule,j.sales_archive->'handed' as handed
          from bao_spec.commands k join bao_jobs.work j on ${handed}
         where k.id=$1 and k.action='sales.assignment' and k.payload=$2::jsonb and k.deal_id=$3
           and j.owner_id=$4 and k.actor=$5 and k.result->>'registeredAt' is not null
           and k.result->>'revokedAt' is null`,[a.requestId,a,dealId,ownerId,a.reviewerId])
      check(rows.length===1)
      const result=await readSalesReceipts(tx,a,!active,rows[0])
      requireActive(revoked)
      return {result,assignment:a,revoked,handed:rows[0].handed}
    })
  }
  async function receipts(){return (await readReceipts()).result}
  async function evidence(tx:Transaction,scope:Delivery){
    const a=scope.assignment
    const changed=await pinScope(tx,a)
    const bound=await registry.pin(tx,a)
    const {rows}=await tx.query<{jobId:string;unused:boolean}>(`
      select j.id::text as "jobId",k.result->>'followId' is null as unused
        from bao_spec.commands k join bao_jobs.work j on ${handed}
       where k.id=$1 and k.action='sales.assignment' and k.payload=$2::jsonb and k.deal_id=$3
         and j.owner_id=$4 and j.source_id=$5 and j.revision=$6
         and (j.sales_archive->>'handed')::bigint=$7 for update of j nowait`,
    [a.requestId,a,dealId,ownerId,a.target.lead.leadId,a.target.lead.version,scope.receivedAt])
    check(rows.length===1)
    if(!rows[0].unused||!delivery)return null
    const {jobId}=rows[0]
    check(canonicalId(scope.requestId))
    const proof=await delivery(tx,structuredClone(scope),jobId)
    if(!proof||proof.state==='unknown')return null
    check(proof.jobId===jobId&&same(proof.scope,scope))
    check(proof.state==='unsent'&&typeof proof.evidenceId==='string'&&proof.evidenceId.trim())
    requireActive(changed,bound,proof.invalidated)
    return {proof,gate:AbortSignal.any([changed,bound,proof.invalidated])}
  }
  const follow:FollowAuthority={
    async inspect(scope){
      const result=await db.transaction(tx=>evidence(tx,scope))
      if(!result)return 'unknown'
      requireActive(result.gate)
      return 'unsent'
    },
    async begin(tx,scope){
      const result=await evidence(tx,scope)
      if(!result)return null
      // Commit this one use with #9's exact follow event. A lost reply can
      // be resolved from it after reconnecting, with no retry or delivery.
      const {rows}=await tx.query(`update bao_spec.commands
        set result=result||jsonb_build_object('followId',$1::uuid,'deliveryEvidence',$2::text)
        where id=$3 and deal_id=$4 and action='sales.assignment' and payload=$5::jsonb
          and auth.uid()=$6 and result->>'registeredAt' is not null and result->>'revokedAt' is null
          and result->>'followId' is null returning id`,
      [scope.requestId,result.proof.evidenceId,scope.assignment.requestId,dealId,scope.assignment,ownerId])
      check(rows.length===1)
      requireActive(result.gate)
      return result.gate
    },
  }
  const original=communicationReader(source)
  if(original)runtime.communication=original
  // An assigned inbox must still name this registered case on both history
  // reads. The reviewer and settlement records have their own authority.
  const partner=source.partnerEvidence
  let scoped=runtime
  const selected=partner&&bindAssignedPartnerHistory(db,ownerId,partner)
  if(partner&&selected){
    const {history,review,payments,confirmedReorder}=selected.source
    const active=()=>source.partnerEvidence===partner&&selected.current()&&source.current===current&&
      source.ownerId===ownerId&&source.dealId===dealId&&source.db===db&&source.policy.disabled===false
    const records:SalesRuntime['partnerEvidence']={
      async history(actor,target){
        check(active()&&actor.actorId===ownerId&&target.dealId===dealId)
        const grant=await db.transaction(tx=>find(tx,true))
        check(grant&&same(grant.assignment.target,target)&&active())
        requireActive(grant.revoked)
        const row=await history(actor,target)
        check(active())
        requireActive(grant.revoked)
        return row&&{...row,invalidated:AbortSignal.any([grant.revoked,row.invalidated])}
      },
      review,payments,confirmedReorder,
    }
    scoped={...runtime,get partnerEvidence(){return active()?records:null}}
  }
  // A new workflow per read keeps the archive and the session scoped to
  // this owner. No receipt, recipient or delivery decision from the caller.
  const {scheduledContact}=source
  function communication(identify=staffForLeads,expected?:CommunicationEdition,observe?:RecordedObservation){
    const login=async()=>{
      const staff=await identify()
      return staff?.actor===ownerId?staff:null
    }
    const workflow=createSalesWorkflow(runtime,login)
    if(!scheduledContact||!original)return workflow.communication.review(dealId,expected,observe)
    return createCommunicationInbox({
      ownerDb:runtime.ownerDb,salesResult:workflow.inbox.salesResult,original,
    },login,async target=>{
      const {result,assignment,revoked,handed}=await readReceipts()
      const {schedule,handoff}=result.receipt
      check(schedule.state==='saved'&&same(target,result.target)&&source.scheduledContact===scheduledContact)
      const row=await scheduledContact.call(source,{actorId:ownerId,dealId,handoffId:handoff.requestId,
        scheduleId:schedule.requestId})
      const latest=await readSalesIntake(target,login)
      requireActive(revoked)
      check(row&&latest.status==='checked'&&latest.permission==='allowed'&&latest.dueOn===result.dueOn&&
        latest.evidenceVersion===target.evidenceVersion&&source.scheduledContact===scheduledContact&&source.current===current&&source.db===db&&
        source.policy.disabled===false&&row.scheduleId===schedule.requestId&&row.key.receivedAt===handed&&
        row.key.draftId===handoff.requestId&&same(row.key.target,assignment.target))
      return {...row,invalidated:AbortSignal.any([row.invalidated,revoked])}
    }).review(dealId,expected,observe)
  }
  return {runtime:scoped,follow:delivery?follow:null,communication,receipts}
}

// Page commands contain only the selected deal and the user's next action.
// The authenticated owner and private adapters are resolved again per call.
export function createAssignedSalesCase(
  resolve:(...args:Parameters<SalesCaseFactory>)=>Promise<Omit<AssignedSales,'ownerId'|'dealId'>|null>,
  identify?:Parameters<typeof createSalesCase>[1],
){
  return createSalesCase(async(staff,dealId)=>{
    const ownerId=staff.actor
    const source=await resolve(staff,dealId)
    if(source&&('ownerId' in source&&source.ownerId!==ownerId||'dealId' in source&&source.dealId!==dealId))return null
    if(!source)return null
    // Keep the owner's withdrawal notice until the last login check. A
    // response reconstructed on another connection still names one intake.
    const active=new Set<AbortSignal>()
    let selected:DraftAssignment|undefined
    const {communication,current,scheduledContact}=source
    const services=connectAssignedSales({...source,ownerId,dealId,current(a){
      selected??=structuredClone(a)
      const signal=source.current(a)
      check(same(a,selected))
      active.add(signal)
      return signal
    }})
    function verifyLookup(expected:CommunicationEdition,recorded:boolean){
      check(selected&&selected.target.lead.version+Number(recorded)===expected.leadVersion&&
        selected.target.evidenceVersion===expected.evidenceVersion)
      requireActive(...active)
    }
    return {...services,verifyLookup,async communication(login,expected){
      const result=await services.communication(login,expected)
      // A held delivery can still contain a receipt. Cover all assignment
      // reads made by the registered handoff, including the final login.
      if(result.history){
        check(source.current===current&&source.communication===communication&&source.policy.disabled===false&&
          source.scheduledContact===scheduledContact)
        verifyLookup(expected,!!scheduledContact&&selected?.target.lead.version!==expected.leadVersion)
      }
      return result
    }}
  },identify)
}
