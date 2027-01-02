// One disposable #9 CRM. Project IDs, assignments and channels come from
// the existing lead commands. The two order documents, buyer publications,
// return and staff session are synthetic. No payment record is issued.
import assert from 'node:assert/strict'
import test from 'node:test'
import {PGlite} from '@electric-sql/pglite'
import {prepareGrowthCrm} from './fixtures/growth-crm.ts'
import {referralCase} from './fixtures/growth-crm-referral.ts'
import {confirmedReorderExample} from './fixtures/commerce-confirmed-reorders.ts'
import {bindBuyerSession,buyerSessionSql} from '../src/lib/commerce/buyer-session.ts'
import {portalBuyerSql,portalOrderSql} from '../src/lib/commerce/portal-originals.ts'
import {sales} from './fixtures/standard-cup.ts'
import {campaignCosts,conditions,director,id,referralRecord,reviewer} from './fixtures/growth.ts'
import {publishedExample} from './hq-cost-review.mjs'
import {readCampaignPosting} from '../src/lib/growth/case-outcome.ts'
import {createCaseInbox} from '../src/lib/growth/case-inbox.ts'
import {bindCampaignEdition} from '../src/lib/growth/campaign-case.ts'
import {connectOutcomeRecords} from '../src/lib/growth/outcome-records.ts'
import {projectOutcome} from '../src/lib/growth/outcome.ts'
import {assignedCrmTarget} from '../src/lib/growth/crm-account.ts'
import {createSalesPartnerHistory,bindAssignedPartnerHistory} from '../src/lib/growth/partner-orders.ts'

// Read the immutable #9 candidate from the salesperson's own CRM. The
// contract, review and empty settlement statement are independent synthetic
// examples for the returned edition only. No instruction or transfer.
async function referralForRepeat(crm,f,target,wonOn){
  const {candidateId,term}=await crm.one(`select e.request_id as "candidateId",
      to_jsonb(t)-'lead_id'-'created_by' as term
    from public.sales_lead_events e join public.sales_referral_terms t
      on t.lead_id=e.lead_id and t.revision=e.term_revision
    where e.lead_id=$1 and e.deal_id=$2 and e.action='candidate' and t.revision=1
      and e.actor_id=auth.uid() and t.created_by=auth.uid()`,[target.lead.leadId,target.dealId])
  assert.deepEqual([term.coverage,term.rate_bps],['including_repeats',400])
  const ref=f.second,ownerId=sales.actorId,reviewerId=reviewer.actorId
  const edition={invoiceRevision:f.next.agreement.snapshot.revision,saleRevision:2}
  const scope={ownerId,target,ref,edition,wonOn,first:false,returnedNetJpy:100,freightNetJpy:0,bookedJpy:2433}
  const contract={partnerId:id(10),actorId:id(11),contractId:id(12),active:true,term}
  const share={...contract,termRevision:1,eligibleJpy:1400,confirmationId:id(13)}
  const signed=new AbortController(),authorized=new AbortController(),ledger=new AbortController()
  const claim={...structuredClone(scope),period:{from:wonOn,through:wonOn},invalidated:signed.signal,
    contracts:[{...contract,authorId:ownerId,service:'referral'}],allocations:[structuredClone(share)]}
  const evidenceId=id(770)
  const review={...structuredClone(scope),acquisition:f.first,evidenceId,candidateId,reviewerId,
    revision:2,primaryContractId:id(12),assignment:{ref,evidenceId,reviewerId,active:true},
    invalidated:authorized.signal,entries:[{service:'referral',amountJpy:56,allocation:structuredClone(share)}]}
  const statement={ownerId,ref,evidenceId,revision:1,reviewRevision:2,complete:true,
    schedules:[],invalidated:ledger.signal}
  let appointed=false,reads=0
  return {
    async referral(actor,key){
      assert.deepEqual([actor,key],[sales,target])
      return signed.signal.aborted?null:claim
    },
    records:{
      async review(actor,key){
        assert.deepEqual([actor,key],[sales,target])
        return appointed?review:null
      },
      async payments(actor,key){
        assert.deepEqual([actor,key],[sales,target])
        reads++
        return statement
      },
    },
    appoint(){assert.equal(reads,0);appointed=true},
    withdraw(){assert.ok(reads>0);signed.abort()},
    posting:{evidenceId,saleRevision:2,reviewRevision:2,paymentRevision:1,
      entries:[{contractId:id(12),confirmationId:id(13),expenseId:3,basis:'additional'}]},
  }
}

