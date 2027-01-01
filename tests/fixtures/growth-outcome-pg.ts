// The --creative-revision fixture owns the rollback-only transaction. The
// actual Auth sessions and #9 records are used for both staff identities.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { JobRequest } from '../../src/lib/contracts/work'
import { readCampaignDisplay, readCampaignOutcome, type CampaignOutcomeSource } from '../../src/lib/growth/campaign-outcome'
import type { CampaignCaseDisplay, CampaignPublication, CampaignSales } from '../../src/lib/growth/campaign-case'
import type { CampaignRecords } from '../../src/lib/growth/campaign-records'
import { createCaseOutcome,readCampaignPosting } from '../../src/lib/growth/case-outcome'
import { databaseTime } from '../../src/lib/growth/clock'
import { readCrmFields,type CrmTarget } from '../../src/lib/growth/crm'
import { adviseGrowth } from '../../src/lib/growth/director'
import type { Outcome } from '../../src/lib/growth/outcome'
import { bindIssuedSalesHistory,connectOutcomeRecords,type OutcomeRecords } from '../../src/lib/growth/outcome-records'
import { createSalesPartner,createSalesPartnerHistory,readSalesOrder,type SalesPartnerSource } from '../../src/lib/growth/partner-orders'
import type { SalesQuota } from '../../src/lib/growth/sales-quota'
import { dateInJapan } from '../../src/lib/leads/lead'
import type { Ledger, Reconcile, Work } from '../../src/lib/operations/records'
import { director, referralRecord, reviewer } from './growth'
import type { ExerciseDB } from './growth-archive'
import { withCreativeDocuments } from './growth-partner-postgres'
import { order100, sales } from './standard-cup'

type Login=OutcomeRecords['writer']
type Execution=NonNullable<Awaited<ReturnType<CampaignRecords['media']>>>['execution']
type Draft=NonNullable<SalesQuota['expense']>&{amountJpy:number}
type StaffDb=NonNullable<Awaited<ReturnType<Login>>>['db']
type Issued=NonNullable<OutcomeRecords['issuedCosts']>
type Viewer=Pick<CampaignOutcomeSource,'store'|'assets'> & {login:Login
  summary(identify:Login,publication:CampaignPublication,media:CampaignRecords,partnerEvidence:CampaignSales):Promise<CampaignCaseDisplay>
}
type Crm=Pick<ExerciseDB,'query'>
type Production={
  drafts:readonly [Draft,Draft];invalidated:AbortSignal
  issued?:(db:StaffDb,example:NonNullable<Awaited<ReturnType<Issued>>>)=>Issued
  showCase?:(read:(actor:string)=>Promise<CampaignCaseDisplay>,change:(event:'available'|'transferred')=>void)=>Promise<void>
  campaign(crm:Crm):{
    approval:CampaignOutcomeSource['approval'];usage:NonNullable<CampaignRecords['drafts']>;job:JobRequest
    owner:Viewer;independent:Viewer;director:Viewer
  }
}

async function localDirector(db:ExerciseDB,manager:Login){
  const staff=await manager()
  assert.equal(staff?.actor,director.actorId)
  assert.ok(staff)
  const asDirector=async<T>(read:()=>Promise<T>)=>{
    await db.exec('savepoint director_read')
    try{
      await db.query("select set_config('request.jwt.claim.sub',$1,true)",[staff.actor])
      return await read()
    }finally{await db.exec('rollback to savepoint director_read; release savepoint director_read')}
  }
  return {staff,asDirector}
}

// The publisher authenticates the manager, profile and deal twice on the
// ordinary client. Only the uncommitted agreement needs the local projection.
async function publicationClient(db:ExerciseDB,manager:Login,dealId:string,matched:()=>void){
  const {staff,asDirector}=await localDirector(db,manager)
  const service={
    auth:staff.db.auth,
    from(table:string){
      if(table==='profiles'||table==='deals')return staff.db.from(table)
      assert.equal(table,'order_agreements')
      return {select(columns:string){
        assert.equal(columns,'id,deal_id,seq,status,issuer:snapshot->issuer->>id,revision:snapshot->>revision,lines:snapshot->lines')
        const filters:[string,string][]=[]
        return {
          eq(key:string,value:string){filters.push([key,value]);return this},
          async single(){
            assert.deepEqual(filters,[['deal_id',dealId],['status','agreed']])
            return asDirector(async()=>{
              const {rows}=await db.query(`select a.id,a.deal_id,a.seq,a.status,
                a.snapshot->'issuer'->>'id' as issuer,a.snapshot->>'revision' as revision,a.snapshot->'lines' as lines
                from public.order_agreements a join public.profiles p on p.id=auth.uid() and p.role='admin'
                where current_user='authenticated' and p.id=$1 and a.deal_id=$2 and a.status='agreed'
                limit 2`,[staff.actor,dealId])
              assert.equal(rows.length,1)
              matched()
              return {data:rows[0],error:null}
            })
          },
        }
      }}
    },
  }
  return service as unknown as StaffDb
}

