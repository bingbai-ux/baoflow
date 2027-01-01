import { inOrder, receiptInOrder, stableRecord, type Assessment, type Binding, type CrmDecisions, type ReviewerCheck, type Saved } from './archive'
import { CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { requireReview } from './review'
import { databaseTime } from './clock'
import { withinRights } from './editorial'
import type { StaffScope } from '../contracts/work'

// Private server connection, bound to the sales owner by the authenticated
// host. None of these methods switch roles or establish a session.
type Transaction={query<T>(sql:string,params?:unknown[]):Promise<{rows:T[]}>}
type Database={transaction<T>(run:(tx:Transaction)=>Promise<T>):Promise<T>}
type Storage={
  // Lock and verify the original bindingRecord digest, draft, prior verdict and any hold.
  load(tx:Transaction,b:Binding):Promise<Saved|null>
  reread(tx:Transaction,b:Binding):Promise<Saved|null>
  withdraw(tx:Transaction,b:Binding):Promise<void>
  assess(tx:Transaction,b:Binding,assessment:Assessment):Promise<void>
  handoff(tx:Transaction,b:Binding):Promise<void>
}

// PostgreSQL reports lock timeout, cancellation, serialization failure and
// deadlock separately from a CRM refusal. No automatic retry, even on abort.
function interrupted(error:unknown){
  if(!error || typeof error!=='object')return false
  const {code,name}=error as {code?:string;name?:string}
  return name==='AbortError' || name==='TimeoutError' ||
    !!code && ['55P03','57014','40001','40P01','ABORT_ERR'].includes(code)
}

// A single monotonic budget per archive operation. Business evidence times
// still come from this transaction's database, never the application clock.
// Re-arm only when the remaining millisecond budget falls. PostgreSQL limits
// the whole statement as well as each lock and retains stricter local limits.
function timedTransaction(connection:Transaction,remaining:()=>number){
  let aborted=false,armed=0
  let limits:{locks:number;statement:number}|undefined
  const tx:Transaction={async query<T>(sql:string,params?:unknown[]){
    try{
      const ms=remaining()
      // An aborted SQL statement must reach the savepoint before another
      // query can run. A rollback also restores the pre-savepoint settings.
      if(sql==='rollback to savepoint growth_permission')armed=0
      else if(armed!==ms){
        if(!limits){
          const {rows}=await connection.query<{locks:number;statement:number}>(`select
            least($1::integer,min(nullif(setting::integer,0))) as locks,
            least($1::integer,min(nullif(setting::integer,0))
              filter (where name='statement_timeout')) as statement
            from pg_catalog.pg_settings where name in ('lock_timeout','statement_timeout')
            having count(*)=2`,[ms])
          const scope=rows[0]
          if(rows.length!==1||!scope||![scope.locks,scope.statement].every(v=>Number.isSafeInteger(v)&&v>0&&v<=ms))
            throw new CrmReadError('unavailable')
          limits=scope
        }
        const left=remaining()
        await connection.query(`select set_config('lock_timeout',$1::text,true) as locks,
          set_config('statement_timeout',$2::text,true) as statement`,
          [Math.min(limits.locks,left),Math.min(limits.statement,left)])
        armed=left
        remaining()
      }
      const result=await connection.query<T>(sql,params)
      remaining()
      return result
    }catch(error){
      if(!interrupted(error))throw error
      aborted=true
      throw new CrmReadError('unavailable')
    }
  }}
  return {tx,aborted:()=>aborted}
}

async function permitted(tx:Transaction,b:Binding,target:CrmTarget,row:Saved,submitted?:Assessment){
  const {job,reviewerId}=b
  const {leadId,clientId,contactId,version}=target.lead
  if(!b.crmTarget||stableRecord(b.crmTarget)!==stableRecord(target)||
     job.kind!=='draft'||b.assignment!=='sales'||job.source_id!==leadId||job.revision!==version||
     job.owner_id===reviewerId)throw new CrmReadError('mismatch')
  if(!row.times||!receiptInOrder(row)||(submitted&&!inOrder(row.draft,submitted,row.times.read)))
    throw new CrmReadError('chronology')

  // READ COMMITTED is important: the SELECT following a wait must see the
  // winner's commit. A single statement with an earlier snapshot is unsafe.
  const receipt=await tx.query(`select id from bao_jobs.work
    where owner_id=$1 and request_id=$2 and source_id=$3 and revision=$4 and kind='draft'
      and status='done' and result_id=request_id and attempts=$5
      and floor(extract(epoch from started_at)*1000)=$6 and floor(extract(epoch from updated_at)*1000)=$7
      and current_setting('transaction_isolation')='read committed' for share`,
    [job.owner_id,job.request_id,leadId,version,row.attempt,row.times.started,row.times.finished])
  if(receipt.rows.length!==1)throw new CrmReadError('mismatch')

  // #9 locks the lead before appending its evidence. Protect the target
  // company too: an unbound, previously stopped enquiry can be linked later.
  const match=await tx.query(`select l.id from public.sales_leads l
    join public.clients company on company.id=l.client_id
    join public.client_contacts recipient on recipient.id=$3 and recipient.client_id=company.id
    join public.deals d on d.id=$4 and d.client_id=company.id and d.contact_id=recipient.id and d.sales_user_id=$5
    join public.profiles writer on writer.id=l.owner_id and writer.id=auth.uid() and writer.role='sales'
    join public.profiles reviewer on reviewer.id=$6 and reviewer.role='admin'
    where l.id=$1 and l.client_id=$2 and l.owner_id=$5 and l.version=$7
    for share of l,recipient,d,writer,reviewer for update of company`,
    [leadId,clientId,contactId,target.dealId,job.owner_id,reviewerId,version])
  if(match.rows.length!==1)throw new CrmReadError('mismatch')

  // A brand/address removal can invalidate a previously verified contact.
  for(const [table,field] of [['brands','brand_id'],['client_addresses','address_id']]){
    await tx.query(`select id from public.${table} where client_id=$2
      and id=(public.phase1_lead_evidence($1,$2,null,null)#>>'{history,0,data,${field}}')::uuid for share`,
      [leadId,clientId])
  }

  // Check before any use. A new cross-company stop can still arrive here;
  // staged writes stay inside the savepoint until the final check below.
  await readCrmFields(tx,{actorId:job.owner_id,role:'sales'},target)
  const at=await databaseTime(tx)
  if(at<row.times.read)throw new CrmReadError('chronology')
  return {...row,times:{...row.times,read:at}}
}

// fingerprint() includes the original guide as the first record's guide.
// Read the expiry from the verified binding. Accepting it as a separate
// parameter would allow a caller to extend the rights of a saved draft.
function boundExpiry(binding:Binding):string{
  const snapshot=JSON.parse(binding.stamp)
  const until=Array.isArray(snapshot)&&snapshot[0]?.guide?.validUntil
  if(typeof until!=='string')throw new CrmReadError('permission')
  return until
}

type Checked=Awaited<ReturnType<typeof permitted>>
export function crmDecisions(db:Database,storage:Storage,target:CrmTarget,actor:StaffScope,
  assignment?:ReviewerCheck):CrmDecisions{
  const fixed=structuredClone(target)
  const {actorId,role}=actor
  async function guarded<T>(b:Binding,use:(tx:Transaction,row:Checked,until:string)=>Promise<T>,submitted?:Assessment):Promise<T>{
    const limit=b.policy.timeoutMs
    if(!Number.isSafeInteger(limit)||limit<1||limit>30_000)throw new CrmReadError('unavailable')
    const expires=performance.now()+limit
    const remaining=()=>{
      const ms=Math.ceil(expires-performance.now())
      if(!Number.isSafeInteger(ms)||ms<1||ms>limit)throw new CrmReadError('unavailable')
      return ms
    }
    let revoked:AbortSignal|undefined
    const requireAssigned=()=>{
      if(assignment&&(!(revoked instanceof AbortSignal)||revoked.aborted))
        throw Error('審査担当の割当を確認できません')
    }
    const outcome=await db.transaction(async connection=>{
      const {tx,aborted}=timedTransaction(connection,remaining)
      const row=await storage.load(tx,b)
      if(!row)throw Error('保存済みの下書きを確認してください')
      await tx.query('savepoint growth_permission')
      const hold=async(error:unknown)=>{
        // Roll back the entire attempt. A fresh read of the same receipt
        // is required; neither the old decision nor the hold is changed.
        if(aborted() || interrupted(error))throw new CrmReadError('unavailable')
        // The original receipt lock survives rolling back this operation.
        await tx.query('rollback to savepoint growth_permission')
        await storage.withdraw(tx,b)
        remaining()
        return {ok:false,error:error instanceof CrmReadError?error:new CrmReadError('unavailable')} as const
      }
      let checked,until
      try{
        until=boundExpiry(b)
        checked=await permitted(tx,b,fixed,row,submitted)
        if(!withinRights(until,checked.times.read))throw new CrmReadError('permission')
      }catch(error){return hold(error)}
      let value:T
      try{value=await use(tx,checked,until)}
      catch(error){
        if(error instanceof CrmReadError || interrupted(error))return hold(error)
        throw error
      }
      // Pin the assignment on this connection after the receipt read or
      // staged verdict. Losing the reviewer rolls back this operation without
      // marking the customer as withdrawn. No host lookup under the barrier.
      if(assignment)revoked=await assignment(tx)
      requireAssigned()
      try{
        // #9 can suppress another company through a shared phone/address.
        // No shared writer key exists. Acquire the table barrier last: no
        // business callback, draft write or storage reread while holding it.
        await tx.query('lock table only bao_evidence.entries in share mode')
        await readCrmFields(tx,{actorId:b.job.owner_id,role:'sales'},fixed)
        const at=await databaseTime(tx)
        if(at<checked.times.read)throw new CrmReadError('chronology')
        if(!withinRights(until,at))throw new CrmReadError('permission')
        // read() returns this fresh projection, with the post-wait sample.
        checked.times.read=at
      }catch(error){return hold(error)}
      requireAssigned()
      remaining()
      return {ok:true,value} as const
    })
    // A delayed acknowledgement may follow a real commit. Suppress the
    // response and require lookup of this receipt, never an automatic retry.
    remaining()
    // Throwing inside the transaction would erase the hold on a retry.
    if(!outcome.ok)throw outcome.error
    requireAssigned()
    return outcome.value
  }
  function save<T>(b:Binding,write:(tx:Transaction,row:Saved)=>Promise<T>,submitted?:Assessment):Promise<T>{
    return guarded(b,async(tx,checked,until)=>{
      const value=await write(tx,checked)
      // The write can itself wait. Check the timestamp actually recorded,
      // preserving an earlier verdict or first handoff on a late reply.
      let saved
      try{saved=await storage.reread(tx,b)}catch(error){
        if(interrupted(error))throw error
        throw new CrmReadError('unavailable')
      }
      if(!saved?.times||!receiptInOrder(saved)||saved.times.read<checked.times.read||
         stableRecord(saved.assessment)!==stableRecord(submitted??checked.assessment))
        throw new CrmReadError('chronology')
      const storedAt=submitted?saved.times.recorded:saved.times.handed
      if(storedAt===null||(checked.times.handed===null?storedAt<checked.times.read:storedAt!==checked.times.handed))
        throw new CrmReadError('chronology')
      if(!withinRights(until,storedAt))throw new CrmReadError('permission')
      return value
    },submitted)
  }
  return {
    forReviewer(check){
      if(role!=='admin'||typeof check!=='function')throw Error('審査担当を照合してください')
      return crmDecisions(db,storage,fixed,{actorId,role},check)
    },
    async read(b){
      b=structuredClone(b)
      if(!((role==='sales'&&actorId===b.job.owner_id)||(role==='admin'&&actorId===b.reviewerId)))
        throw Error('閲覧担当が違います')
      return guarded(b,async(_tx,row)=>row)
    },
    async assess(b,result){
      b=structuredClone(b)
      result=structuredClone(result)
      if(role!=='admin'||actorId!==b.reviewerId||result.reviewerId!==actorId||result.requestId!==b.job.request_id)
        throw Error('審査担当・受付が違います')
      requireReview(result)
      await save(b,async(tx,row)=>{
        if(row.assessment)throw Error('審査済みです')
        await storage.assess(tx,b,result)
      },result)
    },
    async decide(b,check){
      b=structuredClone(b)
      if(role!=='sales'||actorId!==b.job.owner_id)throw Error('営業担当が違います')
      return save(b,async(tx,row)=>{
        const review=row.assessment
        if(!review||review.decision!=='recommend'||review.reviewerId!==b.reviewerId||review.requestId!==b.job.request_id)
          throw Error('保存済みの独立審査を確認してください')
        requireReview(review)
        const result=check(row)
        if(result && typeof (result as {then?:unknown}).then==='function')throw Error('同時点での照合が必要です')
        await storage.handoff(tx,b)
        return result
      })
    },
  }
}