// The director receives either an independent exclusion or an issued
// referral posting, never both, for this one repeat and sales edition.
async function reviewReturn(f,salesReader,service,target,instant,partner){
  const ref=f.second,{clientId,dealId,agreementId,seq}=ref
  const {agreement,purchase}=f.next
  const {snapshot}=agreement,[line]=snapshot.lines
  const selectedSale=(await salesReader.history(sales,target)).cases.find(c=>c.target.dealId===ref.dealId)
  assert.deepEqual(selectedSale.outcome.ref,ref)
  assert.deepEqual(selectedSale.edition,{invoiceRevision:snapshot.revision,saleRevision:2})
  const {wonOn}=selectedSale.outcome
  const period={from:wonOn,through:wonOn},directorId=director.actorId,ownerId=sales.actorId
  const invoiceRevision=snapshot.revision,statementRevision=2,saleRevision=2,operationRevision=2
  const scope={ref,companyId:id(711),invoiceRevision,statementRevision,period}
  const campaign={campaignId:id(712),revision:1,requestId:id(713),draftRevision:target.lead.version,adoptedVersion:4,
    adoptedSeal:'a'.repeat(64),evidenceId:id(714),costRevision:1,executedAt:instant-1,observedAt:instant+1}
  const conversion={directorId,ownerId,ref,target,media:campaign}
  const expenses=[{id:1,basis:'additional',jpy:100},{id:2,basis:'additional',jpy:20}]
  if(partner)expenses.push({id:3,basis:'additional',jpy:56})
  const charge={ownerId,requestId:campaign.requestId,confirmed:true,amountJpy:20,evidenceId:id(715),revision:1}
  const creative={media:[{expenseId:1,basis:'additional'}],drafts:[{expenseId:2,basis:'additional',
    requestId:campaign.requestId,evidenceId:charge.evidenceId,revision:charge.revision}]}
  const costIssue={companyId:scope.companyId,evidenceId:id(716),revision:1,saleRevision,
    mediaEvidenceId:campaign.evidenceId,costRevision:1,wonOn,expenses:structuredClone(expenses)}
  const review=partner?null:{kind:'none',evidenceId:id(717),lead:target.lead,ref}
  const disposition=partner?{partner:partner.posting}:{exclusion:{kind:'none',evidenceId:review.evidenceId,reviewRevision:1,
    reviewerId:reviewer.actorId,appointmentId:id(718),appointmentRevision:1}}
  const selected={...scope,directorId,ownerId,target,saleRevision,operationRevision,
    costEvidenceId:costIssue.evidenceId,costRevision:costIssue.revision}
  const authorized=new AbortController(),accounting=new AbortController(),accountingGrant=new AbortController()
  const decision=partner?null:{...structuredClone({scope:selected,posting:disposition.exclusion,review}),invalidated:authorized.signal}
  const appointment=partner?null:{...structuredClone({scope:selected,posting:disposition.exclusion}),active:true,invalidated:authorized.signal}
  const signature={...structuredClone({conversion,invoiceRevision,statementRevision,operationRevision,
    creative,costIssue,...disposition}),signature:'verified',invalidated:accounting.signal}
  const statement={directorId,ownerId,ref,invoiceRevision,period,saleRevision,revision:statementRevision,
    operationRevision,creative,costIssue,...disposition,invalidated:accounting.signal,
    lines:[{...line,returnedNetJpy:100,bookedJpy:2433,costJpy:1800}]}
  const costs={kind:'reconcile',complete:'yes',actual:'1730',additional:'90',storage:'15'}
  const work={day:wonOn,firstDay:wonOn,legacy:false,complete:true,readOnly:false,minutes:35,costs,
    revision:operationRevision,history:[{id:id(719),day:wonOn,revision:2,kind:'reconcile',fields:costs},
      {id:id(720),day:wonOn,revision:1,kind:'work',fields:{kind:'work'},minutes:35,prior:null,replaced:null}]}
  const data={profiles:{id:directorId,role:'admin'},
    deals:{id:dealId,client_id:clientId,sales_user_id:ownerId,archived_at:null},
    order_agreements:{id:agreementId,deal_id:dealId,status:'agreed',seq,revision:invoiceRevision,
      issuer:scope.companyId,lines:structuredClone(snapshot.lines),subtotal:2533,tax:254,total:2787}}
  const db={auth:{getUser:async()=>({data:{user:{id:directorId}},error:null})},
    async rpc(name,params){
      assert.equal(name,'phase1_operation_case')
      assert.deepEqual(params,{p_deal:dealId,p_before:null})
      return {data:structuredClone(work),error:null}
    },
    from(name){
      const row=data[name]
      assert.ok(row)
      const read=async()=>({data:structuredClone(row),error:null})
      return {select(){return this},eq(k,v){assert.equal(row[k],v);return this},
        gte(k,v){assert.equal(k,'agreed_at');assert.ok(instant>=Date.parse(v));return this},
        lte(k,v){assert.equal(k,'agreed_at');assert.ok(instant<=Date.parse(v));return this},
        single:read,maybeSingle:read}
    }}
  const issue={...scope,directorId,ownerId,saleRevision,evidenceId:costIssue.evidenceId,
    revision:costIssue.revision,invalidated:accountingGrant.signal,
    lines:[{orderId:purchase.id,quoteId:line.quote_id,priceRevision:line.price_revision,state:'confirmed',costJpy:1800}]}
  let checks=0,appointed=false
  // Freeze an independent synthetic cost publication before opening the
  // manager's view. The sales owner never loads this or adds its fields.
  const facts={...structuredClone(selectedSale.outcome),costJpy:1800,...(review?referralRecord(review):{})}
  const ledger=campaignCosts(facts,{...conditions,agreementId})
  const job={kind:'draft',owner_id:ownerId,source_id:campaign.campaignId,
    request_id:campaign.requestId,revision:campaign.draftRevision}
  const {costRevision,...media}=campaign
  const execution={...media,directorId,ownerId,dealId,medium:'web',mediaRevision:1}
  const measurement={...ledger.read(),job,day:wonOn,
    period:{executedAt:campaign.executedAt,observedAt:campaign.observedAt},expenses:structuredClone(expenses)}
  const retained=new AbortController()
  assert.equal(costRevision,ledger.revision())
  const retainedCosts={execution,ref,invalidated:retained.signal,
    costs:{revision:ledger.revision,read:()=>measurement}}
  const originalRequest=job.request_id
  const measurements={
    async expenses(actor,deal,evidenceId){
      assert.deepEqual([actor,deal,evidenceId],[director,dealId,media.evidenceId])
      return retainedCosts
    },
  }
  const book={
    issuedCosts:publishedExample(db,issue,()=>checks++),
    accounting:{async revision(){return statementRevision},async statement(){return statement}},
    async attribution(){return signature},
    ...(partner?{}:{exclusion:{async review(){return decision},async appointment(){return appointed?appointment:null}}}),
  }
  // Use the normal case reader to resolve the assigned sales publication.
  // The independent book cannot inject a history or choose the CRM login.
  const edition=bindCampaignEdition({scope,posting:book},measurements,service,{ownerId,target})
  assert.ok(edition?.current())
  const records=edition.outcome
  const read=(charges=async()=>[charge])=>readCampaignPosting(connectOutcomeRecords(records),
    async()=>({actor:directorId,db}),conversion,charges)
  await assert.rejects(read)
  assert.equal(checks,0,'no inspection without an independent reviewer')
  if(partner)partner.appoint()
  else appointed=true
  // A different creative job with the same figures is not this cost.
  job.request_id=id(721)
  await assert.rejects(read)
  assert.equal(checks,0)
  job.request_id=originalRequest
  const posting=await read()
  assert.equal(checks,2)
  assert.deepEqual(posting.values,{bookedJpy:2433,returnedNetJpy:100,costJpy:1800,caseMinutes:35,humanSeconds:null})
  const current=await records.history(director,sales,target)
  const unpriced=current.cases.find(c=>c.target.dealId===ref.dealId)
  assert.deepEqual([unpriced.outcome.costJpy,unpriced.outcome.referralReview,unpriced.expenses],[null,undefined,null])
  const projected=projectOutcome(target.lead,facts,posting.match(facts,measurement.expenses))
  assert.deepEqual([projected.bookedJpy,projected.grossProfitJpy],[2433,633])
  assert.equal(posting.usageCosts.media.additional,100)
  assert.equal(posting.usageCosts.model.additional,20)
  if(partner)assert.deepEqual(posting.partner.measured(director,target.lead,{...conditions,agreementId}),
    {grossProfitJpy:633,acquisitionJpy:176,contributionJpy:457})
  posting.confirm()
  // The accounting projection is unchanged. While the manager is reading
  // creative charges, replace or cancel just the sales PO. The current
  // opening and a fresh opening must both hold the result.
  const salesDb=service.db
  let revised=false
  await salesDb.exec('begin')
  try{
    await assert.rejects(()=>read(async()=>{
      await salesDb.exec('reset role')
      const changed=await salesDb.query(partner?
        "update factory_purchase_orders set id=$2 where id=$1 returning status":
        "update factory_purchase_orders set status=$2 where id=$1 returning status",
        [purchase.id,partner?id(787):'cancelled'])
      assert.equal(changed.rows.length,1)
      await salesDb.exec('set role authenticated')
      revised=true
      return [charge]
    }))
    assert.equal(revised,true)
    assert.equal(accountingGrant.signal.aborted,false)
    await assert.rejects(read)
  }finally{await salesDb.exec('rollback')}
  const restored=await read()
  assert.deepEqual(restored.values,posting.values)
  restored.confirm()
  return async function pastEdition(){
    // A new edition with the same amounts may not use the old statement,
    // even if the independent accounting owner has not withdrawn it yet.
    assert.throws(()=>posting.confirm())
    assert.equal(accountingGrant.signal.aborted,false)
    await assert.rejects(read)
    accountingGrant.abort()
    await assert.rejects(read)
  }
}