// PostgREST cannot see uncommitted rows. Keep the original signed-in
// profile and operation reads except for this transaction's exact invoice
// and, only inside the work savepoint, the same director's operation RPC.
function localStatement(db:ExerciseDB,manager:Login,dealId:string,
  range?:Pick<Execution,'executedAt'|'observedAt'>&{matched():void;work?(ledger:Ledger):void}):Login{
  return async()=>{
    const {staff,asDirector}=await localDirector(db,manager)
    const work=range?.work
    let from:string|null=null,through:string|null=null
    const invoice={
      select(columns:string){
        const fields='id,deal_id,seq,revision:snapshot->>revision,lines:snapshot->lines,subtotal:snapshot->subtotal_jpy,tax:snapshot->tax_jpy,total:snapshot->total_jpy'
        assert.equal(columns,work?fields+',issuer:snapshot->issuer->>id':fields)
        return this
      },
      eq(key:string,value:string){
        assert.ok(key==='deal_id'&&value===dealId||key==='status'&&value==='agreed')
        return this
      },
      gte(key:string,value:string){
        assert.ok(range&&key==='agreed_at'&&value===new Date(range.executedAt).toISOString())
        from=value
        return this
      },
      lte(key:string,value:string){
        assert.ok(range&&key==='agreed_at'&&value===new Date(range.observedAt).toISOString())
        through=value
        return this
      },
      async maybeSingle(){
        assert.ok(range?from&&through:from===null&&through===null)
        return asDirector(async()=>{
          const {rows}=await db.query(`select a.id,a.deal_id,a.seq,a.snapshot->>'revision' as revision,
            a.snapshot->'lines' as lines,a.snapshot->'subtotal_jpy' as subtotal,
            a.snapshot->'tax_jpy' as tax,a.snapshot->'total_jpy' as total
            ${work?",a.snapshot->'issuer'->>'id' as issuer":''}
            from public.order_agreements a join public.profiles p on p.id=auth.uid() and p.role='admin'
            where current_user='authenticated' and p.id=$1 and a.deal_id=$2 and a.status='agreed'
              and ($3::timestamptz is null or a.agreed_at between $3::timestamptz and $4::timestamptz)
            limit 2`,[staff.actor,dealId,from,through])
          assert.equal(rows.length,1)
          range?.matched()
          return {data:rows[0],error:null}
        })
      },
    }
    const service={
      from(table:string){
        if(table==='order_agreements')return invoice
        assert.ok(table==='profiles'||table==='deals')
        return staff.db.from(table)
      },
      rpc:work?async(name:string,args:unknown)=>{
        assert.equal(name,'phase1_operation_case')
        assert.deepEqual(args,{p_deal:dealId,p_before:null})
        return asDirector(async()=>{
          const {rows}=await db.query<{data:Ledger}>(`select public.phase1_operation_case(d.id,null) as data
            from public.deals d join public.profiles p on p.id=auth.uid() and p.role='admin'
            where current_user='authenticated' and p.id=$1 and d.id=$2 and d.sales_user_id=$3`,
          [staff.actor,dealId,sales.actorId])
          assert.equal(rows.length,1)
          work(rows[0].data)
          return {data:rows[0].data,error:null}
        })
      }:staff.db.rpc.bind(staff.db),
    }
    return {actor:staff.actor,db:service as unknown as typeof staff.db}
  }
}

// The existing sales session owns both entries. The director can only
// reread the resulting ledger. Neither operation outlives this savepoint.
async function withRecordedWork(db:ExerciseDB,writer:Login,dealId:string,day:string,
  run:(verify:(ledger:Ledger)=>void)=>Promise<void>){
  const owner=await writer()
  assert.ok(owner&&owner.actor===sales.actorId)
  const profile=await owner.db.from('profiles').select('role').eq('id',owner.actor).single()
  assert.ok(!profile.error&&profile.data?.role==='sales')
  const work:Work={kind:'work',category:'regular',day,minutes:'18',evidence:'SYNTH-CREATIVE-WORK'}
  // Sales closes the whole case in #9. At receipt, operations compares
  // landed cost with its estimate. Additional and storage are included.
  const close:Reconcile={kind:'reconcile',standard:'yes',complete:'yes',estimated:'1700',
    actual:'1765',additional:'65',storage:'15',evidence:'SYNTH-CREATIVE-CLOSE'}
  const assigned=`from public.deals d join public.profiles p on p.id=d.sales_user_id and p.role='sales'
    where current_user='authenticated' and p.id=auth.uid() and p.id=$1 and d.id=$2 and d.archived_at is null`
  const workId=randomUUID(),closeId=randomUUID()
  await db.exec('savepoint creative_work')
  try{
    for(const [revision,id,entry] of [[0,workId,work],[1,closeId,close]] as const){
      const saved:{rows:{saved:number}[]}=await db.query(
        `select public.phase1_record_operation(d.id,$3,$4,$5::jsonb) as saved ${assigned}`,
        [owner.actor,dealId,id,revision,entry])
      assert.deepEqual(saved.rows,[{saved:revision+1}])
    }
    await run(ledger=>{
      assert.deepEqual([ledger.revision,ledger.complete,ledger.minutes,ledger.costs],[2,true,18,close])
      assert.deepEqual(ledger.history.map(({id,own,kind})=>[id,own,kind]),
        [[closeId,false,'reconcile'],[workId,false,'work']])
    })
  }finally{await db.exec('rollback to savepoint creative_work; release savepoint creative_work')}
  const {rows}=await db.query(`select public.phase1_operation_case(d.id,null)->'revision' as revision
    ${assigned}`,[owner.actor,dealId])
  assert.deepEqual(rows,[{revision:0}])
}

