import assert from 'node:assert/strict'
import test from 'node:test'
import { createCaseOutcome, readCampaignPosting } from '../src/lib/growth/case-outcome'
import { projectOutcome } from '../src/lib/growth/outcome'
import { connectOutcomeRecords, type OutcomeRecords } from '../src/lib/growth/outcome-records'
import { confirmIssuedCosts } from '../src/lib/growth/order-cost'
import { director, facts, id, referralRecord } from './fixtures/growth'
import { lead, order100, priceBook, sales } from './fixtures/standard-cup'

// All identities, source rows, signed decisions and ledgers here are synthetic.
// No order loader is supplied to the reader: it uses #9's salesperson query.
function scenario(){
  const {ref,wonOn:day}=facts
  const {dealId,agreementId,seq}=ref
  const directorId=director.actorId,ownerId=sales.actorId
  const period={from:day,through:day}
  const target={dealId,lead,evidenceVersion:1,requestId:id(61)}
  const line={quote_id:priceBook.tiers[0].quoteId,price_revision:priceBook.priceRevision,
    quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533}
  const invoiceRevision=id(62)
  const approved={...ref,offerId:order100.offerId,round:1,invoice:structuredClone(order100.invoice),
    invoiceRevision,offerRevision:invoiceRevision,choices:[line.quote_id],lines:[{...line}],selected:[[{...line}]]}
  const bill={id:agreementId,deal_id:dealId,seq,revision:invoiceRevision,lines:[{...line}],
    subtotal:2533,tax:254,total:2787}
  const cost={kind:'reconcile',complete:'yes',actual:'1730',additional:'90',storage:'15'}
  const work={day,firstDay:day,legacy:false,readOnly:false,complete:true,costs:cost,minutes:35,revision:2,history:[
    {id:id(63),day,revision:2,kind:'reconcile',fields:cost},
    {id:id(64),day,revision:1,kind:'work',minutes:35,fields:{kind:'work'},prior:null,replaced:null},
  ]}
  const active=new AbortController(),posted=new AbortController(),signed=new AbortController()
  const sale={...facts,order:{...order100,source:'record' as const},returnedNetJpy:100,bookedJpy:2433,
    link:{...facts.link,term_revision:null as number|null,referral_check:null as 'verify'|null},
    allocations:[],referralAuthority:undefined,referralReview:undefined}
  const expenses=[{id:8,basis:'additional' as const,jpy:120}]
  const edition={invoiceRevision,saleRevision:7}
  const salesCase={target,outcome:sale,contracts:null,purchase:null,recipient:null,expenses,edition}
  const history={acquisition:ref,cases:[salesCase],invalidated:active.signal}
  const statement={directorId,ownerId,period,ref:{...ref},invoiceRevision,saleRevision:7,revision:3,
    operationRevision:2,invalidated:posted.signal,lines:[{...line,bookedJpy:2433,costJpy:1800,returnedNetJpy:100}]}
  const media={campaignId:id(65),revision:1,requestId:id(66),draftRevision:2,adoptedVersion:4,
    adoptedSeal:'a'.repeat(64),evidenceId:id(67),costRevision:2,
    executedAt:Date.parse(day+'T00:00:00Z'),observedAt:Date.parse(day+'T04:00:00Z')}
  const conversion={directorId,ownerId,ref,target,media}
  const proof={conversion:structuredClone(conversion),statementRevision:3,invoiceRevision,operationRevision:2,
    invalidated:signed.signal,signature:'verified' as const}
  const state={role:'admin',writer:ownerId as string,writerRole:'sales',permission:'allowed',
    reports:0,history:0,orders:0,work:0,writerLogin:0,after:()=>{}}
  const writerDb={async query<T>(sql:string,args:(string|number)[]){
    assert.match(sql,/auth.uid\(\)/)
    if(sql.includes('as "intakeOn"')){
      assert.deepEqual(args.slice(0,4),[ownerId,'sales',target.requestId,dealId])
      return {rows:[{owner:ownerId,intakeOwner:ownerId,intakeOn:day,evidenceVersion:1,permission:state.permission,
        recordedAt:day+'T00:00:00Z',agreed:true,agreementId,seq,wonOn:day} as T]}
    }
    assert.deepEqual(args.slice(0,2),[dealId,ownerId])
    if(sql.includes('public.price_offers')){
      state.orders++
      assert.match(sql,/read committed/)
      assert.doesNotMatch(sql,/token|bank|contact_email|cost_jpy/i)
      assert.deepEqual(args.slice(2),[lead.leadId,lead.version,lead.clientId,lead.contactId,target.requestId,1])
      return {rows:[structuredClone(approved) as T]}
    }
    if(sql.includes('select l.source,ld.channel'))return {rows:[{source:'web',channel:'assisted'} as T]}
    assert.match(sql,/as "requestId"/)
    return {rows:[target as T]}
  }}
  function login(asDirector:boolean):OutcomeRecords['writer']{
    return (async()=>{
      if(!asDirector&&++state.writerLogin===2)state.after()
      const actor=asDirector?directorId:state.writer,role=asDirector?state.role:state.writerRole
      const profile={select(){return this},eq(_:string,key:string){assert.equal(key,actor);return this},
        async single(){return {data:{role},error:null}}}
      const invoice={select(){return this},eq(){return this},gte(_:string,when:string){
        assert.equal(Date.parse(when),media.executedAt);return this
      },lte(_:string,when:string){assert.equal(Date.parse(when),media.observedAt);return this},
      async maybeSingle(){return {data:structuredClone(bill),error:null}}}
      return {actor,db:{
        from(table:string){if(table==='profiles')return profile
          assert.ok(asDirector&&table==='order_agreements');return invoice},
        async rpc(name:string,p:unknown){
          assert.ok(asDirector&&name==='phase1_operation_case')
          assert.deepEqual(p,{p_deal:dealId,p_before:null})
          state.work++
          return {data:structuredClone(work),error:null}
        },
      }}
    }) as unknown as OutcomeRecords['writer']
  }
  const records:OutcomeRecords={
    writer:login(false),async ownerDb(id){return id===ownerId?writerDb:null},
    async history(manager,writer,key){
      state.history++
      assert.deepEqual([manager,writer,key],[director,sales,target])
      return history
    },
    accounting:{
      async revision(){return 3},
      async statement(actor,id,p){
        state.reports++
        assert.deepEqual([actor,id,p],[director,dealId,period])
        return statement
      },
    },
    async attribution(actor,order,evidence){
      assert.deepEqual([actor,order,evidence],[director,ref,media.evidenceId])
      return proof
    },
  }
  const reader=connectOutcomeRecords(records),identify=login(true)
  const read=createCaseOutcome(reader,identify)
  return {read:()=>read(dealId,period),campaign:()=>readCampaignPosting(reader,identify,conversion),
    state,sale,edition,expenses,proof,approved,work,statement,records,signed,active,posted,bill,identify,conversion,reader}
}

