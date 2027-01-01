import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { discover } from '../src/lib/growth/lead'
import { SalesFlow, jobFor, type SalesSource } from '../src/lib/growth/sales'
import { partnerShare, projectOutcome, ReferralAuthority, type Outcome, type ReferralReview } from '../src/lib/growth/outcome'
import { adviseGrowth } from '../src/lib/growth/director'
import type { Term } from '../src/lib/leads/lead'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { sales, lead as sampleLead } from './fixtures/standard-cup'
import { accepted, account, conditions, director, event, example, exercise, facts, id, mockPlanner, referralRecord, reviewer, task } from './fixtures/growth'

const store = {name:'つばめ スタンド',corporationNumber:account.corporationNumber}

test('控えと契約を同時に変えても80円を110円に確定できず、撤回した審査を復活させない',()=>{
  const original=facts.referralReview
  assert.equal(original?.kind,'allocated')
  const [a,b]=facts.allocations
  const changedTerm={...a.term,rate_bps:600}
  const allocations=[{...a,term:changedTerm},b]
  const changed={...original,entries:[{...original.entries[0],term:changedTerm},original.entries[1]]}
  let current:ReferralReview|null=structuredClone(original)
  const authority=new ReferralAuthority(original,()=>current)
  const trusted={...facts,referralAuthority:authority}
  const hold=(input:Outcome)=>{
    assert.equal(projectOutcome(sampleLead,input).referralStatus,'unresolved')
    assert.equal(partnerShare(assigned(a),projectOutcome(sampleLead,input)),null)
    const report=adviseGrowth(director,sampleLead,input,conditions)
    assert.deepEqual([report.referralJpy,report.contributionJpy,report.proposalJpy],[null,null,null])
  }
  assert.equal(adviseGrowth(director,sampleLead,trusted,conditions).referralJpy,80)
  hold({...trusted,allocations,referralReview:changed})
  hold({...trusted,referralAuthority:undefined})
  hold(structuredClone(trusted))
  for(const active of [false,undefined]){
    const inactive={...trusted,allocations:[{...a,active},b]} as Outcome
    assert.equal(adviseGrowth(director,sampleLead,inactive,conditions).referralJpy,null)
    const projection=projectOutcome(sampleLead,inactive)
    assert.equal(projection.shares[0].amount,'要確認')
    assert.equal(partnerShare(assigned(b),projection)?.amount,'20円')
  }
  current=changed
  hold({...trusted,allocations,referralReview:changed})
  current=original
  hold(trusted)
  const approved={...original,evidenceId:id(750)}
  current=approved
  const next={...facts,referralReview:approved,referralAuthority:new ReferralAuthority(approved,()=>current)}
  assert.equal(adviseGrowth(director,sampleLead,next,conditions).referralJpy,80)
  const cached=projectOutcome(sampleLead,next)
  assert.equal(partnerShare(assigned(a),cached)?.amount,'60円')
  assert.equal(partnerShare(assigned(a),structuredClone(cached)),null)
  current=null
  assert.equal(partnerShare(assigned(a),cached),null)
  hold({...next,referralReview:undefined})
  current=approved
  hold(next)
  assert.equal(partnerShare(assigned(a),cached),null)
})
const assigned = (row:Outcome['allocations'][number])=>({
  role:'partner' as const,partnerId:row.partnerId,actorId:row.actorId,contractId:row.contractId,
})

test('同額でも配分確認番号と独立審査を差し替えたら旧結果は再表示できない',()=>{
  const first=facts.referralReview
  assert.ok(first?.kind==='allocated')
  const [a,b]=facts.allocations
  const source={...facts,...referralRecord(first)}
  const original={...source}
  const cached=projectOutcome(sampleLead,source)
  const view=partnerShare(assigned(a),cached)
  assert.equal(view?.state,'confirmed')
  const confirmationId=id(786)
  Object.assign(source,{allocations:[{...a,confirmationId},b],...referralRecord({...first,evidenceId:id(787),
    entries:[{...first.entries[0],confirmationId},first.entries[1]]})})
  assert.deepEqual(partnerShare(assigned(a),projectOutcome(sampleLead,source)),view)
  assert.equal(partnerShare(assigned(a),cached),null)
  Object.assign(source,original)
  assert.equal(partnerShare(assigned(a),cached),null)
})

