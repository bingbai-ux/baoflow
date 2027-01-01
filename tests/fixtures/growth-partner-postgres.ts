import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createCaseInbox } from '../../src/lib/growth/case-inbox'
import { assignedCrmTarget } from '../../src/lib/growth/crm-account'
import { CrmReadError } from '../../src/lib/growth/crm'
import { readSalesOrder, type SalesPartnerSource } from '../../src/lib/growth/partner-orders'
import { readRecordedOrder } from '../../src/lib/growth/outcome'
import { readPartnerPosting, type PartnerPosting } from '../../src/lib/growth/partner-outcome'
import type { Term } from '../../src/lib/leads/lead'
import { conditions, director, facts, id, reviewer } from './growth'
import type { ExerciseDB } from './growth-archive'
import type { CrmCommands } from './growth-crm-save'
import { order100, paperCup, sales } from './standard-cup'

type Login=NonNullable<Parameters<typeof createCaseInbox>[1]>

// Only for a rollback-only synthetic snapshot in the existing isolated PG
// fixture. This supplies historical documents, not issuance or a customer
// response. The quote and project get their actual revisions from #9.
export async function seedPartnerDocuments(db:ExerciseDB,dealId:string){
  const ready=await db.query<{ok:boolean}>(`select current_user='postgres' and auth.uid()=$1
    and to_regclass('test_growth.drafts') is not null and exists(
      select 1 from public.deals d join public.sales_lead_cases c on c.deal_id=d.id
       where d.id=$2 and d.client_id=$3 and d.sales_user_id=auth.uid()
         and c.term_revision=1 and not c.quoted and not c.agreed) as ok`,
  [sales.actorId,dealId,order100.clientId])
  assert.deepEqual(ready.rows,[{ok:true}])
  return (await insertDocuments(db,dealId,order100.offerId,order100.agreementId)).revision
}

// The creative case has no referral contract or test_growth archive. Use its
// actual revised adoption as a separate guard. Never reuse either comparison
// order's agreement number or leave the historical documents behind.
export async function withCreativeDocuments(db:ExerciseDB,dealId:string,requestId:string,seal:string,
  run:(docs:Awaited<ReturnType<typeof insertDocuments>>&{companyId:string;campaignId:string
    rootId:string;firstJob:string;lastJob:string})=>Promise<void>){
  assert.equal(process.env.BAO_TEST_STACK,'isolated')
  assert.deepEqual(process.argv.slice(2),['--creative-revision'])
  await db.exec('begin isolation level read committed')
  try{
    const ready=await db.query<{campaignId:string;rootId:string;firstJob:string;lastJob:string}>(`
      select j.source_id as "campaignId",root.request_id as "rootId",root.id::text as "firstJob",j.id::text as "lastJob"
      from public.deals d join public.sales_lead_cases c on c.deal_id=d.id
        join bao_jobs.work j on j.owner_id=d.sales_user_id and j.kind='draft' and j.request_id=$4
        join bao_jobs.work root on root.source_id=j.source_id and root.owner_id=j.owner_id
          and root.kind='draft' and root.request_id::text=j.creative_archive->>'rootId'
      where current_user='postgres' and auth.uid()=$1 and d.id=$2 and d.client_id=$3
        and d.sales_user_id=auth.uid() and c.term_revision is null
        and not (c.quoted or c.agreed or c.mismatched or c.archived or c.missing_evidence)
        and j.status='done' and j.result_id=j.request_id and root.revision<j.revision
        and j.creative_archive->>'dealId'=d.id::text and j.creative_archive->>'directorId'=$5
        and j.creative_archive->>'reviewerId'=$6 and j.creative_archive#>>'{copy,assessment,decision}'='recommend'
        and root.creative_archive#>>'{link,stage}'='adopted'
        and root.creative_archive#>>'{link,edition,seal}'=$7
        and root.creative_archive#>>'{link,edition,requestId}'=j.request_id::text limit 2`,
    [sales.actorId,dealId,order100.clientId,requestId,director.actorId,reviewer.actorId,seal])
    assert.equal(ready.rows.length,1)
    // A fresh synthetic issuer on this agreement only. Never change a
    // registered company or share the agency exercise's invoice.
    const companyId=randomUUID()
    const docs=await insertDocuments(db,dealId,randomUUID(),randomUUID(),companyId)
    await run({...docs,...ready.rows[0],companyId})
  }finally{await db.exec('rollback')}
  const after=await db.query(`select 1 from public.order_agreements where deal_id=$1
    union all select 1 from public.price_offers where deal_id=$1`,[dealId])
  assert.deepEqual(after.rows,[])
}