async function documents(db,example){
  // Extend only the blank surrounding tables from prepareGrowthCrm.
  await db.exec(`reset role;
    alter table price_offers add column id uuid,add column choices jsonb,
      add column snapshot jsonb,add column decided_at timestamptz;
    alter table order_agreements add column snapshot jsonb,add column created_at timestamptz;
    create table factory_purchase_orders(id uuid primary key,deal_id uuid,source_quote_id uuid,
      status text,quantity integer,snapshot jsonb);
    grant select on factory_purchase_orders to authenticated;`)
  // A separate snapshot for the assigned sales connection. The manager
  // cannot select this table, and no accounting amount is stored here.
  for(const {offer,agreement,purchase} of [example.origin,example.next]){
    await db.query(`insert into factory_purchase_orders select *
      from jsonb_populate_record(null::factory_purchase_orders,$1)`,[JSON.stringify(purchase)])
    await db.query(`insert into price_offers(deal_id,id,status,round,choices,snapshot,decided_at)
      values($1,$2,$3,$4,$5,$6,statement_timestamp())`,[offer.deal_id,offer.id,offer.status,
      offer.round,JSON.stringify(offer.choices),JSON.stringify(offer.snapshot)])
    await db.query(`insert into order_agreements(deal_id,id,status,seq,snapshot,created_at,agreed_at)
      values($1,$2,$3,$4,$5,statement_timestamp(),statement_timestamp())`,[agreement.deal_id,
      agreement.id,agreement.status,agreement.seq,JSON.stringify(agreement.snapshot)])
  }
  await db.exec('set role authenticated')
}

