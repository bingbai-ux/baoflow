// Private CRM host only. No schema, privilege grant or provider call.
import { createHash } from 'node:crypto'
import { bindingRecord, receiptInOrder, stableRecord, type Assessment, type Binding, type Draft,
  type GrowthArchive, type Reservation, type Saved } from './archive'
import { crmDecisions, type Database, type Transaction } from './crm-save'
import { CrmReadError, readCrmFields } from './crm'
import { draftJob, draftReceipt, pinDraft, requireActive, type DraftAssignment, type DraftRegistry } from './job-store'
import { databaseTime } from './clock'
import { withinRights } from './editorial'
import type { PilotPolicy } from './engine'
import { checkQuotaWrite, checkSalesQuota, reserveSalesQuota, settleSalesQuota,
  type SalesCharge, type SalesQuota } from './sales-quota'

export type ArchiveReceipt=Readonly<{
  jobId:string;attempt:number;requestId:string;clientId:string;contactTag:string;binding:string;source:string
  state:'reserved'|'held'|'received';withdrawn:boolean;units:number;draft:Draft|null
  assessment:Assessment|null;recorded:number|null;handed:number|null
}>
export type ArchiveSnapshot=Readonly<{
  policy:PilotPolicy;calls:number;units:number;stopped:boolean;receipt:ArchiveReceipt|null
  quota:SalesQuota|null
}>
export type ArchiveChange={kind:'reserve';receipt:ArchiveReceipt;charge:SalesCharge}|
  {kind:'receive';draft:Draft;used:number;charge:SalesCharge}|
  {kind:'assess';assessment:Assessment}|{kind:'hold'|'withdraw'|'handoff'}
export type CrmArchiveStore={
  registry:DraftRegistry
  // Read the authoritative policy and counters including unresolved charges.
  // Pin this owner's policy, counters, cost evidence, request and client/contact
  // deduplication through commit. No HTTP or second connection under this lock.
  lock(tx:Transaction,a:DraftAssignment):Promise<ArchiveSnapshot>
  // Apply one transition to that locked record. Reserve against duplicate
  // client/contact. Store charge in the same receipt and apply each expense ID
  // once, replacing the reserved amount. Preserve both on hold or withdrawal.
  // Timestamp verdict/first handoff with the DB clock. No commits or retries.
  write(tx:Transaction,a:DraftAssignment,change:ArchiveChange):Promise<void>
}

const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const equal=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0
// Review, handoff, withdrawal and hold never consume or release a charge.
const accounting=({calls,units,quota}:ArchiveSnapshot)=>digest(stableRecord([calls,units,quota]))
function verify(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}
const denied=async():Promise<never>=>{throw new CrmReadError('permission')}

