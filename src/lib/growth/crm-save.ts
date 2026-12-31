import { stableRecord, type Assessment, type Binding, type GrowthArchive, type Saved } from './archive'
import { CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { requireReview } from './review'
import type { StaffScope } from '../contracts/work'

// Private server connection, bound to the sales owner by the authenticated
// host. None of these methods switch roles or establish a session.
type Transaction={query<T>(sql:string,params?:unknown[]):Promise<{rows:T[]}>}
type Database={transaction<T>(run:(tx:Transaction)=>Promise<T>):Promise<T>}
type Storage={
  // Lock and verify the original bindingRecord digest, draft, prior verdict and any hold.
  load(tx:Transaction,b:Binding):Promise<Saved|null>
  withdraw(tx:Transaction,b:Binding):Promise<void>
  assess(tx:Transaction,b:Binding,assessment:Assessment):Promise<void>
  handoff(tx:Transaction,b:Binding):Promise<void>
}

async function permitted(tx:Transaction,b:Binding,target:CrmTarget,attempt:number){
  const {job,reviewerId}=b
  const {leadId,clientId,contactId,version}=target.lead
  if(!b.crmTarget||stableRecord(b.crmTarget)!==stableRecord(target)||
     job.kind!=='draft'||b.assignment!=='sales'||job.source_id!==leadId||job.revision!==version||
     job.owner_id===reviewerId)throw new CrmReadError('mismatch')

  // READ COMMITTED is important: the SELECT following a wait must see the
  // winner's commit. A single statement with an earlier snapshot is unsafe.
  const receipt=await tx.query(`select id from bao_jobs.work
    where owner_id=$1 and request_id=$2 and source_id=$3 and revision=$4 and kind='draft'
      and status='done' and result_id=request_id and attempts=$5
      and current_setting('transaction_isolation')='read committed' for share`,
    [job.owner_id,job.request_id,leadId,version,attempt])
  if(receipt.rows.length!==1)throw new CrmReadError('mismatch')

  // #9 locks the lead before appending its evidence. Protect the target
  // company too: an unbound, previously stopped enquiry can be linked later.
  const match=await tx.query(`select l.id from public.sales_leads l
    join public.clients company on company.id=l.client_id
    join public.client_contacts recipient on recipient.id=$3 and recipient.client_id=company.id
    join public.deals d on d.id=$4 and d.client_id=company.id and d.contact_id=recipient.id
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

  // #9 can suppress another company via a shared address/phone. Its writers
  // do not lock a common key, and a new row cannot be locked in advance.
  // Keep this barrier last. No model, network, or user work inside it.
  await tx.query('lock table only bao_evidence.entries in share mode')
  await readCrmFields(tx,{actorId:job.owner_id,role:'sales'},target)
}

export function crmDecisions(db:Database,storage:Storage,target:CrmTarget,actor:StaffScope):Pick<GrowthArchive,'assess'|'decide'>{
  const fixed=structuredClone(target)
  const {actorId,role}=actor
  async function save<T>(b:Binding,write:(tx:Transaction,row:Saved)=>Promise<T>):Promise<T>{
    const outcome=await db.transaction(async tx=>{
      const row=await storage.load(tx,b)
      if(!row)throw Error('保存済みの下書きを確認してください')
      await tx.query('savepoint growth_permission')
      try{
        await permitted(tx,b,fixed,row.attempt)
      }catch(error){
        // Recover an aborted SQL statement before recording the hold. The
        // verified draft lock was acquired before the savepoint and remains.
        await tx.query('rollback to savepoint growth_permission')
        await storage.withdraw(tx,b)
        return {ok:false,error:error instanceof CrmReadError?error:new CrmReadError('unavailable')} as const
      }
      return {ok:true,value:await write(tx,row)} as const
    })
    // Throwing inside the transaction would erase the hold on a retry.
    if(!outcome.ok)throw outcome.error
    return outcome.value
  }
  return {
    async assess(b,result){
      b=structuredClone(b)
      result=structuredClone(result)
      if(role!=='admin'||actorId!==b.reviewerId||result.reviewerId!==actorId||result.requestId!==b.job.request_id)
        throw Error('審査担当・受付が違います')
      requireReview(result)
      await save(b,async(tx,row)=>{
        if(row.assessment)throw Error('審査済みです')
        await storage.assess(tx,b,result)
      })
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