// Independent in-memory buyer store. Execute the same three fixed reads
// used by a buyer connection. The copied sales ledger is never used as
// evidence of the buyer identity, self-service choice or consent.
async function buyerReader(db,f){
  const {actorId,clientId}=f.buyer
  await db.exec(`
    create schema auth;
    create table profiles(id uuid,client_id uuid,role text);
    create function auth.uid() returns uuid language sql stable as $$select id from profiles$$;
    create function public.my_client_id() returns uuid language sql stable as $$select client_id from profiles where id=auth.uid()$$;
    create table deals(id uuid,client_id uuid,simple_status text,archived_at timestamptz);
    create table order_agreements(id uuid,deal_id uuid,seq integer,status text,expires_at timestamptz,snapshot jsonb);
    create table price_offers(id uuid,deal_id uuid,status text,round integer,choices jsonb,expires_at timestamptz,snapshot jsonb);
    create table client_document_packets(id uuid,deal_id uuid,client_id uuid,document_type text,status text,snapshot jsonb);
    create table client_document_responses(packet_id uuid,created_by uuid,decision text);
    create table deal_quotes(id uuid,deal_id uuid,status text,variant_id uuid,factory_id uuid,spec_revision uuid,
      price_revision uuid,quantity integer,quantity_unit text,selling_price_jpy numeric,total_billing_jpy integer,
      total_billing_tax_jpy integer,factory_response jsonb);
    create table deal_product_variants(id uuid,product_id uuid,spec_revision uuid,quantity_unit text,specification jsonb);
    create table deal_products(id uuid,deal_id uuid);
    create table factory_purchase_orders(id uuid,deal_id uuid,status text,factory_id uuid,quantity integer,
      source_quote_id uuid,snapshot jsonb);
    create function public.phase1_proofs(uuid,uuid) returns jsonb language sql as $$select null::jsonb$$;
  `)
  await db.query('insert into profiles values($1,$2,$3)',[actorId,clientId,'client'])
  for(const [index,record] of [f.origin,f.next].entries()){
    const {deal,agreement,variant}=record
    const packet=id(751+index)
    for(const [table,row] of [['deals',deal],['order_agreements',agreement],['price_offers',record.offer],
      ['deal_products',{id:variant.product_id,deal_id:deal.id}],['deal_product_variants',variant],
      ['deal_quotes',record.quote],['factory_purchase_orders',record.purchase]]){
      await db.query('insert into '+table+' select * from jsonb_populate_record(null::'+table+',$1::jsonb)',[JSON.stringify(row)])
    }
    await db.query("insert into client_document_packets values($1,$2,$3,'quotation','active',$4)",
      [packet,deal.id,clientId,JSON.stringify({agreement_id:agreement.id,revision:agreement.snapshot.revision})])
    await db.query("insert into client_document_responses values($1,$2,'approved')",[packet,actorId])
  }
  const lifetime=new AbortController(),allowed=new Set([buyerSessionSql,portalBuyerSql,portalOrderSql])
  let orders=0
  const login={auth:{getUser:async()=>({data:{user:{id:actorId}},error:null})}}
  const session=bindBuyerSession(login,{
    invalidated:lifetime.signal,now:Date.now,
    async begin(){await db.exec('begin isolation level read committed')},
    async commit(){await db.exec('commit')},
    async rollback(){await db.exec('rollback')},
    discard(){lifetime.abort()},
    async query(sql,values){
      assert.ok(allowed.has(sql))
      const result=await db.query(sql,values)
      if(sql===portalOrderSql)orders++
      return result
    },
  })
  return {session,orders:()=>orders}
}