test('別名だけで統合しない。同名・別名の競合、別法人番号、同じIDの矛盾では候補を選ばない',async()=>{
  const own={...account,aliases:['つばめスタンド','つばめ スタンド']}
  const another={clientId:id(701),name:'別の珈琲店',corporationNumber:'0000000000002'}
  assert.deepEqual(discover(store,[own]),{state:'review',candidates:1,candidateId:account.clientId})
  const letters={...own,clientId:'aaaaaaaa-0000-4000-8000-000000000123'}
  const held=[
    discover({...store,clientId:account.clientId},[own]),
    discover({...store,corporationNumber:null},[own]),
    discover({...store,corporationNumber:another.corporationNumber},[own,another]),
    discover(store,[own,{...another,name:store.name}]),
    discover(account,[own,{...another,aliases:[account.name]}]),
    discover(account,[own,{...another,clientId:account.clientId}]),
    discover(letters,[letters,{...another,clientId:letters.clientId.toUpperCase()}]),
    discover(account,[own,{...another,corporationNumber:account.corporationNumber}]),
  ]
  const {source,engine,flow}=exercise()
  for(const identity of held){
    assert.equal(identity.state,'review')
    assert.equal(identity.candidateId,undefined)
    source.record={...example,identity}
    await assert.rejects(flow.prepare(event,sales),/重複候補/)
  }
  assert.equal(engine.history.length,0)
})

test('法人確認済みの印だけでは営業・集客を開始しない。審査後の正式名・番号の欠落も止める',async()=>{
  const {clientId,name,corporationNumber}=account
  const incomplete=[undefined,{}, {name}, {corporationNumber}, {name:'　 ',corporationNumber},
    {name,corporationNumber:'0000000000000'},{name,corporationNumber:'0000000000001a'}]
  for(const assignment of ['sales','marketing'] as const){
    const {source,engine,flow}=exercise(undefined,undefined,assignment)
    const invalid=incomplete.map(registered=>({...example,
      identity:{state:'matched',clientId,registered}} as typeof example))
    for(const record of invalid){
      source.record=record
      await assert.rejects(flow.prepare(event,sales),/法人/)
    }
    assert.equal(engine.units,0)
    source.record=example
    const draft=await flow.prepare(event,sales)
    source.complete()
    await flow.review(reviewer,draft.requestId,accepted)
    source.record=invalid[0]
    await assert.rejects(flow.handoff(sales,draft.requestId),/法人/)
  }
})

test('審査後に同一IDの名義・法人番号・商品名・カタログを差し替えても旧版を渡さない',async()=>{
  const {source,flow,engine}=exercise()
  const original=source.product
  const draft=await flow.prepare(event,sales)
  source.complete()
  await flow.review(reviewer,draft.requestId,accepted)
  for(const changed of [{...account,name:'別名義'},{...account,corporationNumber:'0000000000002'}]){
    const identity=discover(changed,[changed])
    assert.equal(identity.state,'matched')
    source.record={...example,identity}
    await assert.rejects(flow.handoff(sales,draft.requestId),/内容が変わり/)
    await assert.rejects(flow.prepare(event,sales),/内容が異なり/)
  }
  source.record=example
  for(const changed of [{...original,name:'別商品'},{...original,catalogId:id(705)}]){
    source.product=changed
    await assert.rejects(flow.handoff(sales,draft.requestId),/内容が変わり/)
  }
  assert.equal(engine.units,2)
})

test('審査中に外から保留を書き換えても採用されず、審査者も変わらない',async()=>{
  const {source,flow}=exercise()
  const draft=await flow.prepare(event,sales)
  source.complete()
  const assignedReviewer={...reviewer}
  const review={...accepted,decision:'hold' as typeof accepted.decision}
  const pending=flow.review(assignedReviewer,draft.requestId,review)
  review.decision='recommend'
  assignedReviewer.actorId=sales.actorId
  const saved=await pending
  assert.equal(saved.decision,'hold')
  assert.equal(saved.reviewerId,reviewer.actorId)
  await assert.rejects(flow.handoff(sales,draft.requestId),/独立審査/)
})