test('G07/K08 管理者の案件と営業本人の採用明細、署名済み帰属、実働、会計を同じ期間で照合',async()=>{
  const s=scenario()
  const summary=await s.read()
  assert.ok(summary.status==='read')
  assert.deepEqual([summary.acquired,summary.channel,summary.orderedGrossJpy,summary.returnedNetJpy,summary.bookedJpy,
    summary.grossProfitJpy,summary.minutes,summary.actualJpy],['web','assisted',2787,100,2433,633,35,1730])
  assert.ok(!summary.canPay&&!summary.canContact&&!summary.canOrder)
  assert.doesNotMatch(JSON.stringify(summary),/actorId|evidenceId|agreementId|offerId|clientId/)
  assert.deepEqual([s.state.orders,s.state.history,s.state.writerLogin,s.state.work],[2,2,2,2])
  const linked=await s.campaign()
  assert.deepEqual(linked.values,{bookedJpy:2433,costJpy:1800,returnedNetJpy:100,caseMinutes:35,humanSeconds:null})
  assert.deepEqual(linked.match(s.sale,s.expenses),s.sale.order)
  assert.throws(()=>linked.match(s.sale,[{...s.expenses[0],jpy:121}]))
  s.signed.abort()
  assert.throws(linked.confirm)
})

