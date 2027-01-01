// Private server composition. Never accept a scope, request number, customer
// or evidence from a form. #9 and #11 remain the owners of writes and grants.
import type { Product } from '../contracts/catalog'
import type { Evidence } from '../leads/evidence'
import { stableRecord } from './archive'
import { assignedProjectFrom, CrmReadError, readCrmFields } from './crm'
import type { CrmArchiveStore } from './crm-archive'
import type { Transaction } from './crm-save'
import type { DraftLease } from './engine'
import { draftJob, draftLeaseFields, requireActive, type DraftAssignment, type DraftRegistry } from './job-store'
import { canonicalId, type Opportunity } from './lead'
import type { SalesSource } from './sales'
import type { SalesRuntime } from './workflow'

type AssignmentKey={dealId:string}|{requestId:string}
type Grant=Readonly<{assignment:DraftAssignment;revoked:AbortSignal}>
type EvidenceSource=Readonly<{
  assignment:DraftAssignment
  // The current #9 recipient and permission below are never model inputs.
  record:Omit<Opportunity,'ownerId'|'reviewerId'|'ref'|'evidence'|'evidenceVersion'>
  product:Product;authorizationStamp:SalesSource['authorizationStamp'];research?:SalesSource['research']
}>

export type SalesHost=Pick<SalesRuntime,'ownerDb'|'policy'|'planner'|'brandLibrary'|'companyEvidence'> & {
  // Explicit opt-in to #11's scoped functions. Legacy exercises supply
  // externally acquired leases and never perform a general claim here.
  jobs?:'targeted'
  // The independent assignment source must pin the exact owner, reviewer,
  // receipt and evidence edition when given the existing transaction. No
  // network I/O under the pin. Revoke the signal even on a change followed
  // by restoration. #9 also pins its suppression keys via lockScope.
  assignment:(key:AssignmentKey,tx?:Transaction)=>Promise<Grant|null>
  evidence:(assignment:DraftAssignment)=>Promise<EvidenceSource|null>
  storage:Omit<CrmArchiveStore,'registry'>&{
    registry:Omit<DraftRegistry,'enqueue'|'claim'|'targeted'>
  }
}

function verify(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)