async function reviewDiscoveredCompany(db:PGlite,origin:'referral'|'agency'='referral') {
  const {one,directory,save,evidence,record,growth,authorizationStamp}=await prepareGrowthCrm(db)
  const found=discover(store,await directory())
  assert.equal(found.state,'review')
  assert.ok(found.candidateId)
  const confirmed={...store,clientId:found.candidateId,name:account.name}
  const client=await one<{id:string;company_name:string}>('select * from sales_lead_companies_v1($1)',[confirmed.name])
  const match=discover(confirmed,await directory())
  assert.equal(match.state,'matched')
  assert.equal(client.id,match.clientId)
  const [a]=facts.allocations
  const follow={owner_id:sales.actorId,due_on:'2027-01-06',next_action:task.action}
  const open={action:'open',company_name:client.company_name,client_id:client.id,title:'開店用の紙カップ',
    source:origin,partner:a.term.partner,introduced_on:'2020-01-01',...follow}
  const created=await save(open,id(710))
  assert.deepEqual(await save(open,id(710)),created)
  await assert.rejects(save({...open,title:'開店用の 紙カップ'}),/duplicate key|照合/)
  const target=()=>evidence(created.lead_id,client.id)
  const contact=(await target()).contacts[0]
  const lead={clientId:client.id,contactId:contact.id,leadId:created.lead_id,version:created.version}
  const request={...event,lead,sourceId:lead.leadId,revision:lead.version}
  const consent={...example.evidence,acquired_on:'2020-01-01',contact_id:contact.id,contact_tag:contact.tag,
    basis:'つばめスタンドの正式名と番号を本人に確認。出店相談と営業案内への同意（合成）'}
  assert.equal(await growth(sales,lead),'unknown')
  assert.equal(await record(lead,0,consent),1)
  const {source:queue,engine}=exercise()
  queue.lease={...queue.lease!,...jobFor(request,sales)}
  const source:SalesSource={
    now:()=>queue.now(),archive:null,lookup:r=>queue.lookup(r),growth,authorizationStamp,
    async current(){
      const state=await target()
      const crm=await one<{owner_id:string;client_id:string}>('select owner_id,client_id from sales_leads where id=$1',[lead.leadId])
      return {product:queue.product,record:{...example,ownerId:crm.owner_id,identity:discover(confirmed,await directory()),
        ref:{...lead,clientId:crm.client_id,version:state.leadVersion},evidence:state.history[0].data,evidenceVersion:state.revision}}
    },
  }
  const flow=new SalesFlow(engine,source,mockPlanner)
  const draft=await flow.prepare(request,sales)
  assert.doesNotMatch(draft.text,/つばめ|相談フォーム|@/)
  queue.complete()
  await flow.review(reviewer,draft.requestId,accepted)
  return {one,save,record,growth,lead,request,consent,source,engine,flow,draft,follow}
}

test('審査後の停止を営業と集客で共有。本人の再許諾でも古い審査は復活しない',async()=>{
  const db=new PGlite()
  try {
    const {record,growth,lead,request,consent,source,engine,flow,draft}=await reviewDiscoveredCompany(db)
    // The opt-out is recorded by #9. A later release of the stop does not
    // restore the previous approval, even with otherwise identical evidence.
    assert.equal(await record(lead,1,{...consent,stopped:true}),2)
    assert.equal(await growth(sales,lead),'stopped')
    await assert.rejects(flow.handoff(sales,draft.requestId),/保留/)
    await assert.rejects(new SalesFlow(engine,source,mockPlanner,'marketing').prepare(request,sales),/保留/)
    await assert.rejects(record(lead,2,consent),/解除/)
    assert.equal(await record(lead,2,{...consent,resume_reason:'本人が利用を再許諾（合成）'}),3)
    assert.equal(await growth(sales,lead),'allowed')
    await assert.rejects(flow.handoff(sales,draft.requestId),/内容が変わり/)
    assert.equal(engine.units,2)
    assert.equal((await db.query('select * from deals')).rows.length,0)
  } finally { await db.close() }
})

