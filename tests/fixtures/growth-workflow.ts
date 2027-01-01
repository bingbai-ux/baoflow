// One disposable exerciseConnection after setupArchive. The #9 owner remains
// auth.uid() on the fixture's private connection. Never grant either login
// access to this store. A new connection cannot recover its temporary rows.
import { stableRecord } from '../../src/lib/growth/archive'
import { assignedProjectFrom, CrmReadError } from '../../src/lib/growth/crm'
import type { ArchiveSnapshot, CrmArchiveStore } from '../../src/lib/growth/crm-archive'
import type { PilotPolicy } from '../../src/lib/growth/engine'
import type { SalesCharge } from '../../src/lib/growth/sales-quota'
import { mockPlanner } from './growth'
import { draftJob, type DraftAssignment } from '../../src/lib/growth/job-store'
import type { ExerciseDB } from './growth-archive'

function check(condition:unknown):asserts condition{
  if(!condition)throw new CrmReadError('mismatch')
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)

export async function workflowStore(db:ExerciseDB,assignment:DraftAssignment,policy:PilotPolicy):Promise<CrmArchiveStore>{
  if(process.env.BAO_TEST_STACK!=='isolated')throw Error('隔離試験専用です')
  const fixed=structuredClone(assignment),expected=structuredClone(policy)
  const {ownerId,reviewerId,requestId,target}=fixed
  const {dealId,lead}=target
  const job=draftJob(fixed)
  const ready=await db.query(`select 1 from test_growth.limits
    where singleton and policy=$1::jsonb and not stopped and auth.uid()=$2`,[expected,ownerId])
  check(ready.rows.length===1&&expected.disabled===false)
  await db.exec(`create temporary table if not exists growth_workflow (
    request uuid primary key, owner_id uuid not null, deal uuid not null,
    lead uuid not null, revision integer not null, assignment jsonb not null,
    policy jsonb not null, client uuid unique, contact text unique, receipt jsonb,
    unique(owner_id,deal), unique(owner_id,lead,revision),
    check((receipt is null)=(client is null) and (client is null)=(contact is null)),
    check(receipt is null or receipt->>'state' in ('reserved','received','held'))
  ) on commit preserve rows`)

  const match=(input:DraftAssignment)=>check(same(input,fixed))
  const args=[requestId,fixed,expected,ownerId]
  const pinned='request=$1 and assignment=$2::jsonb and policy=$3::jsonb and owner_id=$4 and auth.uid()=$4'
  // Single-connection exercise only. Row locks and the normal readCrmFields
  // checks do not establish #9's cross-enquiry suppression keys, #11's
  // registration order or a production shared budget. No added global lock.
  return {
    registry:{
      async find(tx,owner,deal){
        check(owner===ownerId&&deal===dealId)
        const {rows}=await tx.query<{assignment:DraftAssignment}>(`select assignment
          from pg_temp.growth_workflow where owner_id=$1 and deal=$2 and auth.uid()=$1`,[owner,deal])
        if(!rows.length)return null
        check(rows.length===1)
        match(rows[0].assignment)
        return rows[0].assignment
      },
      async register(tx,input){
        match(input)
        const {rows}=await tx.query(`insert into pg_temp.growth_workflow
          (request,assignment,policy,owner_id,deal,lead,revision)
          select $1::uuid,$2::jsonb,$3::jsonb,$4::uuid,$5::uuid,$6::uuid,$7::integer
          where auth.uid()=$4 on conflict do nothing returning request`,
        [...args,dealId,lead.leadId,lead.version])
        check(rows.length===1)
      },
      async lockScope(tx,input){
        match(input)
        const {rows}=await tx.query(`select l.id ${assignedProjectFrom}
          join public.client_contacts recipient on recipient.id=d.contact_id and recipient.client_id=d.client_id
          join public.profiles reviewer on reviewer.id=$8 and reviewer.role='admin' and reviewer.id<>p.id
          where l.id=$3 and l.version=$4 and d.client_id=$5 and d.contact_id=$6 and o.request_id=$7
          for share of l,d,p,recipient,reviewer nowait`,
        [dealId,ownerId,lead.leadId,lead.version,lead.clientId,lead.contactId,target.requestId,reviewerId])
        check(rows.length===1)
        return new AbortController().signal
      },
      async pin(tx,input){
        match(input)
        const {rows}=await tx.query(`select request from pg_temp.growth_workflow
          where ${pinned} for update nowait`,args)
        check(rows.length===1)
        return new AbortController().signal
      },
      async enqueue(tx,input){
        check(same(input,job))
        const {rows}=await tx.query(`select bao_jobs.enqueue($1,'draft',$2,$3,$4) as id`,
          [ownerId,requestId,lead.leadId,lead.version])
        check(rows.length===1)
      },
    },
    async lock(tx,input){
      match(input)
      // The pinned row is already locked by registry.pin. Include existing
      // exercise charges and held reservations without deducting them twice.
      const {rows}=await tx.query<Omit<ArchiveSnapshot,'quota'>&{charge:SalesCharge|null}>(`
        select f.receipt-'charge' as receipt,f.receipt->'charge' as charge,p.policy,
        p.stopped or exists(select 1 from pg_temp.growth_workflow where receipt->>'state'='held') as stopped,
        (select count(*)::integer from test_growth.drafts)+
          (select count(receipt)::integer from pg_temp.growth_workflow) as calls,
        (select coalesce(sum(units),0)::integer from test_growth.drafts)+
          (select coalesce(sum((receipt->>'units')::integer),0)::integer from pg_temp.growth_workflow) as units
        from pg_temp.growth_workflow f join test_growth.limits p on p.singleton and p.policy=f.policy
        where f.request=$1 and f.assignment=$2::jsonb and f.policy=$3::jsonb and f.owner_id=$4 and auth.uid()=$4`,args)
      check(rows.length===1&&expected.model===mockPlanner.version)
      // Isolated, local mockPlanner only. Two synthetic units, no paid
      // provider. The exercise's confirmed zero never enters a business host.
      const {charge,...row}=rows[0]
      const r=row.receipt
      return {...row,quota:{terms:{ownerId,assignment:'sales',revision:1,policyVersion:expected.version,
        validFrom:0,validUntil:Date.UTC(2099,0,1),maxJpy:0,perCallJpy:0},
        allocatedJpy:0,charge,appliedTo:r?.state==='received'?requestId:null,
        expense:r?{evidenceId:'synthetic-'+requestId,revision:1,confirmed:true,jobId:r.jobId,
          requestId,ownerId,attempt:1,model:mockPlanner.version,units:2,amountJpy:0}:null}}
    },
    async write(tx,input,change){
      match(input)
      async function update(set:string,condition:string,values:unknown[]=[]){
        const {rows}=await tx.query(`update pg_temp.growth_workflow set ${set}
          where ${pinned} and ${condition} returning request`,[...args,...values])
        check(rows.length===1)
      }
      const active="receipt->>'withdrawn'='false'"
      const received=active+" and receipt->>'state'='received'"
      const timestamp='floor(extract(epoch from clock_timestamp())*1000)::bigint'
      switch(change.kind){
        case 'reserve':{
          const r=change.receipt
          check(r.requestId===requestId&&r.clientId===lead.clientId&&r.state==='reserved'&&r.units===expected.unitsPerCall)
          return update('receipt=$5::jsonb,client=$6,contact=$7',`receipt is null and
            not exists(select 1 from test_growth.drafts where client=$6 or contact=$7 or request=$1)`,
          [{...r,charge:change.charge},r.clientId,r.contactTag])
        }
        case 'receive':
          check(change.draft.writerId===ownerId&&change.draft.requestId===requestId)
          return update(`receipt=receipt||jsonb_build_object('state','received','draft',$5::jsonb,
              'units',$6::integer,'charge',$7::jsonb)`,
            active+" and receipt->>'state'='reserved' and (receipt->>'units')::integer>=$6",
            [change.draft,change.used,change.charge])
        case 'assess':
          check(change.assessment.reviewerId===reviewerId&&change.assessment.requestId===requestId)
          return update(`receipt=receipt||jsonb_build_object('assessment',$5::jsonb,'recorded',${timestamp})`,
            received+" and receipt->'assessment'='null'::jsonb",[change.assessment])
        case 'handoff':
          return update(`receipt=receipt||jsonb_build_object('handed',${timestamp})`,
            received+" and receipt#>>'{assessment,decision}'='recommend' and receipt->'handed'='null'::jsonb")
        case 'withdraw':
          return update("receipt=receipt||jsonb_build_object('withdrawn',true)",'receipt is not null')
        case 'hold':
          return update("receipt=receipt||jsonb_build_object('state','held')","receipt->>'state'='reserved'")
      }
    },
  }
}