test('未署名の帰属、売上版の訂正、同額別明細、営業の移管・停止、未計測の実働を区別',async()=>{
  const pending=scenario()
  delete pending.records.attribution
  await assert.rejects(pending.campaign())
  assert.equal((await pending.read()).status,'read')
  const denied=scenario()
  denied.state.role='sales'
  assert.equal((await denied.read()).status,'hold')
  assert.equal(denied.state.reports,0)
  const missing=scenario()
  missing.records.accounting.statement=async()=>null
  assert.equal((await missing.read()).status,'hold')
  assert.equal(missing.state.orders,0)
  const unknown=scenario()
  unknown.work.complete=false
  const incomplete=await unknown.read()
  assert.ok(incomplete.status==='partial'&&incomplete.actualJpy===null)
  await assert.rejects(unknown.campaign())
  const changes:Record<string,(s:ReturnType<typeof scenario>)=>void>={
    old:s=>s.edition.saleRevision++,scope:s=>s.state.writer=id(92),role:s=>s.state.writerRole='admin',
    transfer:s=>s.state.after=()=>{s.state.writer=id(91)},stop:s=>s.state.permission='stopped',
    revised:s=>s.state.after=()=>{s.approved.lines[0].price_revision=s.approved.selected[0][0].price_revision=id(89)},
    changed:s=>s.state.after=()=>{s.approved.round++},
    voided:s=>s.state.after=()=>s.active.abort(),withdrawn:s=>s.state.after=()=>s.posted.abort(),
    signature:s=>s.proof.conversion.media.adoptedVersion--,
    cost:s=>s.proof.conversion.media.costRevision++,operation:s=>s.work.revision++,
  }
  for(const [name,change] of Object.entries(changes)){
    const s=scenario()
    change(s)
    await assert.rejects(s.campaign(),name)
  }
})


// The director never uses the salesperson's credentials for the purchase
// ledger. The issuer provides only the order-cost projection for this case.
function issuedScenario(){
  const s=scenario()
  const {ref,wonOn}=facts
  const companyId=id(105),live=new AbortController()
  Object.assign(s.bill,{issuer:companyId})
  s.expenses.push({id:9,basis:'additional',jpy:20})
  const costIssue={companyId,evidenceId:'issued-case-costs',revision:12,saleRevision:7,
    mediaEvidenceId:id(67),costRevision:2,wonOn,expenses:structuredClone(s.expenses)}
  const creative={media:[{expenseId:8,basis:'additional' as const}],
    drafts:[{expenseId:9,basis:'additional' as const,requestId:id(66),evidenceId:id(106),revision:4}]}
  const signed=structuredClone({creative,costIssue})
  Object.assign(s.proof,signed)
  Object.assign(s.statement,{costIssue,creative})
  const target={ref,period:{from:wonOn,through:wonOn},invoiceRevision:id(62),statementRevision:3,companyId}
  const issued={...structuredClone(target),directorId:director.actorId,ownerId:sales.actorId,saleRevision:7,evidenceId:'issued-case-costs',revision:12,
    accessUntilMs:Date.now()+60000,invalidated:live.signal,currency:'JPY' as const,tax:'excluded' as const,lines:[{
      orderId:id(107),quoteId:priceBook.tiers[0].quoteId,priceRevision:priceBook.priceRevision,
      state:'confirmed' as const,costJpy:1800}]}
  let reads=0
  s.records.issuedCosts=async(actor,selected)=>{
    reads++
    assert.deepEqual(actor,director)
    assert.deepEqual(selected,target)
    return issued
  }
  const read=()=>readCampaignPosting(s.reader,s.identify,s.conversion,async()=>[{
    evidenceId:id(106),requestId:id(66),revision:4,jobId:'14',attempt:1,model:'synthetic',units:1,
    ownerId:sales.actorId,amountJpy:20,confirmed:true}])
  return {...s,read,issued,live,costIssue,signature:signed.costIssue,reads:()=>reads}
}

test('G07/K05 管理者の閲覧期限に達したら、発行元の通知前でも集計済みの採算を渡さない',async t=>{
  const s=issuedScenario()
  const {accessUntilMs}=s.issued
  let now=accessUntilMs-1
  t.mock.method(Date,'now',()=>now)
  const posting=await s.read()
  posting.confirm()
  assert.doesNotMatch(JSON.stringify(posting),/accessUntilMs/)
  now=accessUntilMs
  assert.equal(s.issued.invalidated.aborted,false)
  assert.throws(posting.confirm)
  await assert.rejects(s.read())
})