for(const origin of ['referral','agency'] as const)
test(origin+' | 合成1社の発見 → #9の相談と根拠 → 独立審査 → 商談と案件 → 帰属の取消・再登録と再審査',async()=>{
  const db=new PGlite()
  try {
    const {one,save,lead,flow,draft,follow}=await reviewDiscoveredCompany(db,origin)
    const [a,b]=facts.allocations
    const released=await flow.handoff(sales,draft.requestId)
    assert.deepEqual(released,lead)
    const phase=async()=>(await one<{phase:string}>('select phase from sales_lead_queue where id=$1',[released.leadId])).phase
    assert.equal(await phase(),'new')
    const version=(n:number)=>({lead_id:released.leadId,version:String(n)})
    const start={action:'start',...follow,...version(released.version),note:'確認済みの相談を商談に引き継ぐ'}
    const opportunity=await save(start,id(712))
    assert.deepEqual(await save(start,id(712)),opportunity)
    assert.equal(await phase(),'opportunity')
    await assert.rejects(flow.handoff(sales,draft.requestId),/版/)
    const project={action:'project',...version(opportunity.version),client_id:released.clientId,contact_id:released.contactId,
      deal_name:'開店用の紙カップ',channel:example.segment.ordered}
    const deal=await save(project,id(713))
    assert.deepEqual(await save(project,id(713)),deal)
    assert.ok(deal.deal_id)
    assert.equal(await phase(),'deal')
    const {coverage,starts_on,ends_on,tax_basis,freight_basis,exclusions,earned_when,cancelled_when,payment_terms}=a.term
    const terms=await save({action:'terms',...version(deal.version),coverage,starts_on,ends_on,rate:String(a.term.rate_bps/100),
      tax_basis,freight_basis,exclusions,earned_when,cancelled_when,payment_terms,evidence:a.term.evidence})
    const readTerm=async()=>(await one<{entry:Term}>(
      'select to_jsonb(t) as entry from sales_referral_terms t where lead_id=$1',[released.leadId])).entry
    const term=await readTerm()
    const order={...facts.order,dealId:deal.deal_id}
    await db.exec('reset role')
    await db.query('insert into order_agreements values ($1,$2,$3,$4,$5)',
      [order.agreementId,order.dealId,order.status,facts.wonOn+'T00:00:00Z',order.seq])
    await db.exec('set role authenticated')
    const candidate={deal_id:deal.deal_id,revision:String(term.revision),note:'合成の初回受注'}
    const linked=await save({action:'candidate',...candidate,...version(terms.version)})
    const readLink=()=>one<Outcome['link']>(`select c.*,l.version as lead_version,d.client_id,a.id as agreement_id,a.seq
      from sales_lead_cases c join sales_leads l on l.id=c.lead_id
      join deals d on d.id=c.deal_id join order_agreements a on a.deal_id=d.id
      where c.lead_id=$1 and d.contact_id=$2`,[released.leadId,released.contactId])
    const link=await readLink()
    assert.equal(link.referral_check,'verify')
    assert.equal(await phase(),'contract')
    assert.equal(facts.referralReview?.kind,'allocated')
    const ref={...facts.ref,dealId:deal.deal_id}
    const active={...released,version:linked.version}
    const review={...facts.referralReview,lead:active,ref,entries:[{...facts.referralReview.entries[0],term:await readTerm()}]}
    const sale:Outcome={...facts,order,ref,link,lead:active,allocations:[{...a,term}],...referralRecord({...review,evidenceId:id(717)})}
    assert.throws(()=>projectOutcome(released,{...sale,lead:released}),/関連付け/)
    const result=projectOutcome(active,sale)
    assert.equal(result.referralStatus,'allocated')
    assert.deepEqual(partnerShare(assigned(a),result),{revision:1,state:'confirmed',amount:'60円',recordedJpy:undefined})
    assert.equal(partnerShare(assigned(b),result),null)
    const report=adviseGrowth(director,active,sale,conditions)
    assert.deepEqual([report.grossProfitJpy,report.referralJpy,report.contributionJpy],[733,60,553])
    const cancelled=projectOutcome(active,{...sale,state:'cancelled',bookedJpy:null})
    assert.equal(partnerShare(assigned(a),cancelled)?.state,'cancelled')
    const cancel={action:'cancel_candidate',...candidate,...version(linked.version)}
    const removed=await save(cancel,id(714))
    assert.deepEqual(await save(cancel,id(714)),removed)
    const latest=await readLink()
    assert.equal(await phase(),'contract')
    assert.deepEqual([latest.term_revision,latest.referral_check],[null,null])
    const removedLead={...released,version:removed.version}
    assert.throws(()=>projectOutcome(removedLead,{...sale,lead:removedLead,link:latest}),/関連付け/)
    const after={...sale,lead:removedLead,link:latest,allocations:[]}
    assert.equal(partnerShare(assigned(a),projectOutcome(removedLead,after)),null)
    assert.equal(adviseGrowth(director,removedLead,after,conditions).referralJpy,null)
    const again=await save({action:'candidate',...candidate,...version(removed.version)},id(715))
    const renewedLink=await readLink()
    assert.equal(renewedLink.term_revision,link.term_revision)
    assert.equal(renewedLink.referral_check,'verify')
    assert.equal(renewedLink.lead_version,again.version)
    assert.throws(()=>projectOutcome(active,{...sale,link:renewedLink}),/関連付け/)
    const renewed={...released,version:again.version}
    const pending={...sale,link:renewedLink,lead:renewed}
    const held=projectOutcome(renewed,pending)
    assert.equal(held.referralStatus,'unresolved')
    assert.deepEqual(held.shares,[])
    assert.equal(partnerShare(assigned(a),held),null)
    assert.equal(adviseGrowth(director,renewed,pending,conditions).referralJpy,null)
    const reviewed={...pending,...referralRecord({...review,lead:renewed,evidenceId:id(716)})}
    assert.equal(partnerShare(assigned(a),projectOutcome(renewed,reviewed))?.amount,'60円')
    assert.equal(adviseGrowth(director,renewed,reviewed,conditions).contributionJpy,553)
    const history=await db.query<{action:string}>('select action from sales_lead_events where lead_id=$1 order by version',[released.leadId])
    assert.deepEqual(history.rows.map(row=>row.action),['open','start','project','terms','candidate','cancel_candidate','candidate'])
  } finally { await db.close() }
})