async function insertDocuments(db:ExerciseDB,dealId:string,offerId:string,agreementId:string,companyId?:string){
  const product=id(701),variant=id(702),quote=id(703)
  await db.query('insert into public.deal_products(id,deal_id,product_no,description) values($1,$2,1,$3)',
    [product,dealId,paperCup.name])
  await db.query("insert into public.deal_product_variants(id,product_id,variant_label) values($1,$2,'標準')",
    [variant,product])
  await db.query(`insert into public.deal_quotes(id,deal_id,variant_id,quantity,selling_price_jpy,
    total_billing_jpy,total_billing_tax_jpy,status) values($1,$2,$3,100,25.33,2533,2787,'approved')`,
  [quote,dealId,variant])
  const {rows}=await db.query<{revision:string;price_revision:string}>(`
    select h.revision,q.price_revision from public.deal_quotes q join bao_spec.heads h on h.deal_id=q.deal_id
    where q.id=$1 and q.deal_id=$2`,[quote,dealId])
  assert.equal(rows.length,1)
  const {revision,price_revision}=rows[0]
  const line={quote_id:quote,price_revision,quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533}
  // The database binds the existing synthetic contact. No token, address or
  // message leaves PG. No permission, guard or trigger is changed.
  const recipient=`from public.deals d join public.client_contacts c
    on c.id=d.contact_id and c.client_id=d.client_id where d.id=$1 and d.sales_user_id=auth.uid()`
  await db.query(`insert into public.price_offers(deal_id,id,round,token,status,snapshot,choices,
    contact_name,contact_email,created_by,decided_at,expires_at)
    select d.id,$2,1,gen_random_uuid()::text,'approved',$3::jsonb,$4::jsonb,
    c.name,c.email,auth.uid(),now(),now()+interval '1 day' ${recipient}`,
  [dealId,offerId,{revision,items:[{product_id:product,options:[line]}]},[quote]])
  await db.query(`insert into public.order_agreements(deal_id,id,seq,invoice_number,token,status,issue_date,
    due_date,snapshot,contact_name,contact_email,created_by,agreed_at,expires_at)
    select d.id,$2,1,d.deal_code||'-I1',gen_random_uuid()::text,'agreed',current_date,current_date+1,
    $3::jsonb,c.name,c.email,auth.uid(),now(),now()+interval '1 day' ${recipient}`,
  [dealId,agreementId,{...order100.invoice,revision,lines:[line],
    ...(companyId?{issuer:{id:companyId,name:'SYNTHETIC CREATIVE ISSUER'}}:{})}])
  return {revision,offerId,agreementId,quote,price_revision}
}

