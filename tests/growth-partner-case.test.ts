import assert from 'node:assert/strict'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { createClient } from '@supabase/supabase-js'
import { createCaseInbox } from '../src/lib/growth/case-inbox'
import { createCasePartner, type CasePartnerSource } from '../src/lib/growth/case-partner'
import { createCaseOutcome, readCampaignPosting } from '../src/lib/growth/case-outcome'
import { bindChannelReorder, type ConfirmedReorder } from '../src/lib/growth/channel'
import { readCreativeTask,type CampaignValues } from '../src/lib/growth/marketing'
import { connectOutcomeRecords,type OutcomeRecords } from '../src/lib/growth/outcome-records'
import { createPartnerDesk } from '../src/lib/growth/partner'
import { bindAssignedPartnerHistory, bindSalesPostingHistory, createSalesPartner, createSalesPartnerHistory, type AssignedPartnerEvidence, type IssuedSalesPosting, type IssuedSalesSeries, type SalesPartnerSource } from '../src/lib/growth/partner-orders'
import { bindIssuedSales, connectAssignedSales, type AssignedSales } from '../src/lib/growth/sales-owner'
import { createSalesWorkflow } from '../src/lib/growth/workflow'
import { conditions, director, facts, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { pair } from './fixtures/growth-creative'
import { buyer, lead, paperCup, sales } from './fixtures/standard-cup'

// In-memory owner, CRM, contract and payment sources only. The Supabase
// query builder has a local transport and cannot contact a provider.
function sample(){
  const scope=new AbortController(),approval=new AbortController(),payments=new AbortController()
  const control={owner:sales.actorId as string,role:'sales',permission:'allowed',reviewer:true,
    cancelled:false,missing:false,agency:false,receiptOnly:false,calls:0,orders:0,evidenceVersion:1,afterRead:()=>{}}
  const product={sku:paperCup.sku,specRevision:paperCup.specRevision}
  // The baseline in pair() uses facts.ref. Neither signed sale may reuse it.
  const acquisition={...facts.ref,dealId:id(99),agreementId:id(100)}
  function instance(first:boolean){
    const ref=first?acquisition:{...acquisition,dealId:id(101),agreementId:id(102)}
    const target={lead:{...lead,version:8},dealId:ref.dealId,requestId:id(103),evidenceVersion:1}
    const wonOn=first?'2025-01-05':'2025-02-01'
    const evidenceId=first?id(130):id(131),candidateId=first?id(132):id(133)
    const assignment={ref,active:true,evidenceId,reviewerId:reviewer.actorId}
    const original={...facts.order,...ref,source:'record' as const,offerId:first?id(134):id(135)}
    const split=facts.allocations.map((a,i)=>({
      partnerId:a.partnerId,actorId:a.actorId,contractId:a.contractId,active:true,
      term:{...a.term,starts_on:'2025-01-01',ends_on:'2025-12-31',created_at:'2025-01-01T00:00:00Z',
        coverage:'including_repeats' as const,revision:i+1},termRevision:i+1,
      eligibleJpy:i?1000:first?1500:1400,
      ...(first&&!i?{}:{confirmationId:first?id(136):id(137+i)}),
    }))
    const contracts=split.map((a,i)=>({partnerId:a.partnerId,actorId:a.actorId,contractId:a.contractId,active:true,
      term:structuredClone(a.term),authorId:id(139+i),service:i?'closing' as const:'referral' as const}))
    const outcome={...facts,lead:target.lead,ref,order:structuredClone(original),wonOn,first,
      returnedNetJpy:first?0:100,bookedJpy:first?2533:2433,
      referralAuthority:undefined,referralReview:undefined,link:{...facts.link,lead_version:8,
        deal_id:ref.dealId,agreement_id:ref.agreementId},allocations:split.map((a,i)=>({...a,
        ...(first?{}:i?{scheduleId:id(142)}:{scheduleId:id(141),receiptId:id(143),recordedJpy:56})}))}
    const claim={target,outcome,purchase:{ref,buyer,product,from:first?null:acquisition},recipient:null,contracts,expenses:null}
    const review={ownerId:sales.actorId,revision:1,invalidated:approval.signal,target,ref,acquisition,wonOn,first,
      evidenceId,candidateId,assignment,reviewerId:reviewer.actorId,primaryContractId:id(12),
      returnedNetJpy:first?0:100,freightNetJpy:0,bookedJpy:first?2533:2433,entries:[
        {service:'referral' as const,amountJpy:first?null:56,allocation:structuredClone(split[0])},
        {service:'closing' as const,amountJpy:20,allocation:structuredClone(split[1])},
      ]}
    // Independent read of all recorded schedules and their outcomes, in a
    // different order. Only an explicit settled result can attest a receipt.
    const statement={ownerId:sales.actorId,revision:2,invalidated:payments.signal,ref,evidenceId,complete:true,
      schedules:first?[]:[
        {contractId:id(22),termRevision:2,partnerId:id(20),actorId:id(21),confirmationId:id(138),
          scheduleId:id(142),scheduledJpy:20,result:null},
        {contractId:id(12),termRevision:1,partnerId:id(10),actorId:id(11),confirmationId:id(137),
          scheduleId:id(141),scheduledJpy:56,result:{state:'settled' as const,receiptId:id(143),recordedJpy:56}},
      ]}
    const edition={invoiceRevision:first?id(150):id(151),saleRevision:1}
    const line={quote_id:first?id(152):id(153),price_revision:first?id(154):id(155),
      quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533}
    const document={...structuredClone(ref),offerId:original.offerId,round:1,invoice:structuredClone(original.invoice),
      invoiceRevision:edition.invoiceRevision,offerRevision:edition.invoiceRevision,choices:[line.quote_id],
      lines:[line],selected:[[structuredClone(line)]]}
    // The adopted quote supplies the specification. The signed invoice
    // has the quote and price version, with no product specification field.
    const withdrawn=new AbortController()
    const issued={...structuredClone(claim.purchase),invoiceRevision:edition.invoiceRevision,
      line:{...line,spec_revision:product.specRevision},invalidated:withdrawn.signal}
    return {claim:{...claim,edition},original,issued,withdrawn,review:{...review,edition:{...edition}},
      statement:{...statement,reviewRevision:1},document}
  }
  const initial=instance(true),repeat=instance(false)
  const get=(deal:string|number)=>deal===acquisition.dealId?initial:deal===repeat.original.dealId?repeat:null
  let rosters=0
  const db={async query<T>(sql:string,args:(string|number)[]){
    if(sql.includes('q.case_count::integer')){
      assert.deepEqual(args,[lead.leadId,sales.actorId])
      assert.match(sql,/p.id=auth.uid\(\).*p.role='sales'/)
      if(++rosters%2===0)control.afterRead()
      if(args[1]!==control.owner)return {rows:[]}
      return {rows:[initial,repeat].map(order=>{
        const stopped=order===repeat&&control.cancelled
        return {dealId:order.original.dealId,count:2,version:8,evidence:1,permission:control.permission,
          selected:stopped?null:1,check:stopped?null:'verify',marker:'synthetic'} as T
      })}
    }
    const fields=sql.includes('as "intakeOn"')
    const order=get(args[fields?3:0])
    if(args[fields?0:1]!==control.owner||!order)return {rows:[]}
    const {target,outcome,contracts}=order.claim
    const {wonOn,ref}=outcome
    const permission=control.permission
    if(sql.includes('public.price_offers')){
      control.orders++
      assert.match(sql,/p.id=auth.uid\(\)/)
      assert.match(sql,/a.status='agreed'/)
      assert.match(sql,/f.status='approved'/)
      assert.match(sql,/read committed/)
      assert.doesNotMatch(sql,/token|bank|contact_email|cost_jpy/i)
      const {lead,requestId,evidenceVersion}=target
      if(permission!=='allowed'||args[2]!==lead.leadId||args[3]!==lead.version||
        args[4]!==lead.clientId||args[5]!==lead.contactId||args[6]!==requestId||args[7]!==evidenceVersion)
        return {rows:[]}
      return {rows:[structuredClone(order.document) as T]}
    }
    if(fields)return {rows:[{intakeOn:'2025-01-02',recordedAt:'2025-01-02T00:00:00Z',permission,
      owner:control.owner,intakeOwner:sales.actorId,evidenceVersion:1,agreed:true,
      agreementId:ref.agreementId,seq:ref.seq,wonOn} as T]}
    if(sql.includes('as "requestId"'))return {rows:[target as T]}
    const source=control.agency?'agency':'referral'
    if(sql.includes('select l.source,ld.channel')){
      const route={source,channel:order===initial||control.agency?'assisted':'self'}
      if(!sql.includes('as confirmed'))return {rows:[route as T]}
      assert.match(sql,/a.status='agreed'/)
      assert.match(sql,/jsonb_array_length\(a.snapshot->'lines'\)=1/)
      const {agreementId,seq,invoiceRevision,lines}=order.document
      const confirmed=args[6]===agreementId&&args[7]===seq&&args[8]===invoiceRevision&&
        lines.length===1&&isDeepStrictEqual(JSON.parse(String(args[9])),lines[0])
      return {rows:[{...route,confirmed} as T]}
    }
    assert.ok(sql.includes('sales_referral_terms')&&sql.includes('auth.uid()'))
    const stopped=control.cancelled&&order===repeat
    return {rows:[{marker:'synthetic',permission,source,evidenceVersion:control.evidenceVersion,version:8,
      latest:1,retired:false,agreed:true,missing:false,basis:true,selected:stopped?null:1,
      coverage:stopped?null:'including_repeats',check:stopped?null:'verify',
      lastAction:stopped?'cancel_candidate':'candidate',lastRevision:1,candidateId:order===initial?id(132):id(133),
      termAuthor:id(139),candidateAuthor:sales.actorId,attribution:{...ref,...target.lead,wonOn,
        term:contracts[0].term,latestHash:'synthetic'},
      ...(args.length===3?{reviewerActive:control.reviewer&&args[2]===reviewer.actorId}:{})} as T]}
  }}
  const profile=createClient('http://localhost.invalid','synthetic',{auth:{persistSession:false,autoRefreshToken:false},
    global:{fetch:async input=>{
      const url=new URL(String(input))
      assert.equal(url.pathname,'/rest/v1/profiles')
      assert.equal(url.searchParams.get('id'),'eq.'+sales.actorId)
      return Response.json([{role:control.role}])
    }}})
  const source:CasePartnerSource & SalesPartnerSource={
    ownerDb:async actor=>actor===sales.actorId?db:null,
    agreement:async(actor,ref)=>actor.actorId===sales.actorId?get(ref.dealId)?.original??null:null,
    history:async()=>({acquisition,cases:[initial.claim,repeat.claim],invalidated:scope.signal,
      reorder:control.receiptOnly?null:{initial:initial.issued,repeat:repeat.issued}}),
    review:async(_actor,target)=>get(target.dealId)?.review??null,
    payments:async(_actor,target)=>{
      control.calls++
      if(target.dealId===repeat.original.dealId){
        control.afterRead()
        if(control.missing)return null
      }
      return get(target.dealId)?.statement??null
    },
  }
  const identify=async()=>({actor:sales.actorId,db:profile})
  const read=createCasePartner(source,identify)
  // The sales binding receives no order or price loader from the fixture.
  const {ownerDb,history,review,payments:paid}=source
  const issued:SalesPartnerSource={ownerDb,history,review,payments:paid}
  const assigned=createSalesPartner(issued,identify)
  return {control,initial,repeat,scope,approval,payments,source,issued,identify,run:()=>read(repeat.original.dealId),
    assigned:(dealId=repeat.original.dealId)=>assigned(dealId),
    referrals:()=>createCaseInbox({ownerDb},identify).referralCases(lead.leadId)}
}

test('相談別の紹介候補 | 一件の取消は別案件に移さず、確認中の変更で旧候補も金額も返さない',async()=>{
  const {control,referrals,initial,repeat}=sample()
  control.cancelled=true
  const view=await referrals()
  assert.ok(view.status==='checked'&&!view.canPay)
  assert.deepEqual(view.cases.map(row=>[row.dealId,row.selectedRevision,row.cancelledRevision,row.canPay]),
    [[initial.original.dealId,1,null,false],[repeat.original.dealId,null,1,false]])
  assert.doesNotMatch(JSON.stringify(view),/receiptId|partnerId|amountJpy|evidenceId|shares/)
  for(const change of ['cancel','transfer','stop']){
    const c=sample()
    c.control.afterRead=()=>{
      if(change==='cancel')c.control.cancelled=true
      if(change==='transfer')c.control.owner=id(922)
      if(change==='stop')c.control.permission='stopped'
    }
    assert.deepEqual(await c.referrals(),{status:'hold',reason:change==='stop'?'permission':'mismatch',
      next:null,canContact:false,canOrder:false,canPay:false})
    assert.deepEqual([c.control.orders,c.control.calls],[0,0])
  }
})

test('本人の一件から紹介獲得と再注文を照合。返品を一度だけ反映し、配分ごとに予定・結果を区別',async()=>{
  const d=sample()
  const before=JSON.stringify([d.initial,d.repeat])
  const result=await d.run()
  assert.equal(result.status,'observed')
  assert.deepEqual([result.acquired,result.bookedJpy,result.selfJpy,result.additionalJpy],['referral',4966,2433,null])
  assert.deepEqual(result.orders.map(o=>[o.selected,o.partialReturn,o.reward,o.shares]),[
    [false,false,'observed',[{service:'referral',stage:'candidate'},{service:'closing',stage:'confirmed'}]],
    [true,true,'observed',[{service:'referral',stage:'paid'},{service:'closing',stage:'scheduled'}]],
  ])
  assert.equal(result.grossProfitJpy,null)
  assert.ok(!result.canPay&&!result.canContact&&!result.canOrder)
  assert.doesNotMatch(JSON.stringify(result),/0000-4000|合成契約|amountJpy|recordedJpy|receiptId|partnerId/)
  assert.deepEqual(await d.run(),result)
  assert.equal(JSON.stringify([d.initial,d.repeat]),before)
})

test('契約、再審査、配分、支払証跡の不一致を1社だけで確定しない。会計売上は保持',async()=>{
  const conditions:Record<string,(d:ReturnType<typeof sample>)=>void>={
    cancelled:d=>d.control.cancelled=true,reviewer:d=>d.control.reviewer=false,
    owner:d=>Object.assign(d.repeat.review,{ownerId:id(900)}),
    different:d=>Object.assign(d.repeat.statement,{ref:d.initial.original}),
    version:d=>d.repeat.statement.schedules[1].termRevision++,
    author:d=>d.repeat.claim.contracts[0].authorId=id(987),
    rate:d=>d.repeat.claim.contracts[1].term.rate_bps++,
    stale:d=>d.repeat.review.returnedNetJpy=0,
    withdrawn:d=>d.repeat.review.assignment.active=false,
    missing:d=>d.control.missing=true,incomplete:d=>d.repeat.statement.complete=false,
    duplicate:d=>d.repeat.statement.schedules.push(d.repeat.statement.schedules[1]),
    confirmation:d=>d.repeat.statement.schedules[1].confirmationId=id(901),
    schedule:d=>d.repeat.statement.schedules[0].scheduledJpy++,
    partner:d=>d.repeat.statement.schedules[1].partnerId=id(902),
    receipt:d=>d.repeat.statement.schedules[1].result!.recordedJpy++,
    pending:d=>Object.assign(d.repeat.statement.schedules[1],{result:{state:'pending'}}),
    failed:d=>Object.assign(d.repeat.statement.schedules[1],{result:{state:'failed'}}),
    changed:d=>d.control.afterRead=()=>{d.repeat.statement.revision++},
  }
  for(const [name,change] of Object.entries(conditions)){
    const d=sample()
    change(d)
    const result=await d.run()
    assert.equal(result.status,'observed',name)
    assert.deepEqual([result.bookedJpy,result.orders[1].reward,result.orders[1].shares,result.canPay],[4966,'unknown',null,false],name)
  }
})

test('担当外、役割や許諾の停止、他社混入、照合中の撤回は情報を返さない',async()=>{
  for(const flag of ['owner','role','permission','company','revision','payment','order']){
    const d=sample()
    if(flag==='owner')d.control.owner=id(903)
    if(flag==='role')d.control.role='client'
    if(flag==='permission')d.control.permission='stopped'
    if(flag==='company')Object.assign(d.initial.claim.target.lead,{clientId:id(904)})
    if(flag==='order')d.repeat.original.seq++
    if(flag==='revision')d.control.afterRead=()=>d.approval.abort()
    if(flag==='payment')d.control.afterRead=()=>d.payments.abort()
    const result=await d.run()
    assert.equal(result.status,'hold',flag)
    assert.ok(!('orders' in result)&&!('bookedJpy' in result))
    if(['owner','role','company','permission','order'].includes(flag))assert.equal(d.control.calls,0)
  }
})

test('営業の独立した計上版を一件だけ再読。返品・同額訂正・取消と集計期間を区別する',async()=>{
  const d=sample()
  const {target,outcome:{ref,wonOn},edition}=d.initial.claim
  const db=await d.issued.ownerDb(sales.actorId)
  assert.ok(db)
  const period={from:'2025-01-01',through:'2025-01-31'}
  let stop=new AbortController()
  let issue:IssuedSalesPosting & {costJpy:number;directorId:string}={ownerId:sales.actorId,target,ref,wonOn,period,edition:{...edition},first:true,
    state:'recognized',bookedJpy:2533,returnedNetJpy:0,freightNetJpy:0,invalidated:stop.signal,
    costJpy:1800,directorId:director.actorId}
  function revise(fields:Partial<IssuedSalesPosting>){
    stop.abort()
    stop=new AbortController()
    issue={...issue,...fields,edition:{...edition,saleRevision:issue.edition.saleRevision+1},invalidated:stop.signal}
  }
  let reads=0
  const history=bindSalesPostingHistory(db,sales.actorId,async()=>{
    reads++
    return issue
  })
  const desk=createSalesPartnerHistory({...d.issued,history},d.identify)
  const read=()=>desk(target.dealId)
  assert.equal(await history(director,target),null)
  assert.equal(await history({...sales,actorId:id(909)},target),null)
  assert.equal(reads,0)
  const first=await read()
  assert.ok(first.status==='observed'&&first.bookedJpy===2533&&first.grossProfitJpy===null&&first.orders.length===1)
  assert.doesNotMatch(JSON.stringify(first),/1800|directorId|invoiceRevision|agreementId|saleRevision/)
  revise({bookedJpy:2433,returnedNetJpy:100})
  const revised=await read()
  assert.ok(revised.status==='observed'&&revised.bookedJpy===2433&&revised.orders[0].partialReturn)
  const previous=await history(sales,target)
  revise({})
  assert.ok(previous?.invalidated.aborted)
  const latest=await history(sales,target)
  assert.equal(latest?.cases[0].edition?.saleRevision,3)
  assert.equal(latest?.cases[0].outcome?.costJpy,null)
  assert.deepEqual(latest?.period,period)
  assert.doesNotMatch(JSON.stringify(latest),/directorId|1800/)
  revise({state:'cancelled',bookedJpy:null})
  const cancelled=await read()
  assert.ok(cancelled.status==='observed'&&cancelled.bookedJpy===null&&cancelled.orders[0].state==='cancelled')
  revise({ref:{...ref,agreementId:id(911)}})
  assert.equal((await read()).status,'hold')
  revise({ref,period:{...period,from:'2025-01-06'}})
  assert.equal((await read()).status,'hold')
  revise({period})
  stop.abort()
  assert.equal((await read()).status,'hold')
})

test('同じ受付の初回受注と再注文だけを計上し、別商品の未成約・訂正・失効を分ける',async()=>{
  const d=sample(),base=await d.issued.ownerDb(sales.actorId)
  assert.ok(base)
  const {target}=d.repeat.claim
  const enquiry={target:{...target,dealId:id(933)},enquiryProduct:{sku:'DEMO-CUP-400',specRevision:id(934)}}
  let agreed=false
  const db={async query<T>(sql:string,args:(string|number)[]){
    const fields=sql.includes('as "intakeOn"')
    if(args[fields?3:0]!==enquiry.target.dealId)return base.query<T>(sql,args)
    assert.equal(args[fields?0:1],sales.actorId)
    if(fields)return {rows:[{intakeOn:'2025-01-02',recordedAt:'2025-01-02T00:00:00Z',permission:'allowed',
      owner:sales.actorId,intakeOwner:sales.actorId,evidenceVersion:1,agreed,
      agreementId:agreed?id(935):null,seq:agreed?1:null,wonOn:agreed?'2025-02-02':null} as T]}
    assert.ok(sql.includes('select l.source,ld.channel'))
    return {rows:[{source:'referral',channel:'assisted'} as T]}
  }}
  const period={from:'2025-01-01',through:'2025-02-28'}
  const ownerId=sales.actorId
  const initialStop=new AbortController()
  const initial:IssuedSalesPosting={target:d.initial.claim.target,ref:d.initial.claim.outcome.ref,wonOn:'2025-01-05',
    ownerId,first:true,state:'recognized',period,edition:d.initial.claim.edition,
    bookedJpy:2533,returnedNetJpy:0,freightNetJpy:0,invalidated:initialStop.signal}
  const revised=new AbortController()
  const repeat:IssuedSalesPosting={target,ref:d.repeat.claim.outcome.ref,wonOn:'2025-02-01',
    ownerId,first:false,state:'recognized',period,edition:{...d.repeat.claim.edition,saleRevision:2},
    bookedJpy:2433,returnedNetJpy:100,freightNetJpy:0,invalidated:revised.signal}
  const active=new AbortController()
  const original={acquisition:initial.ref,postings:[initial,repeat],enquiries:[enquiry],invalidated:active.signal}
  let row:IssuedSalesSeries=original
  // Use the contract owner's existing split, independently of the sale,
  // buyer, review and payment statement. No contract on the first sale.
  const terms=new AbortController()
  const {contracts,outcome,edition}=d.repeat.claim
  const claim={ownerId,target,ref:outcome.ref,period,edition:{...edition,saleRevision:2},
    first:outcome.first,wonOn:outcome.wonOn,bookedJpy:outcome.bookedJpy,returnedNetJpy:outcome.returnedNetJpy,
    freightNetJpy:outcome.freightNetJpy,contracts,allocations:outcome.allocations,invalidated:terms.signal}
  let buyerReads=0,termReads=0,available=true
  const evidence:AssignedPartnerEvidence={
    review:d.issued.review,payments:d.issued.payments,postings:async()=>row,
    async referral(actor,key){
      assert.deepEqual(actor,sales)
      if(key.dealId===initial.ref.dealId)return null
      assert.deepEqual(key,target)
      termReads++
      return available?claim:null
    },
    async confirmedReorder(){buyerReads++;return {initial:d.initial.issued,repeat:d.repeat.issued}},
  }
  const bound=bindAssignedPartnerHistory(db,ownerId,evidence)
  assert.ok(bound)
  const {history}=bound.source
  const desk=createSalesPartnerHistory(bound.source,d.identify)
  const inbox=createCaseInbox({ownerDb:async id=>id===ownerId?db:null,partnerEvidence:evidence},d.identify)
  const review=()=>inbox.referralReview(target.dealId)
  assert.equal(await bound.source.ownerDb(director.actorId),null)
  assert.equal(await bound.source.payments({...sales,actorId:id(909)},target),null)
  assert.equal(await history(director,target),null)
  assert.equal(termReads,0)
  const stale=await desk(target.dealId)
  assert.ok(stale.status==='observed'&&stale.orders[1].reward==='unknown'&&d.control.calls===0)
  assert.equal((await review()).status,'hold')
  d.repeat.review.edition.saleRevision=2
  const result=await desk(target.dealId)
  assert.ok(result.status==='observed')
  assert.deepEqual([result.bookedJpy,result.selfJpy,result.orders[1].partialReturn],[4966,2433,true])
  assert.deepEqual(result.orders[1].shares,[{service:'referral',stage:'paid'},{service:'closing',stage:'scheduled'}])
  const checked=await review()
  assert.ok(checked.status==='observed'&&checked.partialReturn&&!checked.canPay)
  assert.deepEqual(checked.shares,result.orders[1].shares)
  assert.doesNotMatch(JSON.stringify(checked),/Jpy|receiptId|partnerId|actorId|contractId|orders/)
  d.control.cancelled=true
  assert.equal((await review()).status,'hold')
  d.control.cancelled=false
  assert.doesNotMatch(JSON.stringify(result),/receiptId|partnerId|recordedJpy|actorId|contractId/)
  const replaced={...evidence}
  const before=bindAssignedPartnerHistory(db,ownerId,replaced)
  assert.ok(before)
  let logins=0
  const changing=createSalesPartnerHistory(before.source,async()=>{
    if(++logins===2)replaced.payments=async()=>null
    return d.identify()
  })
  assert.equal((await changing(target.dealId)).status,'hold')
  assert.equal(before.current(),false)
  const tail=result.orders[2]
  assert.ok(tail.state==='enquiry'&&tail.product==='different'&&tail.bookedJpy===null)
  const linked=await history(sales,target)
  assert.ok(linked)
  assert.throws(()=>bindChannelReorder(linked,{initial:d.initial.issued,
    repeat:{...d.repeat.issued,invoiceRevision:id(969)}}))
  row={...original,postings:[initial,{...repeat,edition:{...repeat.edition,saleRevision:3}}]}
  assert.equal(await history(sales,target),null)
  row=original
  terms.abort()
  assert.ok(linked.invalidated.aborted)
  assert.equal((await review()).status,'hold')
  assert.equal((await desk(target.dealId)).status,'hold')
  available=false
  const missing=await desk(target.dealId)
  assert.ok(missing.status==='observed'&&missing.bookedJpy===4966&&missing.orders[1].reward==='unknown')
  for(const change of [
    {acquisition:repeat.ref},{postings:[initial,repeat,repeat]},
    {postings:[initial,{...repeat,period:{...period,through:'2025-02-27'}}]},
    {postings:[initial,{...repeat,ref:{...repeat.ref,agreementId:initial.ref.agreementId}}]},
    {enquiries:[{...enquiry,target:{...enquiry.target,lead:{...target.lead,clientId:id(937)}}}]},
  ]){
    row={...original,...change}
    assert.equal(await history(sales,target),null)
  }
  row=original
  agreed=true
  assert.equal(await history(sales,target),null)
  agreed=false
  const prior=await history(sales,target)
  revised.abort()
  assert.ok(prior?.invalidated.aborted)
  assert.equal(await history(sales,target),null)
  const withdrawn=new AbortController()
  row={...original,postings:[initial,{...repeat,edition:{...repeat.edition,saleRevision:3},
    state:'cancelled',bookedJpy:null,invalidated:withdrawn.signal}]}
  const reads=[buyerReads,termReads]
  const reversal=await desk(target.dealId)
  assert.ok(reversal.status==='observed'&&reversal.bookedJpy===2533&&reversal.orders[1].state==='cancelled')
  const cancelled=await review()
  assert.ok(cancelled.status==='cancelled'&&!('shares' in cancelled)&&!cancelled.canPay)
  assert.deepEqual([buyerReads,termReads],reads)
  const last=await history(sales,target)
  active.abort()
  assert.ok(last?.invalidated.aborted&&!withdrawn.signal.aborted)
  assert.equal((await review()).status,'hold')
  assert.equal((await desk(target.dealId)).status,'hold')
})

test('担当営業本人の案件から採用明細・複数の支援を照合。訂正、再審査、取消を同じ読取で追う',async()=>{
  const d=sample()
  const {claim,review,statement,document}=d.repeat
  const inbox=createCaseInbox({ownerDb:d.source.ownerDb,partnerEvidence:d.issued},d.identify)
  const read=()=>inbox.referralReview(claim.target.dealId)
  const history=createSalesPartnerHistory(d.issued,d.identify)
  const fixed=JSON.stringify([document,statement.schedules])
  const result=await read()
  assert.equal(result.status,'observed')
  assert.equal(d.control.orders,4)
  assert.deepEqual([result.channel,result.partialReturn,result.shares],['self',true,[
    {service:'referral',stage:'paid'},{service:'closing',stage:'scheduled'}]])
  assert.ok(!result.canPay&&!result.canContact&&!result.canOrder)
  assert.doesNotMatch(JSON.stringify(result),/0000-4000|合成契約|Jpy|invoice|partnerId|actorId|contractId|receiptId|orders/)
  // Same fee after a return. Both the prior review and the old statement
  // must cease to attest the corrected sale even if all amounts return.
  claim.edition.saleRevision++
  Object.assign(claim.outcome,{returnedNetJpy:110,bookedJpy:2423})
  assert.equal((await read()).status,'hold')
  Object.assign(claim.outcome,{returnedNetJpy:100,bookedJpy:2433})
  claim.edition.saleRevision++
  assert.equal((await read()).status,'hold')
  const corrected=await history(claim.target.dealId)
  assert.ok(corrected.status==='observed'&&corrected.bookedJpy===4966&&corrected.selfJpy===2433&&
    corrected.orders[1].reward==='unknown'&&corrected.orders[1].shares===null)
  review.edition.saleRevision=claim.edition.saleRevision
  review.revision++
  assert.equal((await read()).status,'hold')
  statement.revision++
  statement.reviewRevision=review.revision
  assert.deepEqual(await read(),result)
  claim.edition.saleRevision++
  Object.assign(claim.outcome,{state:'cancelled',bookedJpy:null})
  const cancelled=await read()
  assert.equal(cancelled.status,'cancelled')
  assert.match(cancelled.next,/支払記録と調整/)
  assert.ok(!('shares' in cancelled)&&!cancelled.canPay)
  const retained=await history(claim.target.dealId)
  assert.ok(retained.status==='observed'&&retained.bookedJpy===2533&&retained.orders[1].state==='cancelled')
  assert.equal(JSON.stringify([document,statement.schedules]),fixed)
})

test('案件受付の紹介審査は本人の接続だけを使い、登録と任命が一致しない時は明細を返さない',async()=>{
  const d=sample(),{target}=d.repeat.claim
  const {dealId}=target,ownerId=sales.actorId
  const db=await d.issued.ownerDb(ownerId)
  assert.ok(db)
  const assignment={ownerId,requestId:id(997),reviewerId:reviewer.actorId,target}
  const live=new AbortController()
  let registered=true
  const forbidden=async():Promise<never>=>assert.fail('照会以外の操作')
  const source:AssignedSales={
    ownerId,dealId,db:{...db,transaction:run=>run({async query<T>(sql:string,params?:unknown[]){
      assert.match(sql,/k.payload as assignment/)
      assert.deepEqual(params,[ownerId,dealId])
      return {rows:[{assignment,registered} as T]}
    }})},current:()=>live.signal,policy:pilot,planner:mockPlanner,
    evidence:forbidden,budget:forbidden,expense:forbidden,delivery:null,partnerEvidence:d.issued,
  }
  d.issued.ownerDb=forbidden
  const {runtime}=connectAssignedSales(bindIssuedSales(assignment,()=>source))
  const inbox=createSalesWorkflow(runtime,d.identify).inbox
  const read=()=>inbox.referralReview(dealId)
  const held=async(view:ReturnType<typeof read>)=>{
    const result=await view
    assert.ok(result.status==='hold'&&!result.canPay&&!('shares' in result))
  }
  await held(createCaseInbox({ownerDb:d.source.ownerDb},d.identify).referralReview(dealId))
  await held(inbox.referralReview(d.initial.original.dealId))
  registered=false
  await held(read())
  registered=true
  d.control.cancelled=true
  await held(read())
  assert.equal(d.control.calls,0)
  d.control.cancelled=false
  const result=await read()
  assert.ok(result.status==='observed'&&result.shares?.[0].stage==='paid')
  assert.doesNotMatch(JSON.stringify(result),/Jpy|orders|contractId|partnerId|receiptId|0000-4000/)
  d.control.afterRead=()=>live.abort()
  await held(read())
})

test('担当・法人・合意・採用行の相違、契約欠測、紹介取消と読取中の訂正を保留。営業に金額を返さない',async()=>{
  const faults:Record<string,(d:ReturnType<typeof sample>)=>void>={
    owner:d=>d.control.owner=id(916),role:d=>d.control.role='admin',
    stopped:d=>d.control.permission='stopped',company:d=>d.repeat.document.clientId=id(917),
    old:d=>d.repeat.document.seq++,amount:d=>d.repeat.document.lines[0].net_jpy++,
    sameAmount:d=>d.repeat.document.selected[0][0].price_revision=id(919),
    unit:d=>d.repeat.document.selected[0][0].quantity_unit='箱',
    absent:d=>Object.assign(d.repeat.document.lines[0],{price_revision:null}),
    edition:d=>d.repeat.document.offerRevision=id(920),contract:d=>Object.assign(d.repeat.claim,{contracts:null}),
    term:d=>d.control.cancelled=true,assignment:d=>d.repeat.review.assignment.active=false,
    issuer:d=>d.control.afterRead=()=>{d.issued.payments=async()=>null},
    correction:d=>d.control.afterRead=()=>{d.initial.document.lines[0].unit_jpy=25.34
      d.initial.document.selected[0][0].unit_jpy=25.34},
    withdrawn:d=>d.control.afterRead=()=>d.scope.abort(),
    transfer:d=>d.control.afterRead=()=>{d.control.owner=id(922)},
    accounting:d=>d.control.afterRead=()=>{d.initial.claim.edition.saleRevision++},
  }
  for(const [name,change] of Object.entries(faults)){
    const d=sample()
    change(d)
    const result=await createCaseInbox({ownerDb:d.source.ownerDb,partnerEvidence:d.issued},d.identify)
      .referralReview(d.repeat.original.dealId)
    assert.equal(result.status,'hold',name)
    assert.ok(!('shares' in result)&&!('orders' in result)&&!result.canPay,name)
    if(['owner','role','stopped'].includes(name))assert.equal(d.control.orders,0,name)
  }
})

test('営業代行は面談と成約支援の記録を分け、同じ条件の再登録だけで旧審査を使わない',async()=>{
  const d=sample()
  d.control.agency=true
  for(const row of [d.initial,d.repeat]){
    Object.assign(row.claim.contracts[0],{service:'appointment'})
    Object.assign(row.review.entries[0],{service:'appointment'})
  }
  const result=await d.assigned()
  assert.equal(result.status,'observed')
  assert.equal(result.channel,'assisted')
  assert.deepEqual(result.shares,[{service:'appointment',stage:'paid'},{service:'closing',stage:'scheduled'}])
  d.repeat.review.candidateId=id(941)
  assert.equal((await d.assigned()).status,'hold')
})

// Use the salesperson's order and two independent sources for both sales.
// The director's synthetic expense lines belong to just the selected sale.
function settlement(d=sample(),first=false){
  const {claim,document}=first?d.initial:d.repeat
  const record=(n:number)=>id(first?n+10:n)
  const [referral,closing,ad,draft]=first?[601,602,603,604]:[701,702,703,704]
  const {target,outcome:sale}=claim
  const {ref,wonOn:day}=sale
  const {invoiceRevision}=document
  const directorId=director.actorId,ownerId=sales.actorId
  const media={campaignId:record(160),revision:1,requestId:record(161),draftRevision:8,adoptedVersion:4,
    adoptedSeal:(first?'a':'b').repeat(64),evidenceId:record(162),costRevision:1,
    executedAt:Date.parse(day+'T00:00:00Z'),observedAt:Date.parse(day+'T04:00:00Z')}
  const conversion={directorId,ownerId,target,ref,media}
  const expenses=[
    {id:referral,basis:'inGross' as const,jpy:first?60:56},{id:closing,basis:'additional' as const,jpy:20},
    {id:ad,basis:'additional' as const,jpy:100},{id:draft,basis:'additional' as const,jpy:20},
  ]
  const partner={evidenceId:first?id(130):id(131),saleRevision:1,reviewRevision:1,paymentRevision:2,entries:[
    {contractId:id(12),confirmationId:first?id(169):id(137),expenseId:referral,basis:'inGross' as const,
      ...(first?{}:{scheduleId:id(141),receiptId:id(143)})},
    {contractId:id(22),confirmationId:first?id(136):id(138),expenseId:closing,basis:'additional' as const,
      ...(first?{}:{scheduleId:id(142)})},
  ]}
  const charge={ownerId,jobId:first?'47':'48',requestId:media.requestId,attempt:1,units:2,model:'synthetic',
    confirmed:true,evidenceId:record(168),revision:1,amountJpy:20}
  const creative={media:[{expenseId:ad,basis:'additional' as const}],drafts:[{
    requestId:media.requestId,evidenceId:charge.evidenceId,revision:1,expenseId:draft,basis:'additional' as const}]}
  const stated=new AbortController(),signed=new AbortController()
  const statement={directorId,ownerId,period:{from:day,through:day},ref,invoiceRevision,partner,creative,
    saleRevision:1,revision:3,operationRevision:2,invalidated:stated.signal,
    lines:[{...document.lines[0],bookedJpy:first?2533:2433,costJpy:1800,returnedNetJpy:first?0:100}]}
  const signature={conversion:structuredClone(conversion),invoiceRevision,statementRevision:3,operationRevision:2,
    signature:'verified' as const,invalidated:signed.signal,partner:structuredClone(partner),creative:structuredClone(creative)}
  const bill={id:ref.agreementId,deal_id:ref.dealId,seq:ref.seq,revision:invoiceRevision,
    lines:structuredClone(document.lines),subtotal:2533,tax:254,total:2787}
  const cost={kind:'reconcile',complete:'yes',actual:'1700',additional:'20',storage:'0'}
  const work={day,firstDay:day,legacy:false,readOnly:false,complete:true,costs:cost,minutes:35,revision:2,history:[
    {id:record(164),day,revision:2,kind:'reconcile',fields:cost},
    {id:record(165),day,revision:1,kind:'work',minutes:35,fields:{kind:'work'},prior:null,replaced:null},
  ]}
  function login(manager:boolean):OutcomeRecords['writer']{
    return (async()=>({actor:manager?directorId:d.control.owner,db:{
      from(table:string){
        if(table==='profiles')return {select(){return this},eq(){return this},
          async single(){return {data:{role:manager?'admin':d.control.role},error:null}}}
        assert.ok(manager&&table==='order_agreements')
        return {select(){return this},eq(){return this},gte(){return this},lte(){return this},
          async maybeSingle(){return {data:structuredClone(bill),error:null}}}
      },
      async rpc(name:string){assert.ok(manager&&name==='phase1_operation_case');return {data:work,error:null}},
    }})) as unknown as OutcomeRecords['writer']
  }
  const records:OutcomeRecords={writer:login(false),ownerDb:d.source.ownerDb,
    partner:d.issued,
    async history(manager,owner,key){
      assert.deepEqual([manager,owner,key],[director,sales,target])
      const history=await d.issued.history(owner,key)
      return history&&{...history,cases:history.cases.map(row=>row.target.dealId===ref.dealId?{...row,expenses}:row)}
    },
    accounting:{async revision(){return statement.revision},async statement(){return statement}},
    async attribution(){return signature},
  }
  const read=()=>readCampaignPosting(connectOutcomeRecords(records),login(true),conversion,async()=>[charge])
  async function measure(){
    const posting=await read()
    const {left,right,choice}=await pair(media.observedAt)
    const job={kind:'draft' as const,source_id:media.campaignId,owner_id:ownerId,request_id:media.requestId,revision:8}
    const input={facts:sale,conditions:{...conditions,agreementId:ref.agreementId},revision:1,
      invalidated:stated.signal,job,day,expenses}
    let result:CampaignValues|null=null
    const view=await readCreativeTask(director,left.receipt,right.receipt,choice,left.original,async()=>({
      receipt:{requestId:media.requestId,owner:sales,ref,origin:'adopted',flow:null,costs:{revision:()=>1,read:()=>input}},
      posting,posted:{job,lead:target.lead,day,approval:{async reread(){posting.confirm()},current:posting.confirm}},
      async recheck(row){return ()=>{posting.confirm();result=row?.values??null}},
    }))
    return view.state==='brief'?result:null
  }
  const withoutUsage=()=>readCampaignPosting(connectOutcomeRecords(records),login(true),conversion)
  return {...d,expenses,partner,statement,signature,records,read,measure,media,withoutUsage,manager:login(true)}
}

test('G03→G07 | 営業と管理者が同じ成立原本を再照会し、帰属不明でも返品後の売上は残す',async()=>{
  const d=settlement(),{target}=d.repeat.claim
  const {history}=d.issued
  const queries:Parameters<ConfirmedReorder>[0][]=[]
  let mode:'issued'|'missing'|'double'|'replaced'|'corrected'='issued'
  const second=new AbortController()
  d.issued.history=async(...args)=>{
    const value=await history(...args)
    assert.ok(value)
    return {acquisition:value.acquisition,invalidated:value.invalidated,
      cases:value.cases.map(row=>({...row,purchase:null})),...(mode==='double'?{reorder:null}:{})}
  }
  const confirmed:ConfirmedReorder=async query=>{
    queries.push(query)
    if(mode==='missing')return null
    if(mode==='corrected'&&queries.length%2===0)
      return {initial:d.initial.issued,repeat:{...d.repeat.issued,invoiceRevision:id(966)}}
    if(mode==='replaced'){
      const source=query.viewer.role==='sales'?d.issued:d.records
      source.confirmedReorder=next=>confirmed(next)
    }
    return {initial:d.initial.issued,repeat:mode!=='issued'||queries.length%2?d.repeat.issued:
      {...d.repeat.issued,invalidated:second.signal}}
  }
  d.issued.confirmedReorder=d.records.confirmedReorder=confirmed
  const assigned=createSalesPartner(d.issued,d.identify)
  const orders={ownerDb:d.source.ownerDb,agreement:d.source.agreement,history:d.issued.history,
    get confirmedReorder(){return d.issued.confirmedReorder}}
  const totals=createPartnerDesk(orders,d.identify)
  // The sales desk must resolve both agreements itself, with the actual
  // sales edition, even when the independent buyer assignment disappears.
  const referral=createSalesPartnerHistory(d.issued,d.identify)
  const selected=createCaseOutcome({...d.records.accounting,...orders,
    get confirmedReorder(){return d.records.confirmedReorder}},d.manager)
  const direct=()=>selected(target.dealId,d.statement.period)
  const outcome=createCaseOutcome(connectOutcomeRecords(d.records),d.manager)
  const read=()=>outcome(target.dealId,d.statement.period)
  const salesView=await assigned(target.dealId)
  assert.ok(salesView.status==='observed'&&salesView.channel==='self'&&salesView.partialReturn)
  assert.doesNotMatch(JSON.stringify(salesView),/actorId|invoiceRevision|Jpy|agreementId/)
  assert.deepEqual(await d.measure(),{grossProfitJpy:633,acquisitionJpy:140,contributionJpy:493})
  assert.deepEqual(queries,[sales,sales,director,director].map(viewer=>({viewer,owner:sales,...target})))
  const total=await totals(target.dealId)
  assert.ok(total.status==='observed')
  assert.deepEqual([total.bookedJpy,total.selfJpy,total.additionalJpy],[4966,2433,null])
  assert.deepEqual(queries.slice(4),[sales,sales].map(viewer=>({viewer,owner:sales,...target})))
  const byCase=await referral(target.dealId)
  assert.ok(byCase.status==='observed'&&byCase.selfJpy===2433&&byCase.orders[1].reward==='observed')
  assert.deepEqual([byCase.bookedJpy,byCase.additionalJpy,byCase.grossProfitJpy,byCase.canPay],[4966,null,null,false])
  const amount=await direct()
  assert.ok(amount.status==='read'&&amount.channel==='self'&&amount.bookedJpy===2433)
  assert.deepEqual(queries.slice(6),[sales,sales,director,director].map(viewer=>({viewer,owner:sales,...target})))
  const posting=await d.read()
  second.abort()
  assert.throws(posting.confirm)
  mode='missing'
  const unknown=await totals(target.dealId)
  assert.ok(unknown.status==='observed')
  assert.deepEqual([unknown.bookedJpy,unknown.selfJpy,unknown.orders[1].channel],[4966,null,'unknown'])
  const summary=await read()
  assert.ok(summary.status==='partial')
  assert.deepEqual([summary.acquired,summary.channel,summary.bookedJpy,summary.returnedNetJpy],['referral','unknown',2433,100])
  assert.deepEqual(await direct(),summary)
  const absent=await referral(target.dealId)
  assert.ok(absent.status==='observed'&&absent.bookedJpy===4966&&absent.selfJpy===null&&absent.orders[1].reward==='unknown')
  assert.equal((await assigned(target.dealId)).status,'hold')
  await assert.rejects(d.read)
  queries.length=0
  mode='corrected'
  assert.equal((await referral(target.dealId)).status,'hold')
  assert.equal((await direct()).status,'hold')
  assert.equal(queries.length,4)
  queries.length=0
  d.control.permission='stopped'
  assert.equal((await referral(target.dealId)).status,'hold')
  assert.equal((await direct()).status,'hold')
  d.control.permission='allowed'
  d.control.role='admin'
  assert.equal((await assigned(target.dealId)).status,'hold')
  assert.equal((await read()).status,'hold')
  d.control.role='sales'
  mode='double'
  assert.equal((await referral(target.dealId)).status,'hold')
  assert.equal((await direct()).status,'hold')
  assert.equal((await assigned(target.dealId)).status,'hold')
  assert.equal((await read()).status,'hold')
  assert.equal(queries.length,0)
  mode='replaced'
  assert.equal((await assigned(target.dealId)).status,'hold')
  assert.equal((await read()).status,'hold')
  assert.equal(queries.length,2)
  assert.equal((await referral(target.dealId)).status,'hold')
  assert.equal((await direct()).status,'hold')
  assert.equal(queries.length,2)
})

test('G03→G07 | 同じ営業と管理者が初回の審査確定と一部返品後の再注文を別々に照合',async()=>{
  const d=sample(),first=settlement(d,true),repeat=settlement(d)
  const open=()=>d.assigned(d.initial.original.dealId)
  const candidate=await open()
  assert.ok(candidate.status==='observed'&&candidate.shares?.[0].stage==='candidate')
  await assert.rejects(first.read)
  // Independent synthetic confirmation of the first referral. A correction
  // must reach the payment statement and signed posting before it can count.
  const {claim,review,statement}=d.initial
  claim.outcome.allocations[0].confirmationId=id(169)
  review.entries[0].allocation.confirmationId=id(169)
  review.entries[0].amountJpy=60
  review.revision++
  assert.equal((await open()).status,'hold')
  statement.reviewRevision++
  statement.revision++
  const confirmed=await open()
  assert.ok(confirmed.status==='observed'&&!confirmed.partialReturn&&!confirmed.canPay)
  assert.deepEqual(confirmed.shares,[{service:'referral',stage:'confirmed'},{service:'closing',stage:'confirmed'}])
  assert.doesNotMatch(JSON.stringify(confirmed),/Jpy|expenseId|partnerId|receiptId|contractId/)
  await assert.rejects(first.read)
  first.partner.reviewRevision++
  first.partner.paymentRevision++
  first.statement.revision++
  first.signature.statementRevision++
  first.signature.partner=structuredClone(first.partner)
  assert.deepEqual(await first.measure(),{grossProfitJpy:733,acquisitionJpy:140,contributionJpy:593})
  const returned=await d.assigned()
  assert.ok(returned.status==='observed'&&returned.partialReturn&&!returned.canPay)
  assert.deepEqual(returned.shares,[{service:'referral',stage:'paid'},{service:'closing',stage:'scheduled'}])
  assert.deepEqual(await repeat.measure(),{grossProfitJpy:633,acquisitionJpy:140,contributionJpy:493})
})

test('G03→G07 | 再注文の返品100円、原価内紹介56円、別計上の成約支援20円。単一契約も一度だけ控除',async()=>{
  const d=settlement()
  const before=JSON.stringify([d.initial,d.repeat,d.statement])
  assert.deepEqual(await d.measure(),{grossProfitJpy:633,acquisitionJpy:140,contributionJpy:493})
  assert.equal(JSON.stringify([d.initial,d.repeat,d.statement]),before)
  assert.deepEqual([d.control.calls,d.control.orders],[2,4])
  const {claim,review,statement}=d.repeat
  claim.contracts.pop()
  claim.outcome.allocations.pop()
  review.entries.pop()
  statement.schedules.shift()
  d.expenses.splice(1,1)
  d.partner.entries.pop()
  d.signature.partner=structuredClone(d.partner)
  assert.deepEqual(await d.measure(),{grossProfitJpy:633,acquisitionJpy:120,contributionJpy:513})
  const {history}=d.records
  d.records.history=async(...args)=>{
    const current=await history(...args)
    return current&&{...current,period:{...d.statement.period,through:'2025-02-28'}}
  }
  await assert.rejects(d.read)
})

test('G03→G07 | 購入控えのみ、同額別明細、別の購入者や仕様、照会中の取消ではセルフ再注文にしない',async()=>{
  const receipt=settlement()
  receipt.control.receiptOnly=true
  const view=await receipt.run()
  assert.equal(view.status,'observed')
  assert.deepEqual([view.bookedJpy,view.selfJpy,view.orders[1].channel],[4966,null,'unknown'])
  assert.equal((await receipt.assigned()).status,'hold')
  await assert.rejects(receipt.read)
  const faults:Record<string,(d:ReturnType<typeof settlement>)=>void>={
    quote:d=>d.initial.issued.line.quote_id=id(944),
    price:d=>d.repeat.issued.line.price_revision=id(945),
    edition:d=>d.initial.issued.invoiceRevision=id(946),
    spec:d=>d.repeat.issued.line.spec_revision=id(947),
    buyer:d=>Object.assign(d.repeat.issued.buyer,{actorId:id(948)}),
    missing:d=>d.initial.withdrawn.abort(),
    withdrawal:d=>d.control.afterRead=()=>d.repeat.withdrawn.abort(),
  }
  for(const [name,change] of Object.entries(faults)){
    const sales=settlement(),manager=settlement()
    change(sales)
    change(manager)
    assert.equal((await sales.assigned()).status,'hold',name)
    await assert.rejects(manager.read,name)
  }
  const current=settlement()
  const supplied=await current.issued.history(sales,current.repeat.claim.target)
  assert.ok(supplied?.reorder)
  assert.throws(()=>bindChannelReorder(supplied,null))
  assert.throws(()=>bindChannelReorder({...supplied,reorder:null},supplied.reorder!))
  const posting=await current.read()
  current.initial.withdrawn.abort()
  assert.throws(posting.confirm)
})

test('G03→G07 | 既存の手渡しは維持。二重結合・明示的な欠測・再読した証明の撤回は保留',async()=>{
  for(const mode of ['manual','double','null','omitted','withdrawn','later']){
    const d=settlement(),second=new AbortController()
    const read=d.issued.history
    let reads=0
    d.issued.history=async(...args)=>{
      const source=await read(...args)
      assert.ok(source?.reorder)
      const {reorder,...history}=source
      if(mode==='omitted')return history
      if(mode==='withdrawn'||mode==='later'){
        if(++reads%2)return source
        if(mode==='withdrawn')second.abort()
        return {...history,reorder:{...reorder,repeat:{...reorder.repeat,invalidated:second.signal}}}
      }
      const bound=bindChannelReorder(history,reorder)
      const purchase=bound.cases[1].purchase
      assert.ok(purchase&&Object.isFrozen(purchase)&&Object.values(purchase).every(Object.isFrozen))
      if(mode==='manual')return bound
      return {...bound,reorder:mode==='double'?reorder:null}
    }
    if(mode==='manual'||mode==='later'){
      assert.equal((await d.assigned()).status,'observed',mode)
      const posting=await d.read()
      posting.confirm()
      if(mode==='later'){
        assert.equal(reads,4)
        second.abort()
        assert.throws(posting.confirm)
      }
    }else{
      assert.equal((await d.assigned()).status,'hold',mode)
      await assert.rejects(d.read,mode)
    }
  }
})

test('G03→G07 | 初回審査の失効後も再注文に確認番号を流用できず、許諾の版違いも保留',async()=>{
  const d=settlement()
  d.initial.review.assignment.active=false
  // The contract explicitly covers repeat sales. Both orders include a
  // 20-yen closing fee, each with its own confirmation after returns.
  assert.equal((await d.assigned()).status,'observed')
  assert.deepEqual(await d.measure(),{grossProfitJpy:633,acquisitionJpy:140,contributionJpy:493})
  const previous=d.initial.claim.outcome.allocations[1].confirmationId
  assert.ok(previous)
  d.repeat.claim.outcome.allocations[1].confirmationId=previous
  d.repeat.review.entries[1].allocation.confirmationId=previous
  d.repeat.statement.schedules[0].confirmationId=previous
  d.partner.entries[1].confirmationId=previous
  d.signature.partner=structuredClone(d.partner)
  const changed=settlement()
  changed.control.evidenceVersion++
  for(const entry of [d,changed]){
    const result=await entry.assigned()
    assert.equal(result.status,'hold')
    assert.ok(!('shares' in result)&&!result.canPay)
    await assert.rejects(entry.read)
  }
})

test('G03→G07 | 原価内の紹介・媒体・制作は追加せず、同額でも別原本の支援料だけを控除',async()=>{
  const d=settlement()
  for(const row of [d.expenses[2],d.expenses[3],d.statement.creative.media[0],d.statement.creative.drafts[0]])
    Object.assign(row,{basis:'inGross'})
  d.signature.creative=structuredClone(d.statement.creative)
  assert.deepEqual(await d.measure(),{grossProfitJpy:633,acquisitionJpy:20,contributionJpy:613})
  const posting=await d.read()
  assert.ok(posting.partner)
  assert.throws(()=>posting.partner!.measured(director,d.repeat.claim.target.lead,
    {...conditions,agreementId:d.repeat.original.agreementId}))
  const reused=settlement()
  reused.media.evidenceId=reused.signature.conversion.media.evidenceId=reused.partner.evidenceId
  await assert.rejects(reused.read)
  const unbound=settlement()
  Reflect.deleteProperty(unbound.statement,'creative')
  Reflect.deleteProperty(unbound.signature,'creative')
  await assert.rejects(unbound.withoutUsage)
})

test('G03→G07 | 営業と経営が同じ原本を照会。審査の撤回・欠落と同額の受領元交代を保留',async()=>{
  const d=settlement()
  const salesResult=await d.assigned()
  assert.ok(salesResult.status==='observed'&&salesResult.shares?.[0].stage==='paid')
  const first=await d.read()
  assert.ok(first.partner)
  const {payments}=d.issued
  d.control.afterRead=()=>{d.issued.payments=(actor,key)=>payments(actor,key)}
  assert.equal((await d.assigned()).status,'hold')
  assert.throws(first.confirm)
  await assert.rejects(d.read)

  for(const missing of [true,false]){
    const c=settlement()
    if(missing)c.issued.review=async()=>null
    else c.repeat.review.assignment.active=false
    assert.equal((await c.assigned()).status,'hold')
    const prior=c.control.calls
    await assert.rejects(c.read)
    // A prior order keeps its independent evidence. The cancelled or
    // missing review of the repeat cannot authorize a receipt lookup.
    assert.equal(c.control.calls,missing?0:2)
    assert.equal(c.control.calls,prior)
  }
})

test('G03→G07 | 署名後の同額再計上は再審査・支払照合・再署名まで保留',async()=>{
  const d=settlement()
  const first=await d.read()
  const other={...director,actorId:id(962)}
  assert.ok(first.partner)
  assert.throws(()=>first.partner!.measured(other,d.repeat.claim.target.lead,
    {...conditions,directorId:other.actorId,agreementId:d.repeat.original.agreementId}))
  assert.doesNotMatch(JSON.stringify(first),/evidenceId|reviewerId|contractId|confirmationId|scheduleId|receiptId|supplement|partnerId/)
  d.approval.abort()
  assert.throws(first.confirm)
  assert.throws(first.partner.evidence)
  const changed=settlement()
  const {review,claim,statement}=changed.repeat
  claim.edition.saleRevision++
  changed.statement.saleRevision++
  changed.statement.revision++
  changed.partner.saleRevision++
  await assert.rejects(changed.read)
  changed.signature.statementRevision++
  changed.signature.partner=structuredClone(changed.partner)
  await assert.rejects(changed.read)
  review.edition.saleRevision++
  review.revision++
  changed.partner.reviewRevision++
  changed.signature.partner=structuredClone(changed.partner)
  await assert.rejects(changed.read)
  statement.reviewRevision++
  statement.revision++
  changed.partner.paymentRevision++
  await assert.rejects(changed.read)
  changed.signature.partner=structuredClone(changed.partner)
  assert.deepEqual(await changed.measure(),{grossProfitJpy:633,acquisitionJpy:140,contributionJpy:493})
})

test('G03→G07 | 一部返品後の同額の受領訂正と予定の支払完了は、両方の計上根拠を更新して一度だけ控除',async()=>{
  const d=settlement()
  const expected={grossProfitJpy:633,acquisitionJpy:140,contributionJpy:493}
  assert.deepEqual(await d.measure(),expected)
  const prior=await d.read()
  const {claim,statement}=d.repeat
  // Payment records are independently ordered, with a replacement receipt
  // for the in-gross fee and a first settlement for the additional fee.
  Object.assign(claim.outcome.allocations[0],{receiptId:id(965)})
  statement.schedules[1].result!.receiptId=id(965)
  Object.assign(claim.outcome.allocations[1],{receiptId:id(966),recordedJpy:20})
  statement.schedules[0].result={state:'settled',receiptId:id(966),recordedJpy:20}
  statement.revision++
  d.partner.paymentRevision++
  d.statement.revision++
  d.signature.statementRevision++
  d.signature.partner=structuredClone(d.partner)
  assert.throws(prior.confirm)
  await assert.rejects(d.read)
  Object.assign(d.partner.entries[1],{receiptId:id(966)})
  d.signature.partner=structuredClone(d.partner)
  await assert.rejects(d.read)
  Object.assign(d.partner.entries[0],{receiptId:id(965)})
  await assert.rejects(d.read)
  d.signature.partner=structuredClone(d.partner)
  assert.deepEqual(await d.measure(),expected)
})

test('G03→G07 | 担当・審査・独立資料の欠落、内訳相違と二重割当、支払後訂正の保留',async()=>{
  const faults:Record<string,(d:ReturnType<typeof settlement>)=>void>={
    actor:d=>d.control.owner=id(192),role:d=>d.control.role='admin',transfer:d=>Object.assign(d.repeat.review,{ownerId:id(191)}),
    reviewer:d=>d.control.reviewer=false,removed:d=>d.control.cancelled=true,
    missing:d=>delete d.records.partner,absent:d=>d.expenses.shift(),
    basis:d=>Object.assign(d.expenses[0],{basis:'additional'}),
    unconfirmed:d=>{Reflect.deleteProperty(d.partner.entries[1],'confirmationId');d.signature.partner=structuredClone(d.partner)},
    wrongSchedule:d=>{d.partner.entries[0].scheduleId=id(142);d.signature.partner=structuredClone(d.partner)},
    repeated:d=>{d.partner.entries[1].expenseId=701;d.signature.partner=structuredClone(d.partner)},
    sharedCharge:d=>{d.statement.creative.drafts[0].expenseId=702;d.signature.creative=structuredClone(d.statement.creative)},
    previousOrder:d=>Object.assign(d.initial.claim,{expenses:[structuredClone(d.expenses[1])]}),
    stale:d=>d.repeat.review.returnedNetJpy=0,
    adjust:d=>Object.assign(d.repeat.claim.outcome.allocations[0],{recordedJpy:60}),
    stop:d=>d.control.afterRead=()=>d.payments.abort(),
  }
  for(const [name,change] of Object.entries(faults)){
    const d=settlement()
    change(d)
    await assert.rejects(d.read,name)
  }
})