export async function verifyAdoptedOutcome(db:ExerciseDB,writer:Login,manager:Login,target:CrmTarget,
  prior:Execution,production:Production,
  checkCampaign:(records:CampaignRecords,expectReads:(attempts:1|2)=>void,crm:Crm)=>Promise<void>){
  const {dealId,lead}=target
  const {actorId:ownerId}=sales,{actorId:directorId}=director
  assert.equal((await writer())?.actor,ownerId)
  assert.equal((await manager())?.actor,directorId)
  assert.deepEqual([prior.dealId,prior.ownerId,prior.directorId,prior.draftRevision],
    [dealId,ownerId,directorId,lead.version])
  await withCreativeDocuments(db,dealId,prior.requestId,prior.adoptedSeal,async docs=>{
    const {agreementId,offerId,revision:invoiceRevision,quote,price_revision}=docs
    const observedAt=await databaseTime(db)
    const execution={...prior,evidenceId:randomUUID(),mediaRevision:2,observedAt}
    const period={from:dateInJapan(new Date(execution.executedAt)),through:dateInJapan(new Date(observedAt))}
    // This is a new, explicitly synthetic sales record. No client receipt,
    // referral contract, actual cost or signed conversion is created.
    const ref={clientId:lead.clientId,dealId,agreementId,seq:1}
    const order={...order100,...ref,offerId,source:'record' as const}
    const invalidated=new AbortController().signal
    let historyReads=0,statements=0,signatures=0,costReads=0
    await db.exec('savepoint sales_read; set local role authenticated')
    const {rows}=await db.query<{wonOn:string}>(`select (a.agreed_at at time zone 'Asia/Tokyo')::date::text as "wonOn"
      from public.order_agreements a join public.sales_lead_cases c on c.deal_id=a.deal_id
      join public.deals d on d.id=c.deal_id and d.sales_user_id=auth.uid()
      where current_user='authenticated' and auth.uid()=$1 and c.deal_id=$2 and c.lead_id=$3
        and c.term_revision is null and c.referral_check is null and c.agreed and a.id=$4 and a.status='agreed'
        and a.agreed_at between $5::timestamptz and $6::timestamptz`,
    [ownerId,dealId,lead.leadId,agreementId,new Date(execution.executedAt).toISOString(),new Date(observedAt).toISOString()])
    assert.equal(rows.length,1)
    const {wonOn}=rows[0]
    const outcome={ref,order,lead,wonOn,first:true,state:'recognized' as const,
      bookedJpy:2533,costJpy:null,returnedNetJpy:0,freightNetJpy:0,allocations:[],
      link:{deal_id:dealId,client_id:lead.clientId,lead_id:lead.leadId,lead_version:lead.version,
        agreement_id:agreementId,seq:1,agreed:true,archived:false,mismatched:false,missing_evidence:false,
        term_revision:null,referral_check:null}}
    const statement={directorId,ownerId,period,ref,invoiceRevision,revision:1,saleRevision:1,operationRevision:0,
      invalidated,lines:[{quote_id:quote,price_revision,quantity:100,quantity_unit:'個',unit_jpy:25.33,
        net_jpy:2533,bookedJpy:2533,costJpy:null,returnedNetJpy:0}]}
    const history={acquisition:ref,invalidated,cases:[{target,outcome,edition:{invoiceRevision,saleRevision:1},
      purchase:null,recipient:null,contracts:null,expenses:null}]}
    let salesRead=true,owners=0,partnerReads=0,reviews=0,payments=0
    const partner:SalesPartnerSource={
      async ownerDb(id){owners++;return salesRead&&id===ownerId?db:null},
      async history(actor,key){
        assert.deepEqual([actor,key],[sales,target])
        partnerReads++
        return history
      },
      async review(){reviews++;return null},
      async payments(){payments++;return null},
    }
    // This adopted case has no referral agreement. Do not borrow the
    // appointment fee, approval or ledger line from the agency exercise.
    const reward=await createSalesPartner(partner,writer)(dealId)
    assert.ok(reward.status==='hold'&&!reward.canPay&&!('shares' in reward)&&!('grossProfitJpy' in reward))
    assert.deepEqual([partnerReads,reviews,payments],[2,0,0])
    const records:OutcomeRecords&{partner:Pick<SalesPartnerSource,'review'|'payments'>}={
      writer,ownerDb:partner.ownerDb,partner:{review:partner.review,payments:partner.payments},
      async history(actor,owner,key){
        assert.deepEqual([actor,owner,key],[director,sales,target])
        historyReads++
        return history
      },
      accounting:{
        async revision(actor,id,range){assert.deepEqual([actor,id,range],[director,dealId,period]);return 1},
        async statement(actor,id,range){
          assert.deepEqual([actor,id,range],[director,dealId,period])
          statements++
          return statement
        },
      },
      async attribution(actor,order,id){
        assert.deepEqual([actor,order,id],[director,ref,execution.evidenceId])
        signatures++
        return null
      },
    }
    const accounting=connectOutcomeRecords(records)
    const denied=await createCaseOutcome(accounting,writer)(dealId,period)
    assert.ok(denied.status==='hold'&&!('bookedJpy' in denied)&&!statements)
    const summary=await createCaseOutcome(accounting,localStatement(db,manager,dealId))(dealId,period)
    assert.ok(summary.status==='partial'&&!summary.canContact&&!summary.canOrder&&!summary.canPay)
    assert.deepEqual([summary.acquired,summary.channel,summary.orderedGrossJpy,summary.bookedJpy,
      summary.grossProfitJpy,summary.minutes,summary.actualJpy],['web','assisted',2787,2533,null,null,null])
    assert.deepEqual([historyReads,statements,signatures],[2,1,0])

    // Negative controls on the exact adopted edition and existing order.
    // Only the *return value* of a private signature reader is simulated.
    // No signature, partner claim, expense, work or permission is persisted.
    const {campaignId,revision,requestId,draftRevision,adoptedVersion,adoptedSeal,evidenceId,
      executedAt}=execution
    // Only this session can see the agreement. #11 stays on the existing
    // archive lease. All three consultations use the same media originals.
    const crm:Crm={query:db.query.bind(db)}
    const audience=(costRevision:number,reads:{media:number;links:number}):Pick<CampaignRecords,'media'|'attribution'>=>({
      async media(actor,deal,id){
        assert.deepEqual([actor,deal,id],[director,dealId,campaignId])
        reads.media++
        return {execution:structuredClone(execution),impressions:18,clicks:2,invalidated}
      },
      async attribution(actor,deal,id){
        assert.deepEqual([actor,deal,id],[director,dealId,evidenceId])
        reads.links++
        return {execution:structuredClone(execution),target,visits:2,discussions:1,wonOn,ref,costRevision,invalidated}
      },
    })
    const conversion={directorId,ownerId,target,ref,media:{campaignId,revision,requestId,draftRevision,
      adoptedVersion,adoptedSeal,evidenceId,executedAt,observedAt,costRevision:1}}
    const receipt={signature:'verified' as const,conversion:structuredClone(conversion),invalidated,
      statementRevision:1,invoiceRevision,operationRevision:0}
    const unrelated={...receipt,partner:{saleRevision:1,reviewRevision:1,paymentRevision:1,
      evidenceId:randomUUID(),entries:[{contractId:randomUUID(),expenseId:701,basis:'inGross' as const}]}}
    let checked=0,invoices=0
    async function rejected(value:typeof receipt){
      const reader=connectOutcomeRecords({...records,async attribution(actor,order,id){
        assert.deepEqual([actor,order,id],[director,ref,evidenceId])
        checked++
        return value
      }})
      const login=localStatement(db,manager,dealId,{executedAt,observedAt,matched(){invoices++}})
      await assert.rejects(readCampaignPosting(reader,login,conversion))
    }
    const opened=owners
    // An unrelated allocation on a signed response must stop before the
    // seller connection, even if the order and all totals still match.
    await rejected(unrelated)
    assert.deepEqual([checked,owners,historyReads,statements,invoices],[1,opened,2,2,0])
    // Matching attribution alone cannot turn absent costs into zero yen.
    // Both passes must actually have gone through the owner's originals.
    await rejected(receipt)
    assert.deepEqual([checked,owners,historyReads,statements,invoices,reviews,payments,costReads],
      [2,opened+2,4,3,2,0,0,0])

    // Separate synthetic accounting edition. The director reads the
    // salesperson's actual staged work. The attribution, advertising
    // charge and #19 response below exist only in this fixture's memory.
    await withRecordedWork(db,writer,dealId,wonOn,async verifyLedger=>{
      const {companyId,rootId,firstJob,lastJob}=docs
      const [initial,revised]=production.drafts
      assert.deepEqual([docs.campaignId,initial.requestId,initial.jobId,revised.requestId,revised.jobId],
        [campaignId,rootId,firstJob,requestId,lastJob])
      assert.ok(!production.invalidated.aborted&&execution.placement)
      const issue=new AbortController(),costId=randomUUID()
      // 801–803 identify synthetic ledger lines only. Read each settled
      // charge once. The revised reservation's running total includes the first.
      const draftExpenses=production.drafts.map(({amountJpy},index)=>({
        id:801+index,basis:'additional' as const,jpy:amountJpy}))
      const ad={id:803,basis:'additional' as const,jpy:120}
      const expenses=[...draftExpenses,ad]
      const creative={media:[{expenseId:ad.id,basis:ad.basis}],
        drafts:production.drafts.map(({requestId,evidenceId,revision},index)=>({
          requestId,evidenceId,revision,expenseId:draftExpenses[index].id,basis:draftExpenses[index].basis}))}
      const costIssue={companyId,evidenceId:costId,revision:1,saleRevision:2,mediaEvidenceId:evidenceId,
        costRevision:2,wonOn,expenses:structuredClone(expenses)}
      const selection={...conversion,media:{...conversion.media,costRevision:2,
        placement:{...execution.placement,mediaRevision:execution.mediaRevision}}}
      const signed={signature:'verified' as const,conversion:structuredClone(selection),statementRevision:2,
        invoiceRevision,operationRevision:2,creative:structuredClone(creative),costIssue:structuredClone(costIssue),
        invalidated:production.invalidated}
      // For gross profit the director checks #19's posted, tax-exclusive
      // cost of sales for this order and period. Never fill it from #9 actual.
      const sale={...outcome,costJpy:1800}
      const posted={...history,cases:[{...history.cases[0],outcome:sale,expenses,edition:{invoiceRevision,saleRevision:2}}]}
      const report={...statement,revision:2,saleRevision:2,operationRevision:2,creative,costIssue,
        lines:[{...statement.lines[0],costJpy:1800}]}
      const issued={directorId,ownerId,companyId,ref:structuredClone(ref),period:structuredClone(period),
        evidenceId:costId,revision:1,statementRevision:2,saleRevision:2,invoiceRevision,currency:'JPY',tax:'excluded',
        invalidated:issue.signal,lines:[{orderId:randomUUID(),quoteId:quote,priceRevision:price_revision,
          costJpy:1800,state:'confirmed'}]} as const
      const publisher=production.issued
      let published:Issued|undefined
      let bills=0,ledgers=0,issues=0,usage=0,publicationBills=0
      const scope={ref,period,invoiceRevision,statementRevision:report.revision,companyId}
      const accountingSource:OutcomeRecords={
        writer,ownerDb:partner.ownerDb,
        async history(actor,owner,key){
          assert.deepEqual([actor,owner,key],[director,sales,target])
          return posted
        },
        accounting:{
          async revision(actor,id,range){assert.deepEqual([actor,id,range],[director,dealId,period]);return 2},
          async statement(actor,id,range){assert.deepEqual([actor,id,range],[director,dealId,period]);return report},
        },
        async attribution(actor,order,id){
          assert.deepEqual([actor,order,id],[director,ref,evidenceId])
          return signed
        },
        async issuedCosts(actor,key){
          assert.deepEqual([actor,key],[director,scope])
          issues++
          if(publisher===undefined)return issue.signal.aborted?null:issued
          published??=publisher(await publicationClient(db,manager,dealId,()=>{publicationBills++}),issued)
          return published(actor,key)
        },
      }
      const reader=connectOutcomeRecords(accountingSource)
      const login=localStatement(db,manager,dealId,{executedAt,observedAt,matched(){bills++},
        work(ledger){verifyLedger(ledger);ledgers++}})
      const read=(identify:Login)=>readCampaignPosting(reader,identify,selection,async()=>{
        assert.ok(!production.invalidated.aborted)
        usage++
        return production.drafts
      })
      await assert.rejects(read(writer))
      assert.deepEqual([bills,ledgers,issues,usage],[0,0,0,0])
      assert.equal(publicationBills,0)
      const posting=await read(login)
      assert.deepEqual([bills,ledgers,issues,usage],[2,2,1,1])
      assert.equal(publicationBills,publisher===undefined?0:2)
      assert.deepEqual(posting.values,{bookedJpy:2533,returnedNetJpy:0,costJpy:1800,caseMinutes:18,humanSeconds:null})
      const costs=posting.usageCosts
      assert.ok(costs&&!posting.partner)
      assert.deepEqual(costs.evidence(),[evidenceId,initial.evidenceId,revised.evidenceId])
      const productionJpy=initial.amountJpy+revised.amountJpy
      assert.deepEqual(costs.model,{total:productionJpy,additional:productionJpy})
      assert.deepEqual(costs.media,{total:ad.jpy,additional:ad.jpy})
      // A web acquisition does not certify a zero referral fee.
      const conditions={directorId,agreementId,version:String(report.revision),basis:'SYNTH-CREATIVE',
        paidMediaJpy:ad.jpy,modelJpy:productionJpy,availableBudgetJpy:null,
        proposedJpy:null,capacity:null,onTime:null,cashAvailable:null,comparison:null}
      const result=adviseGrowth(director,lead,sale,conditions,posting.match(sale,expenses))
      assert.deepEqual([result.grossProfitJpy,result.referralJpy,result.acquisitionJpy,result.contributionJpy,
        result.proposalJpy],[733,null,null,null,null])
      posting.confirm()
      const access=production.campaign(crm)
      const reads={media:0,links:0,drafts:0,measures:0}
      const forEdition=(costRevision:number,facts:Outcome,terms:typeof conditions,signal:AbortSignal):
        CampaignOutcomeSource['records']=>({
        ...audience(costRevision,reads),
        async drafts(...args){
          const prior=await access.usage(...args)
          assert.ok(prior&&!prior.allocation)
          assert.deepEqual(prior.entries.map(e=>e.expense),[revised,initial])
          reads.drafts++
          return {...prior,allocation:{execution,ref,costRevision}}
        },
        async expenses(actor,deal,id){
          assert.deepEqual([actor,deal,id],[director,dealId,evidenceId])
          return {execution,ref,invalidated:signal,costs:{revision:()=>costRevision,read(){
            reads.measures++
            return {job:access.job,day:period.through,period:{executedAt,observedAt},
              revision:costRevision,invalidated:signal,facts,conditions:terms,expenses}
          }}}
        },
      })
      const records=forEdition(signed.conversion.media.costRevision,sale,conditions,issue.signal)
      const hidden={state:'hold',observation:null,costs:null,
        canPublish:false,canContact:false,canSpend:false,canOrder:false,canApprove:false}
      async function consult({store,assets,login:identify}:Viewer,actorId:string){
        assert.equal((await identify())?.actor,actorId)
        const source={store,assets,approval:access.approval,scope,records,outcome:accountingSource}
        assert.deepEqual(await readCampaignOutcome(dealId,source,identify),hidden)
        assert.deepEqual(await readCampaignDisplay(dealId,source,identify),hidden)
      }
      await consult(access.owner,ownerId)
      await consult(access.independent,reviewer.actorId)
      assert.deepEqual(reads,{media:0,links:0,drafts:0,measures:0})
      assert.deepEqual([bills,ledgers,issues,usage],[2,2,1,1])
      // A manager reaches the complete posting and the two settled draft
      // charges. No referral decision exists, so neither view can show net.
      await consult({...access.director,login},directorId)
      assert.deepEqual(reads,{media:2,links:2,drafts:2,measures:2})
      assert.deepEqual([bills,ledgers,issues,usage],[6,6,3,1])
      assert.equal(publicationBills,publisher===undefined?0:6)
      issue.abort()
      assert.throws(posting.confirm)
      await assert.rejects(read(login))
      assert.deepEqual([bills,ledgers,issues,usage],[7,7,4,1])

      // HQ only. A fresh synthetic edition of the SAME sale after the
      // unresolved read. No CRM edit, real signature, fee or appointment.
      // Require the isolated #19 projection even for the zero-fee example.
      if(publisher){
        const independent=await access.independent.login()
        assert.ok(independent&&independent.actor===reviewer.actorId)
        assert.equal(new Set([independent.actor,ownerId,directorId]).size,3)
        const review={kind:'none' as const,evidenceId:randomUUID(),lead:structuredClone(lead),ref:structuredClone(ref)}
        const exclusion={kind:review.kind,evidenceId:review.evidenceId,reviewRevision:1,
          reviewerId:independent.actor,appointmentId:randomUUID(),appointmentRevision:1}
        const active=new AbortController(),appointment=new AbortController()
        const live=AbortSignal.any([production.invalidated,active.signal])
        const revisedSale={...sale,...referralRecord(review)}
        const statementRevision=3,saleRevision=3,costRevision=3
        const currentScope={...scope,statementRevision}
        const currentCosts={...costIssue,revision:costIssue.revision+1,saleRevision,costRevision}
        const currentStatement={...report,revision:statementRevision,saleRevision,
          costIssue:currentCosts,exclusion:structuredClone(exclusion),invalidated:live}
        // Independent synthetic sales posting, separate from the first
        // history, the director's statement and the exclusion decision.
        // Re-read the owner's actual agreement and permission on each open.
        const salesStop=new AbortController()
        const salesPosting={ref:structuredClone(ref),target:structuredClone(target),edition:{invoiceRevision,saleRevision:3},
          state:'recognized' as const,first:true,bookedJpy:2533,returnedNetJpy:0,freightNetJpy:0,
          invalidated:salesStop.signal}
        const partnerEvidence:CampaignSales={
          review:partner.review,payments:partner.payments,
          async history(actor,key){
            assert.deepEqual([actor,key],[sales,salesPosting.target])
            const {invalidated,ref,edition}=salesPosting
            if(invalidated.aborted||!salesRead)return null
            const {source,observation}=await readCrmFields(db,actor,key)
            const document=await readSalesOrder(db,actor.actorId,{target:key,edition},ref)
            assert.ok(document&&observation.result!=='missing')
            assert.deepEqual([source.owner,source.agreementId,source.seq,observation.result.wonOn],
              [actor.actorId,ref.agreementId,ref.seq,wonOn])
            const {first,state,bookedJpy,returnedNetJpy,freightNetJpy}=salesPosting
            const raw={ref,order:document.order,lead:key.lead,wonOn:observation.result.wonOn,
              first,state,bookedJpy,returnedNetJpy,freightNetJpy,costJpy:null,allocations:[],
              link:{deal_id:key.dealId,client_id:key.lead.clientId,lead_id:key.lead.leadId,lead_version:key.lead.version,
                agreement_id:ref.agreementId,seq:ref.seq,agreed:true,archived:false,mismatched:false,missing_evidence:false,
                term_revision:null,referral_check:null}}
            return {acquisition:ref,invalidated,cases:[{target:key,edition,outcome:raw,
              purchase:null,recipient:null,contracts:null,expenses:null}]}
          },
        }
        const currentSales={ownerDb:partner.ownerDb,...partnerEvidence}
        const salesHistory=createSalesPartnerHistory(currentSales,writer)
        const observed=await salesHistory(dealId)
        assert.ok(observed.status==='observed')
        assert.deepEqual([observed.bookedJpy,observed.grossProfitJpy,observed.orders[0].reward],[2533,null,'unknown'])
        const signature={...signed,statementRevision,costIssue:structuredClone(currentCosts),
          conversion:structuredClone({...selection,media:{...selection.media,costRevision}}),
          exclusion:structuredClone(exclusion),invalidated:live}
        const selected={...currentScope,directorId,ownerId,target,saleRevision,operationRevision:report.operationRevision,
          costEvidenceId:currentCosts.evidenceId,costRevision:currentCosts.revision}
        const approval={...structuredClone({scope:selected,posting:exclusion,review}),invalidated:live}
        const duty={...structuredClone({scope:selected,posting:exclusion}),active:true,invalidated:appointment.signal}
        const example={...issued,statementRevision,saleRevision,revision:currentCosts.revision,invalidated:live}
        let approvals=0,appointments=0,projected=0,agreements=0
        // Reopen the same publication for this edition. The preceding
        // edition's publisher is bound to the withdrawn issue.
        let currentPublished:Issued|undefined
        const issuedPosting:Pick<OutcomeRecords,'accounting'|'attribution'|'issuedCosts'|'exclusion'>={
          accounting:{
            async revision(actor,id,range){
              assert.deepEqual([actor,id,range],[director,dealId,period])
              return statementRevision
            },
            async statement(actor,id,range){
              assert.deepEqual([actor,id,range],[director,dealId,period])
              return currentStatement
            },
          },
          async attribution(actor,order,id){
            assert.deepEqual([actor,order,id],[director,ref,evidenceId])
            return signature
          },
          exclusion:{
            async review(actor,order){
              assert.deepEqual([actor,order],[director,ref])
              approvals++
              return approval
            },
            async appointment(actor,order){
              assert.deepEqual([actor,order],[director,ref])
              assert.equal((await access.independent.login())?.actor,independent.actor)
              appointments++
              return duty
            },
          },
          async issuedCosts(actor,key){
            assert.deepEqual([actor,key],[director,currentScope])
            projected++
            currentPublished??=publisher(await publicationClient(db,manager,dealId,()=>{agreements++}),example)
            return currentPublished(actor,key)
          },
        }
        const latest=forEdition(costRevision,revisedSale,{...conditions,version:String(statementRevision)},live)
        const current:OutcomeRecords={writer,...bindIssuedSalesHistory(currentSales,latest),...issuedPosting}
        const evidence=({store,assets}:Viewer):CampaignOutcomeSource=>({
          store,assets,approval:access.approval,scope:currentScope,records:latest,outcome:current,
        })
        const viewer={...access.director,login},source=evidence(viewer)
        const display=(who:Viewer)=>readCampaignDisplay(dealId,who===viewer?source:evidence(who),who.login)
        try{
          assert.deepEqual(await display(access.owner),hidden)
          assert.deepEqual(await display(access.independent),hidden)
          assert.deepEqual([approvals,appointments,projected,agreements],[0,0,0,0])
          const acquisitionJpy=ad.jpy+productionJpy
          const expected={state:'matched',period,
            attribution:{basis:'signed',medium:execution.medium,wonOn},estimate:null,
            measurement:{executedOn:period.from,observedOn:period.through,impressions:18,clicks:2,visits:2,discussions:1},
            actual:{bookedJpy:2533,returnedNetJpy:0,caseMinutes:18,grossProfitJpy:733,
              acquisitionJpy,contributionJpy:733-acquisitionJpy},
            costs:{media:{additionalJpy:ad.jpy,inGrossJpy:0},production:{additionalJpy:productionJpy,inGrossJpy:0},
              referral:{additionalJpy:0,inGrossJpy:0}}} as const
          assert.deepEqual(await display(viewer),{...expected,companyId})
          assert.deepEqual([approvals,appointments,projected,agreements],[1,1,1,2])
          const {showCase}=production
          if(showCase){
            const sessions=new Map([[directorId,viewer],[ownerId,access.owner],[independent.actor,access.independent]])
            const assignment=new AbortController()
            const authorized=AbortSignal.any([live,assignment.signal])
            const media:CampaignRecords={...latest,get accounting():never{
              throw Error('The media owner does not certify the issued accounting statement')
            }}
            let available:NonNullable<Awaited<ReturnType<CampaignPublication>>>['source']=null
            const publish:CampaignPublication=async(actorId,id)=>{
              assert.deepEqual([actorId,id],[directorId,dealId])
              return {actorId,dealId,companyId,campaignId,campaignRevision:revision,invalidated:authorized,source:available}
            }
            assert.deepEqual(await viewer.summary(viewer.login,async()=>({
              actorId:directorId,dealId,companyId,campaignId,campaignRevision:revision+1,
              invalidated:live,source:available}),media,partnerEvidence),{state:'hidden'})
            // Start before the accounting owner is ready. A separate
            // synthetic roster can later revoke this publication even
            // while the manager is signed in and the costs remain valid.
            const read=async(actor:string):Promise<CampaignCaseDisplay>=>{
              const session=sessions.get(actor)
              if(!session)return {state:'hidden'}
              const identify:Login=async()=>{
                const actual=await session.login()
                return actual?.actor===actor?actual:null
              }
              const result=await session.summary(identify,publish,media,partnerEvidence)
              assert.deepEqual(result,actor!==directorId||authorized.aborted?
                {state:'hidden'}:available?expected:{state:'hold'})
              return result
            }
            await showCase(read,event=>{
              if(event==='available'){
                assert.ok(!available&&!authorized.aborted)
                available={scope:currentScope,posting:issuedPosting}
              }else{
                assert.equal(event,'transferred')
                assert.ok(available&&!authorized.aborted)
                assignment.abort()
              }
            })
            assert.ok(authorized.aborted&&!live.aborted)
            assert.deepEqual([approvals,appointments,projected,agreements],[3,3,3,6])
          }
          appointment.abort()
          assert.deepEqual(await display(viewer),hidden)
          const totals=showCase?[4,4,3,6]:[2,2,1,2]
          assert.deepEqual([approvals,appointments,projected,agreements],totals)
          // The review withdrawal leaves the seller's own order readable.
          // Once sales withdraws it, the director stops before any new
          // review or cost lookup even though accounting is still active.
          assert.deepEqual(await salesHistory(dealId),observed)
          salesStop.abort()
          assert.ok(!live.aborted)
          assert.equal((await salesHistory(dealId)).status,'hold')
          assert.deepEqual(await display(viewer),hidden)
          assert.deepEqual([approvals,appointments,projected,agreements],totals)
        }finally{salesStop.abort();appointment.abort();active.abort()}
      }
    })
    salesRead=false

    // A proposed link to this sale must stop at the missing signature before
    // consulting an amount, even with an exact order number and time window.
    const reads={media:0,links:0}
    let charges=0
    function expectReads(attempts:1|2){
      // Ordinary open, then the director's pre-withdrawal comparison.
      // Other roles and withdrawn access must stop before the media feed.
      assert.deepEqual([reads.media,reads.links,charges,historyReads,statements,signatures,costReads,reviews,payments],
        [attempts,attempts,attempts,4,3+attempts,attempts,0,0,0])
    }
    await checkCampaign({
      accounting,...audience(conversion.media.costRevision,reads),
      async expenses(actor,deal,id){
        assert.deepEqual([actor,deal,id],[director,dealId,evidenceId])
        charges++
        return {execution:structuredClone(execution),ref,invalidated,
          costs:{revision:()=>1,read(){costReads++;throw Error('未承認の費用')}}}
      },
    },expectReads,crm)
    expectReads(2)
    await db.exec('rollback to savepoint sales_read; release savepoint sales_read')
  })
}