export function createSalesRuntime(host:SalesHost):SalesRuntime{
  if(typeof window!=='undefined')throw Error('社内の営業受付専用です')
  const {registry}=host.storage
  const targeted=host.jobs==='targeted'
  verify(targeted||host.jobs===undefined)
  async function grant(key:AssignmentKey,tx?:Transaction){
    const source=await host.assignment({...key},tx)
    if(!source)return null
    const assignment=structuredClone(source.assignment)
    draftJob(assignment)
    verify('dealId' in key?assignment.target.dealId===key.dealId:assignment.requestId===key.requestId)
    requireActive(source.revoked)
    return {assignment,revoked:source.revoked}
  }
  const storage:CrmArchiveStore={
    lock:(tx,a)=>host.storage.lock(tx,a),
    write:(tx,a,change)=>host.storage.write(tx,a,change),
    registry:{
      find:(tx,owner,deal)=>registry.find(tx,owner,deal),
      previousFollow:registry.previousFollow?.bind(registry),
      recovery:registry.recovery?.bind(registry),
      register:(tx,a)=>registry.register(tx,a),
      lockScope:(tx,a)=>registry.lockScope(tx,a),
      async pin(tx,a){
        const current=await grant({requestId:a.requestId},tx)
        verify(current&&same(current.assignment,a))
        const pin=await registry.pin(tx,a)
        requireActive(pin,current.revoked)
        return AbortSignal.any([pin,current.revoked])
      },
      // Same transaction as registry.register. createDraftJobs checks the
      // only receipt for this consultation version before and after enqueue.
      async enqueue(tx,job){
        verify(job.kind==='draft')
        const sql=targeted?'select bao_jobs.enqueue_draft($1,$2,$3,$4::bigint)::text as id where auth.uid()=$1':
          "select bao_jobs.enqueue($1,'draft',$2,$3,$4)::text as id where auth.uid()=$1"
        const {rows}=await tx.query<{id:string}>(sql,[job.owner_id,job.request_id,job.source_id,job.revision])
        verify(rows.length===1&&/^[1-9]\d*$/.test(rows[0].id))
      },
      targeted:targeted?async(tx,job,action)=>{
        verify(job.kind==='draft'&&(action==='claim'||action==='recover'))
        const operation=action==='claim'?'bao_jobs.claim_draft':'bao_jobs.recover_draft'
        const {rows}=await tx.query<DraftLease&{id:string}>(`select ${draftLeaseFields}
          from ${operation}($1,$2,$3,$4::bigint)`,[job.owner_id,job.request_id,job.source_id,job.revision])
        verify(rows.length===1)
        const {id,...lease}=rows[0]
        return {id,lease}
      }:undefined,
    },
  }
  return {
    storage,policy:host.policy,planner:host.planner,brandLibrary:host.brandLibrary,
    ownerDb:owner=>host.ownerDb(owner),
    ...('companyEvidence' in host?{companyEvidence:host.companyEvidence}:{}),
    async proposed(actor,target){
      const current=await grant({dealId:target.dealId})
      if(!current||current.assignment.ownerId!==actor||!same(current.assignment.target,target))return null
      return current.assignment
    },
    async reviewRequest(actor,dealId,tx){
      const current=await grant({dealId},tx)
      if(!current||current.assignment.reviewerId!==actor)return null
      const a=current.assignment
      if(!tx)return a.requestId
      const pin=await registry.pin(tx,a)
      requireActive(pin,current.revoked)
      return {requestId:a.requestId,revoked:AbortSignal.any([pin,current.revoked])}
    },
    async materials(actorId,requestId){
      if(!canonicalId(actorId)||!canonicalId(requestId))return null
      const current=await grant({requestId})
      if(!current)return null
      const {assignment,revoked}=current
      const {ownerId,reviewerId,target}=assignment
      if(actorId!==ownerId&&actorId!==reviewerId)return null
      const db=await host.ownerDb(ownerId)
      if(!db)return null
      const {lead,dealId,evidenceVersion}=target
      const actor={actorId:ownerId,role:'sales'} as const
      await readCrmFields(db,actor,target)
      // Read only the matching latest permission entry. The event time
      // belongs to this job, not to the browser, old intake or current clock.
      const {rows}=await db.query<{evidence:Evidence;occurredAt:string}>(`
        select ev.data#>'{history,0,data}' as evidence,
          to_char(j.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "occurredAt"
        ${assignedProjectFrom}
        join public.profiles reviewer on reviewer.id=$3 and reviewer.role='admin' and reviewer.id<>p.id
        join bao_jobs.work j on j.owner_id=p.id and j.kind='draft' and j.request_id=$4
          and j.source_id=l.id and j.revision=l.version
        cross join lateral public.phase1_lead_evidence(l.id,l.client_id,null,null) ev(data)
        where l.id=$5 and l.version=$6 and d.client_id=$7 and d.contact_id=$8 and o.request_id=$9
          and (ev.data->>'leadVersion')::integer=l.version and ev.data->>'decision'='allowed'
          and (ev.data->>'revision')::integer=$10 and (ev.data#>>'{history,0,revision}')::integer=$10
          and ev.data#>>'{history,0,data,contact_id}'=d.contact_id::text
          and j.created_at between (ev.data#>>'{history,0,at}')::timestamptz and clock_timestamp()
          and j.created_at>=b.created_at limit 2`,
        [dealId,ownerId,reviewerId,requestId,lead.leadId,lead.version,lead.clientId,lead.contactId,target.requestId,evidenceVersion])
      verify(rows.length===1&&Number.isFinite(Date.parse(rows[0].occurredAt)))
      const source=await host.evidence(structuredClone(assignment))
      if(!source||!same(source.assignment,assignment))return null
      const {evidence,occurredAt}=rows[0]
      const stamp=source.authorizationStamp()
      verify(typeof stamp==='string'&&stamp.trim())
      const snapshot=structuredClone({product:source.product,record:{...source.record,
        ownerId,reviewerId,ref:lead,evidence,evidenceVersion}})
      const authorizationStamp=()=>{
        requireActive(revoked)
        verify(source.authorizationStamp()===stamp&&same(source.assignment,assignment))
        return stamp
      }
      authorizationStamp()
      return {assignment,occurredAt,authorizationStamp,research:source.research?.bind(source),
        async current(){
          authorizationStamp()
          return structuredClone(snapshot)
        }}
    },
  }
}
