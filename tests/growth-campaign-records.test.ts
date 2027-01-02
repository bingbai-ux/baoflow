import assert from 'node:assert/strict'
import test from 'node:test'
import { bindIssuedSalesHistory } from '../src/lib/growth/outcome-records'
import { readCampaignDisplay, readCampaignOutcome, type CampaignOutcomeSource } from '../src/lib/growth/campaign-outcome'
import { director, id, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'
import { scenario, correctExpenses } from './fixtures/growth-campaign-records'

test('G05/G07 採用済の同一案件だけを管理者が照合し、費用の訂正は現行の帰属と会計を待つ',async()=>{
  const s=await scenario()
  for(const user of [sales,reviewer]){
    const view=await s.open(user)
    assert.ok(view.state==='adopted'&&view.observation===null&&!('measurement' in view))
  }
  assert.deepEqual(Object.values(s.reads),[0,0,0,0,0])
  const current=await s.open()
  assert.ok(current.state==='adopted'&&current.measurement==='observed'&&current.observation)
  assert.deepEqual(current.observation.values,{grossProfitJpy:733,acquisitionJpy:120,contributionJpy:613})
  assert.deepEqual([current.observation.visits,current.observation.discussions,current.observation.accounting?.caseMinutes],[2,1,30])
  assert.deepEqual(Object.values(s.reads),[1,1,1,1,1])
  s.price.replace({...s.conditions,paidMediaJpy:150})
  s.additional.jpy=150
  assert.equal((await s.open()).state,'hold')
  s.conversion.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.signed.conversion.media.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.accountingEntry.jpy=150
  const corrected=await s.open()
  assert.ok(corrected.state==='adopted'&&corrected.measurement==='observed')
  assert.deepEqual(corrected.observation?.values,{grossProfitJpy:733,acquisitionJpy:170,contributionJpy:563})
  s.unchanged()
})

test('K01/G07 差戻した初稿は原価内、改稿は追加費。実費不明と確認済みの0円を区別する',async()=>{
  const s=await scenario(true)
  const usage=await s.usage()
  assert.ok(usage.state==='confirmed'&&usage.drafts===2&&usage.amountJpy===20&&!usage.canSpend)
  assert.equal((await s.usage(sales)).state,'hold')
  assert.equal((await s.usage(reviewer)).state,'hold')
  assert.deepEqual(Object.values(s.reads),[0,0,0,0,0])
  const current=await s.open()
  assert.ok(current.state==='adopted'&&current.measurement==='observed')
  assert.deepEqual(current.observation?.values,{grossProfitJpy:733,acquisitionJpy:112,contributionJpy:621})
  const [first,last]=s.entries
  s.entries.pop()
  assert.equal((await s.open()).state,'hold')
  s.entries.push(last)
  last.expense.amountJpy=null
  assert.equal((await s.usage()).state,'hold')
  assert.equal((await s.open()).state,'hold')
  s.lines[1].jpy=last.expense.amountJpy=0
  s.price.replace({...s.conditions,modelJpy:8})
  s.conversion.costRevision=s.signed.conversion.media.costRevision=2
  const free=await s.open()
  assert.ok(free.state==='adopted'&&free.observation?.values?.contributionJpy===633)
  s.creative.drafts[1].evidenceId=s.signed.creative.drafts[1].evidenceId=last.expense.evidenceId=first.expense.evidenceId
  assert.equal((await s.open()).state,'hold')
  s.unchanged()
})

test('G05/G07 未観測は未確認。別媒体・旧版・同期間でない記録・取得中の取消で効果を出さない',async()=>{
  const s=await scenario()
  const {media}=s.records
  s.records.media=async()=>null
  const missing=await s.open()
  assert.ok(missing.state==='adopted'&&missing.measurement==='hold'&&missing.observation===null)
  s.records.media=media
  s.conversion.costRevision=null
  const partial=await s.open()
  assert.ok(partial.state==='adopted'&&partial.measurement==='hold'&&partial.observation?.values===null)
  assert.equal(s.reads.charges,0)
  s.conversion.costRevision=1
  const original=s.channel.execution
  for(const change of [{medium:'other'},{adoptedVersion:3},{directorId:id(950)},{observedAt:original.observedAt+1}]){
    s.channel.execution={...original,...change}
    assert.equal((await s.open()).state,'hold')
  }
  assert.equal(s.reads.charges,0)
  s.channel.execution=original
  const withdrawn=new AbortController()
  s.channel.invalidated=withdrawn.signal
  s.records.accounting.signedConversion=async()=>{withdrawn.abort();return s.signed}
  assert.equal((await s.open()).state,'hold')
  s.channel.invalidated=new AbortController().signal
  const prior=s.reads.media
  s.live.decision='stopped'
  assert.equal((await s.open()).state,'hold')
  assert.equal(s.reads.media,prior)
  s.unchanged()
})

test('G05/G07/K08 掲載時の独立許可から同一媒体版の受注と費用訂正までを案件管理者が再読する',async()=>{
  const s=await scenario(true)
  const {read,count,issue,approval,signedStamp,livePermission}=s.placement()
  const held={state:'hold',canApprove:false,canSpend:false,canOrder:false,canPublish:false,canContact:false,
    observation:null,costs:null}
  for(const user of [sales,reviewer])assert.deepEqual(await read(user),held)
  assert.equal(count(),0)
  // Adoption and current approval cannot supply a missing historic link.
  assert.deepEqual(await read(),held)
  issue()
  approval.approvedAt++
  assert.deepEqual(await read(),held)
  approval.approvedAt--
  approval.revision++
  assert.deepEqual(await read(),held)
  approval.revision--
  assert.equal(s.reads.link,0)
  signedStamp.mediaRevision++
  assert.deepEqual(await read(),held)
  signedStamp.mediaRevision--
  const measured=await read()
  assert.ok(measured.state==='matched'&&!measured.canPublish&&!measured.canApprove&&!measured.canSpend)
  const {visits,discussions,accounting,values}=measured.observation
  assert.deepEqual([visits,discussions,accounting?.bookedJpy,values?.contributionJpy],[2,1,2533,621])
  assert.deepEqual(measured.costs,{productionJpy:20,additionalProductionJpy:12,mediaJpy:100,additionalMediaJpy:100})
  assert.doesNotMatch(JSON.stringify(measured),/approvalId|permissionId|evidenceId|requestId|adoptedSeal|text/)
  const {unavailable,pending,corrected}=await correctExpenses(s,read)
  assert.deepEqual(unavailable,held)
  assert.deepEqual(pending,held)
  assert.ok(corrected.state==='matched'&&corrected.observation.values?.contributionJpy===583)
  assert.deepEqual(corrected.costs,{productionJpy:8,additionalProductionJpy:0,mediaJpy:150,additionalMediaJpy:150})
  s.records.accounting.signedConversion=async()=>{livePermission.abort();return s.signed}
  assert.deepEqual(await read(),held)
  s.unchanged()
})

test('掲載承認の任命停止後は掲載許可の突合を保留し、観測済みの広告費を消さない',async()=>{
  const s=await scenario(true)
  const {read,issue,liveAppointment}=s.placement()
  issue()
  const observed=await s.open()
  assert.ok(observed.state==='adopted'&&observed.observation?.values)
  const report=await read()
  assert.ok(report.state==='matched'&&report.costs.mediaJpy===100)
  liveAppointment.abort()
  const held=await read()
  assert.deepEqual([held.state,held.observation,held.costs,held.canSpend,held.canPublish],['hold',null,null,false,false])
  assert.deepEqual(await s.open(),observed)
  s.unchanged()
})

test('K05 | 当時の任命原本が費用照会中に失効したら掲載照合だけ保留し、当時の観測を維持',async()=>{
  const s=await scenario(true)
  const {read,issue,historical}=s.placement()
  issue()
  const observed=await s.open()
  assert.ok(observed.state==='adopted'&&observed.observation?.values)
  s.records.accounting.signedConversion=async()=>{historical.stop.abort();return s.signed}
  const held=await read()
  assert.ok(historical.stop.signal.aborted)
  assert.deepEqual([held.state,held.observation,held.costs,held.canPublish,held.canSpend],['hold',null,null,false,false])
  assert.deepEqual(await s.open(),observed)
  s.unchanged()
})


async function issuedCampaign(costJpy:number,basis?:'additional'|'inGross'){
  const s=await scenario(true,basis)
  Object.assign(s.price.read().facts,{costJpy})
  const {store,approvalReader,assets,identify,issue}=s.placement()
  issue()
  const {accounting}=s.records
  assert.ok('ownerDb' in accounting)
  const {ref,wonOn}=s.conversion
  const companyId=id(971),invoiceRevision=s.bill.revision
  const period={from:wonOn,through:wonOn},[line]=s.bill.lines
  const original={...ref}
  Object.assign(s.bill,{issuer:companyId})
  const costIssue={companyId,evidenceId:id(974),revision:1,saleRevision:5,
    mediaEvidenceId:s.signed.conversion.media.evidenceId,costRevision:1,wonOn,
    expenses:s.accountingExpenses.map(({id,basis,jpy})=>{
      assert.ok(jpy!==null)
      return {id,basis,jpy}
    })}
  Object.assign(s.signed,{costIssue:structuredClone(costIssue)})
  const scope={companyId,ref:original,period,invoiceRevision,statementRevision:1}
  let costs=0
  const outcome:CampaignOutcomeSource['outcome']={
    writer:identify(sales),ownerDb:accounting.ownerDb,partner:s.referral?.records,
    async history(actor,owner,key){
      assert.deepEqual([actor,owner,key],[director,sales,s.signed.conversion.target])
      const history=await accounting.history(owner,key)
      return history&&{...history,cases:history.cases.map(row=>({...row,edition:{invoiceRevision,saleRevision:5}}))}
    },
    accounting:{revision:accounting.revision,async statement(...args){
      const row=await accounting.statement(...args)
      return row&&{...row,costIssue,saleRevision:5,lines:row.lines.map(line=>({...line,costJpy}))}
    }},
    attribution:accounting.signedConversion,
    async issuedCosts(actor,target){
      assert.deepEqual([actor,target],[director,scope])
      costs++
      return {directorId:director.actorId,ownerId:sales.actorId,companyId,ref:original,period,invoiceRevision,
        statementRevision:1,saleRevision:5,evidenceId:id(974),revision:1,currency:'JPY',tax:'excluded',accessUntilMs:Date.now()+60000,
        invalidated:new AbortController().signal,lines:[{orderId:id(975),quoteId:line.quote_id,
          priceRevision:line.price_revision,costJpy,state:'confirmed'}]}
    },
  }
  const source={store,approval:approvalReader,assets,records:s.records,outcome,scope}
  const read=(actor?:Parameters<typeof identify>[0],selected=scope)=>readCampaignOutcome(ref.dealId,
    {...source,scope:selected},identify(actor))
  const display=(actor?:Parameters<typeof identify>[0])=>readCampaignDisplay(ref.dealId,source,identify(actor))
  const hidden=async(actor?:Parameters<typeof identify>[0])=>{
    const view=await display(actor)
    assert.equal(view.state,'hold')
    assert.doesNotMatch(JSON.stringify(view),/Jpy|companyId|attribution|period|measurement|caseMinutes|impressions|clicks|visits|discussions/)
  }
  return {s,outcome,scope,read,display,hidden,companyId,period,ref,wonOn,costs:()=>costs}
}

test('G03/G07 | 原価発行済みの成約で、当該期間の署名・対象外審査・現任の独立担当が揃う時だけ紹介料なし',async()=>{
  const {s,outcome,scope,display,hidden,ref,wonOn,costs}=await issuedCampaign(1800)
  await hidden() // historical review only
  const {target}=s.signed.conversion
  const review=s.price.read().facts.referralReview
  assert.ok(review?.kind==='none')
  const posting={kind:'none' as const,evidenceId:review.evidenceId,reviewRevision:2,
    reviewerId:id(980),appointmentId:id(981),appointmentRevision:1}
  const issued={...scope,directorId:director.actorId,ownerId:sales.actorId,target,
    operationRevision:2,saleRevision:5,costEvidenceId:id(974),costRevision:1}
  const revoked=new AbortController(),withdrawn=new AbortController()
  const approval={...structuredClone({scope:issued,posting,review}),invalidated:withdrawn.signal}
  const duty={...structuredClone({scope:issued,posting}),active:true,invalidated:revoked.signal}
  const signature=structuredClone(posting)
  const {statement}=outcome.accounting
  outcome.accounting.statement=async(...args)=>{
    const row=await statement(...args)
    return row&&{...row,exclusion:posting}
  }
  await hidden() // not covered by the conversion
  Object.assign(s.signed,{exclusion:signature})
  await hidden() // no independent records
  const {ownerDb}=outcome
  let active=true,cancelled=false,missing=true
  outcome.ownerDb=async owner=>{
    const db=await ownerDb(owner)
    return db&&{async query<T>(sql:string,args:(string|number)[]){
      if(!sql.includes('sales_referral_terms'))return db.query<T>(sql,args)
      assert.deepEqual(args.slice(0,2),[ref.dealId,sales.actorId])
      return {rows:[{marker:'synthetic',permission:'allowed',source:cancelled?'referral':'web',
        version:target.lead.version,evidenceVersion:target.evidenceVersion,latest:cancelled?1:0,
        retired:false,selected:null,check:null,coverage:null,missing:false,agreed:true,
        lastAction:cancelled?'cancel_candidate':null,lastRevision:cancelled?1:null,
        attribution:{...ref,...target.lead,wonOn,term:null,latestHash:null},
        ...(args.length===3?{reviewerActive:active&&args[2]===id(980)}:{})} as T]}
    }}
  }
  outcome.exclusion={
    async review(actor,order){assert.deepEqual([actor,order],[director,ref]);return missing?null:approval},
    async appointment(actor,order){assert.deepEqual([actor,order],[director,ref]);return duty},
  }
  await hidden()
  missing=false
  await hidden(sales)
  await hidden({role:'admin',actorId:id(988)})
  assert.equal(costs(),0)
  const current=await display()
  assert.equal(current.state,'matched')
  assert.deepEqual(current.costs.referral,{additionalJpy:0,inGrossJpy:0})
  assert.deepEqual([current.actual.acquisitionJpy,current.actual.contributionJpy],[112,621])
  assert.doesNotMatch(JSON.stringify(current),/appointmentId|evidenceId|reviewerId|agreementId/)
  cancelled=true
  await hidden()
  cancelled=false
  active=false
  await hidden()
  active=true
  for(const change of [{ownerId:id(989)},{companyId:id(990)},{ref:{...ref,seq:ref.seq+1}},
    {period:{...scope.period,through:'2027-01-06'}},{saleRevision:6},{invoiceRevision:id(991)},
    {statementRevision:2},{costRevision:2}]){
    Object.assign(approval.scope,change)
    await hidden()
    approval.scope=structuredClone(issued)
  }
  signature.reviewRevision++
  await hidden()
  signature.reviewRevision--
  duty.posting.appointmentRevision++
  await hidden()
  duty.posting.appointmentRevision--
  duty.active=false
  await hidden()
  duty.active=true
  assert.equal(costs(),1)
  // An exclusion must never override the signed partition of a fee.
  const allocated=await issuedCampaign(1800,'additional')
  const accounting=allocated.outcome.accounting,prior=accounting.statement
  accounting.statement=async(...args)=>{
    const row=await prior(...args)
    return row&&{...row,exclusion:posting}
  }
  Object.assign(allocated.s.signed,{exclusion:signature})
  allocated.outcome.exclusion=outcome.exclusion
  await allocated.hidden()
  assert.equal(allocated.costs(),0)
  // Use the same unpriced history as the sales desk. Only the independent
  // manager's measurement contains costs and the historical review.
  const rows=await outcome.history(director,sales,target)
  const selected=rows?.cases[0]
  assert.ok(rows&&selected?.outcome&&selected.edition)
  const sale={...selected.outcome,costJpy:null,referralAuthority:undefined,referralReview:undefined}
  const edition={...selected.edition}
  const raw={...rows,cases:[{...selected,edition,expenses:null,outcome:sale}]}
  const crm:Parameters<typeof bindIssuedSalesHistory>[0]={ownerDb:outcome.ownerDb,async history(actor,key){
    assert.deepEqual([actor,key],[sales,target])
    return raw
  }}
  Object.assign(outcome,bindIssuedSalesHistory(crm,s.records))
  await hidden(sales)
  edition.saleRevision++
  await hidden()
  edition.saleRevision--
  sale.returnedNetJpy++
  await hidden()
  sale.returnedNetJpy--
  missing=true
  await hidden()
  missing=false
  assert.deepEqual(await display(),current)
  assert.deepEqual([sale.costJpy,sale.referralReview,sale.referralAuthority,raw.cases[0].expenses],
    [null,undefined,undefined,null])
  assert.equal(costs(),2)
  const read=outcome.issuedCosts!
  outcome.issuedCosts=async(...args)=>{revoked.abort();return read(...args)}
  await hidden()
  assert.equal(costs(),3)
  s.unchanged()
})

test('G03/G05/G07/K05/K08 | 同じ成約の発行原価・初稿と改稿・媒体費・独立確認済の紹介料を一度だけ控除',async()=>{
  // A separate issue for each synthetic case. Keep positive gross below
  // acquisition cost, zero gross and negative gross as signed yen amounts.
  for(const [basis,costJpy,grossProfitJpy,contributionJpy] of [
    ['additional',1800,733,561],['inGross',1800,733,621],
    ['additional',2433,100,-72],['additional',2533,0,-172],['additional',2583,-50,-222],
  ] as const){
    const {s,outcome,scope,read,display,hidden,companyId,period,ref,wonOn,costs}=await issuedCampaign(costJpy,basis)
    assert.ok(s.referral)
    const referral=s.referral
    const shown=async(clicks=2)=>{
      const fee=basis==='additional'?60:0
      assert.deepEqual(await display(),{state:'matched',companyId,period,attribution:{basis:'signed',medium:'web',wonOn},
        measurement:{executedOn:wonOn,observedOn:wonOn,impressions:28,clicks,visits:2,discussions:1},
        actual:{bookedJpy:2533,returnedNetJpy:0,caseMinutes:30,grossProfitJpy,acquisitionJpy:112+fee,contributionJpy},
        estimate:null,costs:{media:{additionalJpy:100,inGrossJpy:0},production:{additionalJpy:12,inGrossJpy:8},
          referral:{additionalJpy:fee,inGrossJpy:60-fee}}})
    }
    if(costJpy!==1800){
      await shown()
      s.unchanged()
      continue
    }
    const denied=async(...args:Parameters<typeof read>)=>{
      const view=await read(...args)
      assert.deepEqual([view.state,view.observation,view.costs],['hold',null,null])
    }
    await denied(sales)
    await denied(reviewer)
    await denied({role:'admin',actorId:id(989)})
    await hidden(sales)
    await hidden(reviewer)
    await hidden({role:'admin',actorId:id(989)})
    assert.equal(s.reads.media,0)
    await denied(director,{...scope,period:{from:'2027-01-01',through:wonOn}})
    await denied(director,{...scope,ref:{...ref,agreementId:id(990)}})
    assert.equal(s.reads.charges,0)
    await denied(director,{...scope,companyId:id(991)})
    await denied(director,{...scope,statementRevision:2})
    const published=outcome.issuedCosts
    outcome.issuedCosts=null
    await denied()
    await hidden()
    outcome.issuedCosts=published
    assert.deepEqual([costs(),referral.reads.review,referral.reads.payment],[0,0,0])
    const projected=async()=>{
      const result=await read()
      assert.equal(result.state,'matched')
      const fee=basis==='additional'?60:0
      assert.deepEqual(result.observation.values,{grossProfitJpy:733,acquisitionJpy:112+fee,contributionJpy:621-fee})
      assert.deepEqual(result.costs,{productionJpy:20,additionalProductionJpy:12,mediaJpy:100,additionalMediaJpy:100})
      assert.ok(!result.canSpend&&!result.canOrder&&!result.canPublish&&!result.canContact)
      assert.doesNotMatch(JSON.stringify(result),/receiptId|contractId|evidenceId|orderId|partnerId|scheduleId/)
    }
    await projected()
    assert.deepEqual([costs(),referral.reads.review,referral.reads.payment],[1,2,2])
    await shown()
    if(basis==='additional'){
      // A recorded zero is independent of observed visits. A missing
      // measurement or missing attribution cannot expose a partial summary.
      const {clicks}=s.channel,{attribution}=s.records
      s.channel.clicks=0
      await shown(0)
      Object.assign(s.channel,{clicks:null})
      await hidden()
      s.channel.clicks=clicks
      s.records.attribution=async()=>null
      await hidden()
      s.records.attribution=attribution
    }
    referral.review.returnedNetJpy=100
    await denied()
    referral.review.returnedNetJpy=0
    const [contract]=referral.contracts
    contract.active=false
    await denied()
    contract.active=true
    // A correction at the same fee still needs a new accounting edition
    // and signed receipt. A ledger with no recorded outcome is insufficient.
    referral.payment.revision++
    await denied()
    await hidden()
    referral.posting.paymentRevision++
    await denied()
    referral.signature.paymentRevision++
    const schedule=referral.payment.schedules[0]
    const settled=schedule.result
    Object.assign(schedule,{result:{state:'unknown'}})
    await denied()
    schedule.result={...settled,receiptId:id(988)}
    await denied()
    referral.allocation.receiptId=referral.posting.entries[0].receiptId=id(988)
    await denied()
    referral.signature.entries[0].receiptId=id(988)
    await projected()
    s.unchanged()
  }
})
