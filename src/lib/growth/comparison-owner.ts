// Server only. The comparison reviewer cannot choose a writer, a case or a
// receipt. The writer's existing connection stays separate from that login.
import { createHash } from 'node:crypto'
import type { StaffScope } from '../contracts/work'
import { staffForLeads } from '../leads/repository'
import { companyBrief } from './account'
import { bindingRecord,stableRecord,type Binding,type Saved } from './archive'
import type { Database,Transaction } from './crm-save'
import type { CaseCreativeStore } from './case-creative'
import { bindComparisonCommit,createComparisonDesk,type ComparisonPin,type ComparisonStore } from './comparison'
import { createCaseCreativeHandoff } from './creative-handoff'
import { creativeTicket } from './creative-receipt'
import { draftInput,withinRights } from './editorial'
import { checkDraft,type PilotPolicy } from './engine'
import { requireActive } from './job-store'
import { canonicalId,requireConsent,type LeadEvent } from './lead'
import { jobFor,type SalesSource } from './sales'

type Proof=NonNullable<Awaited<ReturnType<ComparisonStore['originals']>>>[number]
type Round={comparisonId:string;revision:number}
type Permission=Omit<Proof,'receipt'|'archive'|'firstUse'> & Readonly<Round & {
  use:'blind-comparison';dealId:string;edition:string;invalidated:AbortSignal
}>
type Reservation=Readonly<NonNullable<Proof['firstUse']> & {
  reference:string;original:Proof['example']['original'];invalidated:AbortSignal
}>
type Sales={kind:'sales';source:SalesSource;event:LeadEvent;policy:PilotPolicy}
type Creative={kind:'marketing';store:CaseCreativeStore}

// Supply independent, existing records only. current() must invalidate its
// session on any edit, including undo. commit() pins those same records,
// identities and exclusive first-use reservations until the append commits.
// Neither a recommendation nor an internal-text permit is a comparison grant.
export interface ComparisonRecords extends Pick<ComparisonStore,'current'|'now'|'commit'> {
  writer:typeof staffForLeads
  permissions(actor:StaffScope,id:string,revision:number):Promise<readonly Permission[]|null>
  // The issued service supplies the original as the third argument. Owners
  // must enforce first use across aliases and return the retained issue.
  reserved(actor:StaffScope,reference:string,requestId?:string):Promise<Reservation|null>
  original(owner:StaffScope,requestId:string):Promise<Sales|Creative|null>
}

type Inputs=Omit<ComparisonRecords,'commit'>
type PinnedRecords=Inputs & Omit<ComparisonPin,'originals'>
// The existing record owner supplies transaction-local readers and stages
// only the append. Reserve by original, not by a user-supplied sample alias.
// An exclusive reservation survives re-entry and cannot move to a new round.
export interface ComparisonJournal extends Inputs {
  transaction(actor:StaffScope,id:string,run:(records:PinnedRecords)=>Promise<(at:number)=>void>):Promise<void>
}