async function exercise(withContract){
  const db=new PGlite(),buyerStore=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const referral=await referralCase(crm,'referral')
    const {clientId,contactId}=referral.currentLead()
    const {deal_id:repeat}=await referral.save({action:'project',client_id:clientId,contact_id:contactId,
      deal_name:'合成の紙カップ再購入',channel:'self'})
    const enquiry=await referral.sibling()
    if(withContract){
      await referral.terms('including_repeats')
      await referral.assign('1',repeat)
    }
    const first=referral.dealId
    assert.ok(repeat&&new Set([first,repeat,enquiry]).size===3)
    const f=confirmedReorderExample({first,repeat})
    await documents(db,f)
    const assigned=deal=>assignedCrmTarget(db,sales.actorId,deal)
    let returned=0,amendment=false,correction=0,cancelled=false
    const {won,instant}=await crm.one(`select (agreed_at at time zone 'Asia/Tokyo')::date::text as won,
      floor(extract(epoch from agreed_at)*1000)::bigint::text as instant
      from order_agreements where deal_id=$1 and status='agreed'`,[repeat])
    const period={from:won,through:won}
    const initial={ref:f.first,target:await assigned(first),first:true,ownerId:sales.actorId,period,wonOn:won,
      edition:{invoiceRevision:f.origin.agreement.snapshot.revision,saleRevision:1},state:'recognized',
      bookedJpy:2533,returnedNetJpy:0,freightNetJpy:0,invalidated:new AbortController().signal}
    const followUp={target:await assigned(enquiry),enquiryProduct:{sku:'DEMO-CUP-400',specRevision:id(107)}}
    const profile={from(table){
      assert.equal(table,'profiles')
      return {select(field){
        assert.equal(field,'role')
        return {eq(key,actor){
          assert.equal(key,'id')
          return {async maybeSingle(){
            const data=await crm.one('select role from profiles where id=$1 and id=auth.uid()',[actor])
            return {data,error:null}
          },async single(){return this.maybeSingle()}}
        }}
      }}
    }}
    const login=async()=>({actor:sales.actorId,db:profile})
    // The two assignments are prepared before either desk opens. Neither
    // desk can choose a buyer, supply an order or approve its own access.
    const project=await assigned(repeat)
    const partner=withContract?await referralForRepeat(crm,f,project,won):null
    const audits=[]
    const grants=[sales,director].map(viewer=>({
      subject:structuredClone({viewer,owner:sales,...project}),stop:new AbortController(),
    }))
    // Synthetic sales owner, separate from the buyer and ledger issuers.
    let edition=new AbortController()
    function supersede(){
      edition.abort()
      edition=new AbortController()
    }
    const buyer=await buyerReader(buyerStore,f)
    const consent=new AbortController()
    const confirmedReorder=buyer.session.confirmedReorder(async query=>{
      const grant=grants.find(g=>g.subject.viewer.actorId===query.viewer.actorId)
      if(!grant)return null
      audits.push(query.viewer.role)
      if(amendment){amendment=false;correction++;supersede()}
      const {selfOrder,readIssued,agreedLine}=f.source
      return {subject:grant.subject,invalidated:grant.stop.signal,consent:consent.signal,
        buyer:f.buyer,repeat:f.second,source:{selfOrder,readIssued,agreedLine}}
    })
    let treasury=0
    const absent={review:async()=>null,payments:async()=>{treasury++;return null}}
    const evidence={
      confirmedReorder,...(partner?partner.records:absent),
      async postings(actor,target){
        assert.deepEqual(actor,sales)
        assert.deepEqual(target,project)
        const renewed={ref:f.second,target:project,first:false,ownerId:sales.actorId,period,wonOn:won,
          edition:{invoiceRevision:f.next.agreement.snapshot.revision,saleRevision:(returned?2:1)+correction},
          state:cancelled?'cancelled':'recognized',bookedJpy:cancelled?null:2533-returned,returnedNetJpy:returned,
          freightNetJpy:0,invalidated:edition.signal}
        return {acquisition:f.first,postings:[initial,renewed],enquiries:[followUp],invalidated:edition.signal}
      },
      ...(partner?{referral:async(actor,target)=>returned?partner.referral(actor,target):null}:{}),
    }
    // Follow the case entry, including its separate referral reviewers.
    // The buyer's signature alone cannot authorise referral compensation.
    const service={db,writer:login,partnerEvidence:evidence}
    const bound=bindAssignedPartnerHistory(db,sales.actorId,evidence)
    assert.ok(bound?.current())
    const reader=bound.source
    const desk=createSalesPartnerHistory(reader,login)
    const inbox=createCaseInbox({ownerDb:reader.ownerDb,partnerEvidence:evidence},login)
    const referralCheck=()=>inbox.referralReview(repeat)
    // An approved order alone does not say how this customer ordered.
    f.control.assigned=false
    const pending=await desk(repeat)
    assert.deepEqual([pending.bookedJpy,pending.selfJpy,pending.orders[1].channel],[5066,null,'unknown'])
    f.control.assigned=true
    const before=await desk(repeat)
    assert.ok(audits.length>=2&&audits.every(role=>role==='sales'))
    assert.ok(buyer.orders()>=4,'both signed orders and their rechecks used the buyer connection')
    assert.deepEqual([before.status,before.acquired,before.bookedJpy,before.selfJpy],
      ['observed','referral',5066,2533])
    returned=100
    supersede()
    const after=await desk(repeat)
    assert.deepEqual([after.recognized,after.bookedJpy,after.selfJpy,after.canPay,after.grossProfitJpy],
      [2,4966,2433,false,null])
    assert.deepEqual(after.orders.map(o=>[o.state,o.channel,o.bookedJpy,o.reward]),[
      ['recognized','assisted',2533,'unknown'],['recognized','self',2433,'unknown'],
      ['enquiry','unknown',null,'unknown']])
    assert.equal(after.orders[1].partialReturn,true)
    assert.equal(after.orders[2].product,'different')
    assert.deepEqual(await desk(repeat),after)
    assert.equal((await referralCheck()).status,'hold','the original referral without independent review is provisional')
    const pastEdition=await reviewReturn(f,reader,service,project,Number(instant),partner)
    assert.ok(audits.filter(role=>role==='admin').length>=2,'manager reloads the independent buyer evidence')
    if(partner){
      const review=await referralCheck()
      assert.deepEqual([review.status,review.channel,review.partialReturn,review.canPay,review.shares],
        ['observed','self',true,false,[{service:'referral',stage:'confirmed'}]])
      assert.doesNotMatch(JSON.stringify(review),/partnerId|receiptId|contractId|amountJpy|costJpy|accessUntilMs|displayForMs/)
      const reviewed=await desk(repeat)
      assert.deepEqual([reviewed.canPay,reviewed.bookedJpy,reviewed.selfJpy,reviewed.orders[1].shares],
        [false,4966,2433,[{service:'referral',stage:'confirmed'}]])
      assert.doesNotMatch(JSON.stringify(reviewed),/partnerId|receiptId|contractId|amountJpy|costJpy|accessUntilMs|displayForMs/)
    }
    // An accounting correction can keep the amount and change only its
    // edition. A result spanning that cut must be withheld until reopened.
    amendment=true
    assert.equal((await desk(repeat)).status,'hold')
    assert.equal(correction,1)
    await pastEdition()
    if(partner){
      assert.equal((await desk(repeat)).status,'hold','the previous contract claim cannot authorize a new sales edition')
      assert.equal((await referralCheck()).status,'hold','the sales inbox cannot use the superseded edition')
      partner.withdraw()
      assert.equal((await referralCheck()).status,'hold','withdrawal is not permission to distribute')
      const missing=await desk(repeat)
      assert.deepEqual([missing.bookedJpy,missing.selfJpy,missing.orders[1].reward,missing.canPay],
        [4966,2433,'unknown',false])
    }else assert.deepEqual(await desk(repeat),after,'the same return is deducted exactly once')
    // A cancelled issuance must not rewrite sales. A separate loss of the
    // self-service record or grant also leaves the order channel unverified.
    const cancelledReceipt={...f.issued.rows[0],status:'cancelled'}
    f.issued.rows=[cancelledReceipt]
    f.receipt.abort()
    const noReceipt=await desk(repeat)
    assert.deepEqual([noReceipt.bookedJpy,noReceipt.selfJpy,noReceipt.orders[1].channel],[4966,null,'unknown'])
    f.self.abort()
    const unlinked=await desk(repeat)
    assert.deepEqual([unlinked.bookedJpy,unlinked.selfJpy,unlinked.orders[1].channel],[4966,null,'unknown'])
    f.later.abort()
    const withheld=await desk(repeat)
    assert.deepEqual([withheld.bookedJpy,withheld.selfJpy,withheld.orders[1].channel,withheld.canPay],
      [4966,null,'unknown',false])
    consent.abort()
    const reads=buyer.orders()
    // Only the separate sales correction withdraws the sale. The original
    // agreement and the independent first order are still readable.
    cancelled=true
    correction++
    supersede()
    const reversed=await desk(repeat)
    assert.deepEqual([reversed.recognized,reversed.bookedJpy,reversed.orders[1].state,
      reversed.orders[1].bookedJpy,reversed.canPay],[1,2533,'cancelled',null,false])
    assert.equal(buyer.orders(),reads,'a revoked consent never opens buyer orders again')
    await referral.stop()
    assert.equal((await desk(repeat)).status,'hold')
    assert.equal(treasury,0,'no payment read without the independent referral decision')
  }finally{await Promise.all([db.close(),buyerStore.close()])}
}

test('紹介で初回を支援、本人が再注文、一部返品と別商品の相談。担当の履歴から再集計',()=>exercise(false))
test('再注文を含む紹介契約を本人の成立記録・返品後の審査・管理者原価と照合。支払なし',()=>exercise(true))