test('同版の契約差替え、再受注への流用、審査後の送料や返品の変更で報酬の開示と拡大を保留する',()=>{
  const [a,b]=facts.allocations
  const good={...conditions,comparison:{baselineGrossJpy:100,trialGrossJpy:700,evidence:'合成対照'}}
  const hold=(input:Outcome)=>{
    const result=projectOutcome(sampleLead,input)
    assert.equal(result.referralStatus,'unresolved')
    assert.deepEqual(result.shares,[])
    assert.equal(partnerShare(assigned(input.allocations[0]),result),null)
    const report=adviseGrowth(director,sampleLead,input,good)
    assert.deepEqual([report.grossProfitJpy,report.referralJpy,report.contributionJpy,report.proposalJpy],[733,null,null,null])
  }
  for(const patch of [{partner:b.term.partner},{evidence:b.term.evidence},{earned_when:'申込時'},
      {cancelled_when:'取消不要'},{payment_terms:'翌月'},{starts_on:'2027-01-02'},{ends_on:'2027-01-30'},
      {exclusions:'税のみ'},{created_at:'2027-01-01T01:00:00Z'}])
    hold({...facts,allocations:[{...a,term:{...a.term,...patch}},b]})
  hold({...facts,first:false,allocations:facts.allocations.map(row=>({...row,term:{...row.term,coverage:'including_repeats'}}))})
  hold({...facts,allocations:[{...a,actorId:b.actorId},b]})
  hold({...facts,wonOn:'2027-01-08'})
  hold({...facts,freightNetJpy:10})
  hold({...facts,returnedNetJpy:10,bookedJpy:2523,costJpy:1790})
})

test('紹介審査そのものを契約、確定、予定、支払済みの証拠に流用できない',()=>{
  const [a,b]=facts.allocations
  assert.equal(facts.referralReview?.kind,'allocated')
  const paid={...a,scheduleId:id(790),receiptId:id(791),recordedJpy:60}
  for(const evidenceId of [a.contractId,a.confirmationId!,paid.scheduleId,paid.receiptId]){
    const referralReview={...facts.referralReview,evidenceId}
    assert.throws(()=>projectOutcome(sampleLead,{...facts,referralReview,allocations:[paid,b]}),/重複|二重/)
  }
})

test('異なる紹介元に自社の配分だけを返し、担当者・契約を相互に入れ替えると開示しない',()=>{
  const result=projectOutcome(sampleLead,facts)
  const [a,b]=facts.allocations.map(assigned)
  for(const [scope,other,amount] of [[a,b,'60円'],[b,a,'20円']] as const){
    assert.deepEqual(partnerShare(scope,result),{revision:1,state:'confirmed',amount,recordedJpy:undefined})
    for(const key of ['actorId','contractId','partnerId'] as const)
      assert.equal(partnerShare({...scope,[key]:other[key]},result),null)
  }
  const [first,second]=facts.allocations
  const expired=projectOutcome(sampleLead,{...facts,allocations:[{...first,active:false},second]})
  assert.equal(partnerShare(a,expired),null)
  assert.equal(partnerShare(b,expired)?.amount,'20円')
})

test('配分先の一部が欠落したときは確認済みと扱わず、紹介元への開示前に停止する',()=>{
  for(const i of [0,1]){
    const allocations=facts.allocations.slice()
    delete allocations[i]
    assert.throws(()=>projectOutcome(sampleLead,{...facts,allocations}),/配分と条件に欠落/)
  }
})