function check(value:unknown):asserts value{
  if(!value)throw Error('比較の利用許可・未使用の予約と原稿の審査版を照合してください')
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
// Compare against the edition already recorded by the permission owner.
// Do not create a grant or retain any source text. Reading time alone varies.
export function comparisonEdition(binding:Binding,row:Saved,adoption:string|null){
  return createHash('sha256').update(stableRecord([bindingRecord(binding),adoption,
    {...row,times:{...row.times,read:undefined}}])).digest('hex')
}

async function writer(records:Inputs,id:string){
  const user=await records.writer()
  check(user&&user.actor===id&&canonicalId(id))
  const role=await user.db.from('profiles').select('role').eq('id',id).single()
  check(!role.error&&role.data?.role==='sales')
  return Object.freeze({actorId:id,role:'sales'} as const)
}

async function creative(entry:Creative,grant:Permission,owner:StaffScope,identify:typeof staffForLeads){
  const {store}=entry
  const scope=await store.resolve(owner,grant.dealId)
  check(scope&&scope.target.dealId===grant.dealId)
  const assignment=await store.current(owner,scope.campaignId)
  const campaign=assignment?.campaign,link=assignment?.link,work=campaign?.production
  check(assignment&&assignment.writerId===owner.actorId&&campaign&&campaign.id===scope.campaignId&&
    work&&same(work.owner,owner)&&same(work.event,scope.event)&&link?.stage==='adopted'&&
    link.edition.requestId===grant.example.original.requestId&&link.edition.revision===grant.example.original.revision)
  // Reuse the case reader's existing checks of the adoption history, CRM,
  // independent review, media rights and the exact edition. No submit action.
  const view=await createCaseCreativeHandoff({
    async resolve(actor,deal){return same(actor,owner)&&deal===grant.dealId?scope:null},
    async current(actor,id){return same(actor,owner)&&id===campaign.id?assignment:null},
    async commit(){throw Error('比較から制作の記録は変更できません')},
  },identify).open(grant.dealId)
  check(view.state==='adopted'&&view.adoptedRevision===link.edition.revision)
  const adoption=stableRecord([scope.target,campaign.revision,assignment.version,link])
  return {source:work.source,policy:work.policy,event:work.event,adoption,
    job:creativeTicket(work.event,owner.actorId,campaign.id),
    current(){
      requireActive(scope.invalidated,campaign.invalidated)
      check(work.source.campaignId===campaign.id&&
        stableRecord([scope.target,campaign.revision,assignment.version,assignment.link])===adoption)
    }}
}

async function archived(records:Inputs,grant:Permission,owner:StaffScope){
  const {example,spec,dealId,edition}=grant
  const entry=await records.original(owner,example.original.requestId)
  check(entry&&entry.kind===(example.sample.input.signal?'sales':'marketing'))
  const item=entry.kind==='marketing'?await creative(entry,grant,owner,()=>records.writer()):
    {...entry,job:jobFor(entry.event,owner),adoption:null,current:undefined}
  const {source,event,job,policy}=item
  const {archive,crmTarget,reviewAssignment}=source
  const stamp=source.authorizationStamp()
  check(archive&&stamp?.trim()&&job.request_id===example.original.requestId&&job.revision===example.original.revision&&
    policy.disabled===false&&policy.knowledge===spec.knowledge&&policy.prompt===spec.prompt&&policy.evaluation===spec.evaluation)
  const {record,product}=structuredClone(await source.current())
  if(source.clock)await source.clock.read()
  const now=source.now()
  await requireConsent(event,record,owner,source,now)
  check(same(draftInput(product,record,entry.kind,policy.knowledge,now),example.sample.input))
  const research=entry.kind==='sales'&&source.research?.(record.ref.clientId)
  const company=research&&companyBrief(record,product,research,now)
  const binding:Binding={job,policy,assignment:entry.kind,reviewerId:record.reviewerId,
    stamp:stableRecord(company?[record,product,company]:[record,product]),
    ...(entry.kind==='sales'?{crmTarget}:{})}
  let row:Saved|null
  const pins:AbortSignal[]=[]
  if(entry.kind==='sales'){
    check(!source.campaignId&&crmTarget?.dealId===dealId&&same(crmTarget.lead,event.lead)&&
      crmTarget.evidenceVersion===record.evidenceVersion&&reviewAssignment)
    const access=archive.forCrm?.(crmTarget,owner)
    check(access?.readAssigned)
    row=await access.readAssigned(binding,async tx=>{
      const pin=await reviewAssignment(tx)
      requireActive(pin)
      pins.push(pin)
      return pin
    })
    check(pins.length)
  }else row=await archive.read(binding)
  check(row?.assessment?.reviewerId===record.reviewerId&&comparisonEdition(binding,row,item.adoption)===edition)
  checkDraft(await source.lookup(job),job,row.attempt)
  return {receipt:structuredClone(row),archive:{edition,current(at:number){
    item.current?.()
    requireActive(...pins)
    check(source.archive===archive&&source.authorizationStamp()===stamp&&withinRights(record.guide.validUntil,at))
  }}}
}

function readers(records:Inputs){
  return {
    current:(actor,id)=>records.current(actor,id),now:()=>records.now(),
    async originals(actor,plan){
      check(plan.mode==='independent')
      const {id,revision,spec,examples}=plan
      const grants=await records.permissions(actor,id,revision)
      check(Array.isArray(grants)&&grants.length===examples.length)
      const owner=await writer(records,spec.writerId)
      const now=await records.now()
      const proofs:Proof[]=[]
      for(const [i,example] of examples.entries()){
        const grant:Permission=grants[i]
        check(grant?.use==='blind-comparison'&&grant.approved===true&&grant.comparisonId===id&&grant.revision===revision&&
          canonicalId(grant.dealId)&&same(grant.spec,spec)&&same(grant.example,example)&&withinRights(grant.validUntil,now))
        const stamp=stableRecord(grant),signals=[grant.invalidated]
        let firstUse:Proof['firstUse']=null
        let confirmReservation:(()=>void)|undefined
        if(example.sample.set==='holdout'){
          const reservation=await records.reserved(actor,example.reference,example.original.requestId)
          check(reservation&&reservation.reference===example.reference&&same(reservation.original,example.original)&&
            reservation.comparisonId===id&&reservation.revision===revision)
          firstUse={comparisonId:reservation.comparisonId,revision:reservation.revision,
            ...(reservation.issue?{issue:structuredClone(reservation.issue)}:{})}
          const reserved=stableRecord(reservation)
          confirmReservation=()=>check(reservation.invalidated===signals[1]&&stableRecord(reservation)===reserved)
          signals.push(reservation.invalidated)
        }
        requireActive(...signals)
        const {receipt,archive}=await archived(records,grant,owner)
        proofs.push({approved:grant.approved,validUntil:grant.validUntil,example,spec,receipt,firstUse,
          archive:{edition:archive.edition,current(at){
            requireActive(...signals)
            confirmReservation?.()
            check(grants[i]===grant&&grant.invalidated===signals[0]&&stableRecord(grant)===stamp)
            archive.current(at)
          }}})
      }
      await writer(records,spec.writerId)
      return proofs
    },
  } satisfies Omit<ComparisonStore,'commit'>
}

export function connectComparisonRecords(records:ComparisonRecords|ComparisonJournal|null=null,identify=staffForLeads){
  if(!records)return createComparisonDesk(null,identify)
  if('transaction' in records){
    if(typeof records.transaction!=='function')return createComparisonDesk(null,identify)
    const commit=bindComparisonCommit((actor,id,run)=>records.transaction(actor,id,pin=>run({
      ...readers(pin),reviewer:()=>pin.reviewer(),get invalidated(){return pin.invalidated},
      append:(version,entry)=>pin.append(version,entry),
    })))
    return createComparisonDesk({...readers(records),commit},identify)
  }
  if(typeof records.commit!=='function')return createComparisonDesk(null,identify)
  return createComparisonDesk({...readers(records),commit:(...args)=>records.commit(...args)},identify)
}

// Only the comparison owner may pin an authenticated transaction. Acquire
// the round exclusively across connections, pin its reviewer, writer, rights,
// archives and first-use reservations, and condition the append on its version.
// Retain these through the database decision even when the reply is lost.
// The owner's latched acknowledgement covers this exact append and the pins.
// A creative assignment or recovery appointment cannot serve as that proof.
export interface ComparisonService extends Inputs {
  pin(tx:Transaction,actor:StaffScope,id:string):Promise<Readonly<PinnedRecords & {
    transaction:Transaction;comparisonId:string;reviewerId:string
    confirmed():boolean|null
  }>|null>
}

// The existing writer commits immediately after the callback, rolls back
// on rejection and resolves only on acknowledgement. Never retry a write.
export function connectComparisonService(db:Database,owner:ComparisonService,identify=staffForLeads){
  check(typeof window==='undefined'&&typeof db.transaction==='function'&&typeof owner.pin==='function')
  const pin=owner.pin
  return connectComparisonRecords({
    writer:()=>owner.writer(),now:()=>owner.now(),current:(...args)=>owner.current(...args),
    permissions:(...args)=>owner.permissions(...args),reserved:(...args)=>owner.reserved(...args),
    original:(...args)=>owner.original(...args),
    async transaction(actor,id,run){
      let started=false
      const acknowledged=await db.transaction(async tx=>{
        check(!started&&owner.pin===pin)
        started=true
        const held=await owner.pin(tx,actor,id)
        check(held&&typeof held.confirmed==='function')
        const {invalidated,confirmed}=held
        const active=()=>{
          requireActive(invalidated)
          check(owner.pin===pin&&held.transaction===tx&&held.comparisonId===id&&held.reviewerId===actor.actorId&&
            held.invalidated===invalidated&&held.confirmed===confirmed)
        }
        active()
        const validate=await run(held)
        const at=await held.now()
        active()
        validate(at)
        return ()=>{
          active()
          check(held.confirmed()===true)
          active()
        }
      })
      acknowledged()
    },
  },identify)
}

// Server-bound first-use directory. Resolve by the real receipt, including
// its predecessor for a correction, never by a comparison's sample label.
// Only the owner can attest an exclusive reservation. Reading, reopening
// and saving a judgement cannot acquire, move or renew one.
type Held=NonNullable<Awaited<ReturnType<ComparisonService['pin']>>>
type Directory=Readonly<{issuerId:string;issuerRevision:number}>
type IssuedPin=Held & Directory
export type ComparisonIssuer=Omit<ComparisonService,'pin'> & Directory & Readonly<Round & {
  // Retire even on change then undo. A new connection must resolve the
  // same issuer and reservation versions or the saved decisions won't replay.
  invalidated:AbortSignal
  pin(tx:Transaction,actor:StaffScope,id:string):Promise<IssuedPin|null>
}>

export function connectIssuedComparisonService(db:Database,comparisonId:string,
  read:()=>ComparisonIssuer|null,identify=staffForLeads){
  check(typeof window==='undefined'&&canonicalId(comparisonId))
  const owner=read()
  check(owner&&owner.comparisonId===comparisonId)
  const {issuerId,issuerRevision,revision,pin,invalidated}=owner
  check(canonicalId(issuerId)&&Number.isSafeInteger(issuerRevision)&&issuerRevision>0&&
    Number.isSafeInteger(revision)&&revision>0&&typeof pin==='function')

  function bind(source:ComparisonIssuer|IssuedPin,verify:()=>void){
    const methods=()=>[source.current,source.now,source.writer,source.permissions,source.original,source.reserved]
    const bound=methods()
    check(bound.every(fn=>typeof fn==='function'))
    const active=()=>{
      verify()
      check(source.issuerId===issuerId&&source.issuerRevision===issuerRevision&&
        methods().every((fn,index)=>fn===bound[index]))
    }
    function guard<Args extends unknown[],T>(fn:(...args:Args)=>Promise<T>){
      return async(...args:Args)=>{
        active()
        const value=await fn(...args)
        active()
        return value
      }
    }
    const inputs:Inputs={
      writer:guard(source.writer.bind(source)),now:guard(source.now.bind(source)),
      permissions:guard(source.permissions.bind(source)),original:guard(source.original.bind(source)),
      current:guard(async(actor,id)=>{
        check(id===comparisonId&&actor.role==='admin')
        const session=await source.current(actor,id)
        check(session&&session.plan.revision===revision&&session.plan.spec.writerId!==actor.actorId)
        return session
      }),
      reserved:guard(async(actor,reference,requestId)=>{
        check(typeof requestId==='string'&&canonicalId(requestId))
        const row=await source.reserved(actor,reference,requestId)
        check(row&&row.reference===reference&&row.issue?.issuerId===issuerId&&row.issue.issuerRevision===issuerRevision)
        return row
      }),
    }
    return {inputs,active,guard}
  }
  const main=bind(owner,()=>{
    check(read()===owner&&owner.pin===pin&&owner.comparisonId===comparisonId&&owner.revision===revision&&
      owner.invalidated===invalidated)
    requireActive(invalidated)
  })
  main.active()
  return connectComparisonService(db,{...main.inputs,
    async pin(tx,actor,id){
      main.active()
      check(id===comparisonId)
      const held=await pin.call(owner,tx,actor,id)
      main.active()
      check(held)
      const {append,reviewer,confirmed}=held
      const locked=bind(held,()=>{
        main.active()
        check(held.append===append&&held.reviewer===reviewer&&held.confirmed===confirmed)
      })
      locked.active()
      return {...locked.inputs,
        get transaction(){return held.transaction},get comparisonId(){return held.comparisonId},
        get reviewerId(){return held.reviewerId},get invalidated(){locked.active();return held.invalidated},
        reviewer:locked.guard(reviewer.bind(held)),append:locked.guard(append.bind(held)),
        confirmed(){
          locked.active()
          const result=confirmed.call(held)
          locked.active()
          return result
        },
      }
    },
  },identify)
}