export function createCrmArchive(db:Database,storage:CrmArchiveStore,input:DraftAssignment,
  references?:AbortSignal,checkBrand?:(tx:Transaction)=>Promise<void>):GrowthArchive{
  const a=structuredClone(input),job=draftJob(a),registry=storage.registry
  const owner={actorId:a.ownerId,role:'sales'} as const
  const scope=(tx:Transaction)=>registry.lockScope(tx,a)
  async function pin(tx:Transaction){
    const active=await pinDraft(tx,registry,a)
    if(!references)return active
    requireActive(active,references)
    await checkBrand?.(tx)
    requireActive(active,references)
    return AbortSignal.any([active,references])
  }
  function match(b:Binding){
    verify(b.assignment==='sales'&&b.reviewerId===a.reviewerId&&equal(b.job,job)&&equal(b.crmTarget,a.target))
  }
  async function locked(tx:Transaction,b?:Binding){
    if(b)match(b)
    const work=await draftReceipt(tx,a)
    verify(work)
    const snapshot=structuredClone(await storage.lock(tx,a))
    const {receipt:r,policy,calls,units}=snapshot
    if(b)verify(equal(b.policy,policy)&&policy.disabled===false&&count(calls)&&count(units)&&
      calls<=policy.maxCalls&&units<=policy.maxUnits)
    if(r!==null){
      verify(r.jobId===work.id&&r.requestId===a.requestId&&r.clientId===a.target.lead.clientId&&
        r.attempt===work.lease.attempts&&r.attempt===1)
      if(b)verify(r.binding===digest(bindingRecord(b))&&r.source===digest(b.stamp)&&r.withdrawn===false&&
        calls>0&&count(r.units)&&r.units<=policy.unitsPerCall&&r.units<=units)
    }
    return {work,...snapshot}
  }
  type Locked=Awaited<ReturnType<typeof locked>>
  function reservation(e:Reservation,jobId:string,state:'reserved'|'held'='reserved'):ArchiveReceipt{
    const origin=JSON.parse(e.stamp)?.[0]
    verify(e.prior===null&&e.attempt===1&&e.clientId===a.target.lead.clientId&&e.contactTag?.trim()&&
      origin?.evidence?.contact_tag===e.contactTag&&origin.evidenceVersion===a.target.evidenceVersion&&
      equal(origin.ref,a.target.lead)&&origin.ownerId===a.ownerId&&origin.reviewerId===a.reviewerId)
    return {jobId,attempt:e.attempt,requestId:a.requestId,clientId:e.clientId,contactTag:e.contactTag,
      binding:digest(bindingRecord(e)),source:digest(e.stamp),units:e.policy.unitsPerCall,state,
      withdrawn:false,draft:null,assessment:null,recorded:null,handed:null}
  }
  async function live(tx:Transaction,b:Binding,row:Locked){
    const {work}=row
    const at=await databaseTime(tx)
    checkSalesQuota(a,row,at)
    verify(row.stopped===false&&work.lease.attempts===1&&work.lease.status==='running'&&
      work.live===true&&Date.parse(work.lease.lease_until!)>at&&withinRights(JSON.parse(b.stamp)?.[0]?.guide?.validUntil,at))
  }
  async function transaction<T>(run:(tx:Transaction)=>Promise<T>){
    return db.transaction(async tx=>{
      const first=await scope(tx)
      requireActive(first)
      const second=await pin(tx)
      requireActive(first,second)
      const value=await run(tx)
      requireActive(first,second)
      return value
    })
  }
  async function load(tx:Transaction,b:Binding){
    const snapshot=await locked(tx,b)
    const {work,receipt:r,stopped}=snapshot
    verify(stopped===false&&work.lease.status==='done'&&work.started!==null&&r?.state==='received'&&
      r.draft&&r.draft.requestId===a.requestId&&r.draft.writerId===a.ownerId&&
      r.draft.assignment==='sales'&&r.draft.revision===job.revision&&
      (!r.assessment||(r.assessment.reviewerId===a.reviewerId&&r.assessment.requestId===a.requestId)))
    const read=await databaseTime(tx)
    const {terms}=checkSalesQuota(a,snapshot,read)
    const row:Saved={attempt:r.attempt,draft:r.draft,assessment:r.assessment,previous:null,prior:null,
      times:{started:work.started,finished:work.finished,recorded:r.recorded,handed:r.handed,read}}
    verify(receiptInOrder(row))
    return {...row,accounting:{until:terms.validUntil,stamp:accounting(snapshot)}}
  }
  async function withdraw(tx:Transaction,stamp?:string){
    verify(stamp)
    await storage.write(tx,a,{kind:'withdraw'})
    const after=await storage.lock(tx,a)
    verify(after.receipt?.withdrawn===true&&accounting(after)===stamp)
  }
  const archive:GrowthArchive={
    forCrm(target,actor){
      verify(equal(target,a.target)&&((actor.role==='sales'&&actor.actorId===a.ownerId)||
        (actor.role==='admin'&&actor.actorId===a.reviewerId)))
      return crmDecisions(db,{
        mode:'scoped',lockScope:scope,pinReceipt:pin,load,reread:load,
        withdraw:(tx,_,stamp)=>withdraw(tx,stamp),
        async finish(tx,e,draft,used){
          const row=await locked(tx,e)
          await live(tx,e,row)
          verify(equal(row.receipt,reservation(e,row.work.id))&&count(used)&&used<=e.policy.unitsPerCall)
          const charge=settleSalesQuota(a,row,used)
          await storage.write(tx,a,{kind:'receive',draft,used,charge:structuredClone(charge)})
          await tx.query("select bao_jobs.finish($1,$2,'done',$3)",[row.work.id,e.attempt,a.requestId])
          const saved=await locked(tx,e)
          verify(saved.receipt?.units===used&&saved.calls===row.calls&&
            saved.units===row.units-e.policy.unitsPerCall+used)
          checkQuotaWrite(row,saved,charge)
          return row.work.lease.lease_until!
        },
        assess:(tx,b,assessment)=>storage.write(tx,a,{kind:'assess',assessment}),
        handoff:tx=>storage.write(tx,a,{kind:'handoff'}),
      },a.target,actor)
    },
    async observe(request,assignment,stamp){
      verify(equal(request,job)&&assignment==='sales')
      const changed=await transaction(async tx=>{
        const previous=await locked(tx)
        const r=previous.receipt
        if(!r||r.withdrawn||(stamp!==null&&r.source===digest(stamp)))return false
        await withdraw(tx,accounting(previous))
        return true
      })
      if(changed&&stamp!==null)throw new CrmReadError('mismatch')
    },
    async read(b){
      b=structuredClone(b)
      const fresh=await transaction(async tx=>{
        const row=await locked(tx,b)
        if(row.receipt)return false
        await live(tx,b,row)
        return true
      })
      return fresh?null:archive.forCrm!(a.target,owner).read(b)
    },
    async reserve(e){
      e=structuredClone(e)
      await transaction(async tx=>{
        const row=await locked(tx,e)
        await live(tx,e,row)
        const {policy:p}=row
        verify(row.receipt===null&&row.calls<p.maxCalls&&count(p.unitsPerCall)&&p.unitsPerCall>0&&
          p.unitsPerCall<=p.maxUnits-row.units)
        await readCrmFields(tx,owner,a.target)
        const receipt=reservation(e,row.work.id)
        const charge=reserveSalesQuota(row,receipt)
        await storage.write(tx,a,{kind:'reserve',receipt,charge:structuredClone(charge)})
        const after=await locked(tx,e)
        verify(equal(after.receipt,receipt)&&after.calls===row.calls+1&&after.units===row.units+p.unitsPerCall)
        await live(tx,e,after)
        checkQuotaWrite(row,after,charge)
      })
    },
    async reserved(e){
      e=structuredClone(e)
      return transaction(async tx=>{
        const row=await locked(tx,e)
        await readCrmFields(tx,owner,a.target)
        if(row.stopped&&row.work.lease.status==='review'&&equal(row.receipt,reservation(e,row.work.id,'held')))
          return 'held' as const
        if(!equal(row.receipt,reservation(e,row.work.id)))return false
        await live(tx,e,row)
        return true
      })
    },
    async hold(e){
      e=structuredClone(e)
      match(e)
      await transaction(async tx=>{
        const before=await locked(tx)
        const {work,receipt:r}=before
        // An acknowledgement can be lost after commit. Never replace that
        // result, free the reservation or ask for another generation.
        if(r?.state==='received'||r?.state==='held')return
        verify(r&&equal({...r,withdrawn:false},reservation(e,work.id)))
        await storage.write(tx,a,{kind:'hold'})
        if(work.lease.status==='running'&&work.live)
          await tx.query("select bao_jobs.finish($1,$2,'review',null)",[work.id,e.attempt])
        const after=await locked(tx)
        verify(after.stopped&&after.receipt?.state==='held'&&after.receipt.units===r.units&&
          accounting(before)===accounting(after))
      })
    },
    // Only the assigned CRM paths above can commit business results.
    finish:denied,assess:denied,decide:denied,
  }
  return archive
}