test('G07 再注文の発注が照合中に差し替わるか取り消されたら、原価発行が有効でも保留',async()=>{
  const {records,issued,statement,reads}=issuedScenario()
  const {ref,period,invoiceRevision,statementRevision}=issued
  const {orderId,quoteId,priceRevision}=issued.lines[0]
  let current:string|null=orderId
  const issue=await confirmIssuedCosts(records.issuedCosts!,director,{ref,period,invoiceRevision,statementRevision},
    issued,statement.lines,async(...args)=>{
      assert.deepEqual(args,[])
      if(!current)throw Error('発注取消')
      return {orderId:current,quoteId,priceRevision}
    })
  assert.ok(issue.recheckRepeat)
  await issue.recheckRepeat()
  current=id(108)
  await assert.rejects(issue.recheckRepeat())
  current=null
  await assert.rejects(issue.recheckRepeat(),/発注取消/)
  assert.equal(issued.invalidated.aborted,false)
  assert.equal(reads(),1)
})

test('G03/G07 発行原価のある成約で候補欄が空でも、過去の対象外記録だけでは紹介料なしにしない',async()=>{
  const s=issuedScenario()
  const posting=await s.read()
  const order=posting.match(s.sale,s.expenses)
  assert.equal(projectOutcome(lead,s.sale,order).referralStatus,'unresolved')
  // No current reviewer appointment accompanies this historical example.
  const historical=referralRecord({kind:'none',evidenceId:id(115),ref:s.sale.ref,lead})
  const reviewed={...s.sale,...historical}
  assert.equal(projectOutcome(lead,reviewed,order).referralStatus,'none')
  assert.throws(()=>posting.match(reviewed,s.expenses))
  Object.assign(s.sale,historical)
  await assert.rejects(s.read())
  assert.equal(s.reads(),1)
  assert.throws(posting.confirm)
})

test('G05/G07/K08 経理の発行原価・受注・営業の成約と集客費を同一会社で照合し、同額訂正も再署名まで保留',async()=>{
  const s=issuedScenario()
  const posting=await s.read()
  assert.deepEqual(posting.values,{bookedJpy:2433,costJpy:1800,returnedNetJpy:100,caseMinutes:35,humanSeconds:null})
  assert.deepEqual([posting.usageCosts?.media.additional,posting.usageCosts?.model.additional],[120,20])
  assert.equal(s.reads(),1)
  assert.doesNotMatch(JSON.stringify(posting),/orderId|companyId|issued-case-costs/)
  s.issued.revision++
  assert.throws(posting.confirm)
  await assert.rejects(s.read())
  s.costIssue.revision++
  await assert.rejects(s.read())
  s.signature.revision++
  const current=await s.read()
  current.confirm()
  s.live.abort()
  assert.throws(current.confirm)
  const changes:Record<string,(row:typeof s)=>void>={
    missing:r=>{r.records.issuedCosts=null},
    noDeadline:r=>{Reflect.deleteProperty(r.issued,'accessUntilMs')},
    unlinkedReferral:r=>{r.sale.link.term_revision=1;r.sale.link.referral_check='verify'},
    unknown:r=>{r.records.issuedCosts=async()=>null},
    unattributed:r=>{delete r.records.attribution},
    otherIssuer:r=>Object.assign(r.bill,{issuer:id(108)}),
    stalePeriod:r=>{r.issued.period.from='2026-12-01'},
    staleStatement:r=>r.issued.statementRevision++,
    staleSale:r=>r.issued.saleRevision++,
    formerOwner:r=>Object.assign(r.issued,{ownerId:id(111)}),
    changedSale:r=>{r.edition.saleRevision++;r.statement.saleRevision++},
    changedMedia:r=>{r.conversion.media.costRevision++;r.proof.conversion.media.costRevision++},
    changedAmount:r=>r.expenses[0].jpy++,
    unconfirmed:r=>Object.assign(r.issued.lines[0],{state:'missing',costJpy:null}),
    differentOffer:r=>{r.issued.lines[0].quoteId=id(109)},
    ownerLost:r=>{r.state.after=()=>{r.state.writer=id(110)}},
    revoked:r=>{r.state.after=()=>r.live.abort()},
  }
  for(const [name,change] of Object.entries(changes)){
    const row=issuedScenario()
    change(row)
    await assert.rejects(row.read(),name)
  }
  for(const role of ['sales','reviewer']){
    const row=issuedScenario()
    row.state.role=role
    await assert.rejects(row.read())
    assert.deepEqual([row.state.reports,row.reads()],[0,0])
  }
})