// Back under the salesperson's role, compare that one order with *separate*
// synthetic accounting, independent review and payment-history sources.
export async function verifyPartnerHistory(db:ExerciseDB,crm:CrmCommands,identify:Login,dealId:string,
  sibling:string,invoiceRevision:string,logins?:Readonly<{reviewer:Login;director:Login}>){
  const ownerId=sales.actorId
  const target=await assignedCrmTarget(db,ownerId,dealId)
  const {lead}=target
  const {candidateId,term,wonOn}=await crm.one<{candidateId:string;term:Term;wonOn:string}>(`
    select e.request_id as "candidateId",to_jsonb(t)-'lead_id'-'created_by' as term,
      (a.agreed_at at time zone 'Asia/Tokyo')::date::text as "wonOn"
    from public.sales_lead_events e join public.sales_referral_terms t
      on e.lead_id=t.lead_id and e.term_revision=t.revision
    join public.order_agreements a on a.deal_id=e.deal_id and a.status='agreed' and a.id=$3
    where e.deal_id=$1 and e.lead_id=$2 and e.action='candidate' and t.revision=1
      and e.actor_id=auth.uid() and t.created_by=auth.uid() and current_user='authenticated'`,
  [dealId,lead.leadId,order100.agreementId])
  assert.equal(term.rate_bps,400)
  const ref={...facts.ref,dealId}
  const order={...order100,dealId,source:'record'} as const
  const edition={invoiceRevision,saleRevision:1}
  const service='appointment' as const,reviewerId=reviewer.actorId,evidenceId=id(710)
  const allocation={...facts.allocations[0],term}
  const schedule={actorId:id(11),partnerId:id(10),contractId:id(12),termRevision:1,
    confirmationId:id(13),scheduleId:id(711),scheduledJpy:60}
  const paid={state:'settled' as const,receiptId:id(712),recordedJpy:60}
  const contract={actorId:id(11),partnerId:id(10),contractId:id(12),authorId:ownerId,
    service,term:structuredClone(term),active:true}
  const outcome={ref,lead,order,wonOn,state:'recognized' as const,first:true,
    link:{...facts.link,lead_id:lead.leadId,lead_version:lead.version,deal_id:dealId},
    costJpy:null,returnedNetJpy:0,bookedJpy:2533,freightNetJpy:0,
    allocations:[{...allocation,scheduleId:id(711)}]}
  const claim={target,outcome,edition,purchase:null,recipient:null,contracts:[contract],expenses:null}
  const approval=new AbortController()
  const review={ownerId,ref,target,candidateId,reviewerId,evidenceId,acquisition:ref,wonOn,first:true,
    revision:1,edition:{...edition},primaryContractId:id(12),returnedNetJpy:0,bookedJpy:2533,freightNetJpy:0,
    assignment:{ref,evidenceId,reviewerId,active:true},invalidated:approval.signal,
    entries:[{service,amountJpy:60,allocation:structuredClone(allocation)}]}
  const statement={ownerId,ref,evidenceId,complete:true,revision:1,reviewRevision:1,
    invalidated:new AbortController().signal,schedules:[{...schedule,result:null as typeof paid|null}]}
  let payments=0
  const history={acquisition:ref,cases:[claim],invalidated:new AbortController().signal}
  const source:SalesPartnerSource={
    ownerDb:async id=>id===ownerId?db:null,
    history:async(actor,key)=>actor.actorId===ownerId&&key.dealId===dealId?history:null,
    async review(actor,key){
      if(actor.actorId!==ownerId||key.dealId!==dealId)return null
      if(logins&&(await logins.reviewer())?.actor!==reviewerId)return null
      return review
    },
    payments:async(actor,key)=>{
      assert.equal(actor.actorId,ownerId)
      assert.equal(key.dealId,dealId)
      payments++
      return statement
    },
  }
  const {ownerDb,...partnerEvidence}=source
  const open=createCaseInbox({ownerDb,partnerEvidence},identify).referralReview
  const observed=async(stage:'scheduled'|'paid',returned:boolean)=>{
    const result=await open(dealId)
    assert.ok(result.status==='observed')
    assert.deepEqual([result.channel,result.partialReturn,result.shares],['assisted',returned,[{service,stage}]])
    assert.ok(!result.canContact&&!result.canOrder&&!result.canPay)
    assert.doesNotMatch(JSON.stringify(result),/0000-4000|Jpy|contractId|receiptId|actorId/)
  }
  // A separate, synthetic expense on this order only. Keep the sales
  // history cost-free. No live ledger, attribution or payment is implied.
  const initial:PartnerPosting={saleRevision:1,reviewRevision:1,paymentRevision:1,evidenceId:id(710),
    entries:[{contractId:id(12),confirmationId:id(13),scheduleId:id(711),expenseId:701,basis:'additional'}]}
  const adjusted:PartnerPosting={...initial,saleRevision:2,reviewRevision:2,paymentRevision:2}
  async function management(posted:PartnerPosting){
    assert.ok(logins)
    assert.equal((await identify())?.actor,ownerId)
    assert.equal((await logins.director())?.actor,conditions.directorId)
    const original=await readRecordedOrder({async agreement(actor,key){
      assert.deepEqual(actor,sales)
      assert.deepEqual(key,ref)
      return (await readSalesOrder(db,actor.actorId,claim,key))?.order??null
    }},sales,ref,history.invalidated)
    assert.deepEqual(original,order)
    const selected={...claim,outcome:{...outcome,costJpy:facts.costJpy},
      expenses:[{id:701,basis:'additional' as const,jpy:60}]}
    const issued=await readPartnerPosting(source,db,sales,[selected],selected,original,ref,posted,invoiceRevision)
    assert.equal((await logins.director())?.actor,director.actorId)
    assert.equal((await identify())?.actor,ownerId)
    return issued
  }
  assert.equal((await open(sibling)).status,'hold')
  if(logins){
    assert.equal(process.env.BAO_TEST_STACK,'isolated')
    assert.deepEqual(process.argv.slice(2),['--sales-evidence'])
    assert.equal((await logins.reviewer())?.actor,reviewerId)
    assert.equal((await logins.director())?.actor,director.actorId)
    assert.equal(new Set([ownerId,reviewerId,director.actorId]).size,3)
    const denied=await createCaseInbox({ownerDb,partnerEvidence},logins.director).referralReview(dealId)
    assert.ok(denied.status==='hold'&&!('shares' in denied)&&!denied.canPay)
  }
  assert.equal(payments,0)
  await observed('scheduled',false)
  const before=logins?await management(initial):null
  if(before)assert.deepEqual(before.measured(director,lead,conditions),
    {grossProfitJpy:733,acquisitionJpy:180,contributionJpy:553})
  // Same fee after the return. A refreshed sale needs a matching independent
  // review and payment edition. No new transfer or second payable is created.
  edition.saleRevision++
  Object.assign(outcome,{returnedNetJpy:100,bookedJpy:2433})
  const stale=await open(dealId)
  assert.ok(stale.status==='hold'&&!('shares' in stale))
  Object.assign(review,{revision:2,returnedNetJpy:100,bookedJpy:2433,edition:{...edition}})
  assert.equal((await open(dealId)).status,'hold')
  if(before){
    assert.throws(before.confirm)
    await assert.rejects(management(adjusted),/紹介・営業支援の審査版と計上内訳/)
  }
  Object.assign(statement,{revision:2,reviewRevision:2})
  await observed('scheduled',true)
  const after=logins?await management(adjusted):null
  const corrected={grossProfitJpy:633,acquisitionJpy:180,contributionJpy:453}
  if(after)assert.deepEqual(after.measured(director,lead,conditions),corrected)
  statement.schedules[0].result=paid
  statement.revision++
  Object.assign(outcome.allocations[0],{receiptId:id(712),recordedJpy:60})
  await observed('paid',true)
  if(after){
    assert.throws(after.confirm)
    // A matching amount and revision without this receipt are insufficient.
    const incomplete={...adjusted,paymentRevision:3}
    await assert.rejects(management(incomplete),/紹介・営業支援の審査版と計上内訳/)
    const settled={...incomplete,entries:[{...incomplete.entries[0],receiptId:id(712)}]}
    const verified=await management(settled)
    assert.deepEqual(verified.measured(director,lead,conditions),corrected)
    assert.throws(()=>verified.measured(sales,lead,conditions))
    assert.throws(()=>verified.measured(reviewer,lead,conditions))
    const reads=payments
    approval.abort()
    assert.throws(verified.confirm)
    assert.equal((await open(dealId)).status,'hold')
    await assert.rejects(management(settled),e=>e instanceof CrmReadError&&e.reason==='unavailable')
    assert.equal(payments,reads)
  }
  edition.saleRevision++
  Object.assign(outcome,{state:'cancelled',bookedJpy:null})
  const cancelled=await open(dealId)
  assert.ok(cancelled.status==='cancelled'&&!('shares' in cancelled)&&!cancelled.canPay)
  assert.equal(statement.schedules.length,1)
  assert.deepEqual(statement.schedules[0].result,paid)
}
