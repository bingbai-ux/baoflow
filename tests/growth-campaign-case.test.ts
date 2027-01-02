import assert from 'node:assert/strict'
import test from 'node:test'
import { bindCampaignEdition,caseCampaign,createCampaignCase,type CampaignCaseResolver,type CampaignSales,type CampaignSummarySource } from '../src/lib/growth/campaign-case'
import type { CampaignOutcomeSource } from '../src/lib/growth/campaign-outcome'
import { bindCasePublications,casePublications } from '../src/lib/growth/case-publications'
import { createCaseInbox } from '../src/lib/growth/case-inbox'
import { connectCaseCampaign,type CreativeCampaignIssuer } from '../src/lib/growth/creative-issuer'
import { bindIssuedSales,connectAssignedSales,type AssignedSales } from '../src/lib/growth/sales-owner'
import { createSalesWorkflow } from '../src/lib/growth/workflow'
import { director,event,example,id,mockPlanner,pilot,reviewer } from './fixtures/growth'
import { pair } from './fixtures/growth-creative'
import { scenario } from './fixtures/growth-campaign-records'
import { lead,paperCup,sales } from './fixtures/standard-cup'

type Login=Parameters<CampaignCaseResolver>[0]
const hidden={state:'hidden'},hold={state:'hold'}
const companyId=id(971)

function session(dealId:string,clientId:string,base?:()=>Promise<Login|null>){
  const profile={id:director.actorId,role:'admin'}
  const deal={id:dealId,client_id:clientId,sales_user_id:String(sales.actorId),archived_at:null as string|null}
  const identify=async()=>{
    const original=await base?.()
    const actor=profile.id
    const db={...original?.db,from(table:string){
      if(table!=='deals'&&table!=='profiles')return original?.db.from(table)
      const row=table==='deals'?deal:profile
      return {select(){return this},eq(column:string,value:string){
        assert.deepEqual([column,value],['id',row.id])
        return this
      },async single(){return {data:{...row},error:null}}}
    }}
    return {actor,db:db as unknown as Login['db']}
  }
  return {identify,profile,deal}
}

test('G05/K08 | 担当管理者だけが保留を確認。営業・別担当・失効・終了案件には表示しない',async()=>{
  const dealId=id(950),{identify,profile,deal}=session(dealId,id(951))
  const stop=new AbortController()
  const assignment={actorId:director.actorId,dealId,companyId,source:null,invalidated:stop.signal,async confirm(){}}
  let reads=0
  const read=createCampaignCase(async()=>{reads++;return assignment},identify)
  profile.role='sales'
  assert.deepEqual(await read(dealId),hidden)
  profile.role='admin'
  deal.archived_at='2027-01-06T00:00:00Z'
  assert.deepEqual(await read(dealId),hidden)
  deal.archived_at=null
  assert.deepEqual(await read('invalid'),hidden)
  assert.equal(reads,0)
  assert.deepEqual(await read(dealId),hold)
  profile.id=reviewer.actorId
  assert.deepEqual(await read(dealId),hidden)
  profile.id=director.actorId
  stop.abort()
  assert.deepEqual(await read(dealId),hidden)
  assert.deepEqual(await createCampaignCase(async()=>null,identify)(dealId),hidden)
})

test('G05/K08 | 案件の照会中に担当が変われば表示しない。別人からは原本を開かない',async()=>{
  const dealId=id(955),{identify,deal}=session(dealId,id(956))
  let opened=0
  const source=async()=>({async summary(){
    opened++
    if(opened===2)deal.sales_user_id=reviewer.actorId
    return {state:'hold'} as const
  }})
  assert.deepEqual(await caseCampaign(dealId,reviewer.actorId,source,identify),hidden)
  assert.equal(opened,0)
  assert.deepEqual(await caseCampaign(dealId,director.actorId,source,identify),hold)
  assert.deepEqual(await caseCampaign(dealId,director.actorId,source,identify),hidden)
  assert.equal(opened,2)
})

test('G05/G07/K05 | 案件には照会だけを渡す。会計待ちと、任命失効・承認元差し替えを区別',async()=>{
  const dealId=id(976),campaignId=id(977),stop=new AbortController(),invalidated=stop.signal
  const {identify,deal,profile}=session(dealId,lead.clientId)
  const writer=session(dealId,lead.clientId)
  Object.assign(writer.profile,{id:sales.actorId,role:'sales'})
  const {left,right,choice}=await pair()
  const target={dealId,lead,evidenceVersion:1,requestId:id(978)}
  const assignment={target,requestId:id(979),ownerId:sales.actorId,reviewerId:reviewer.actorId}
  const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,
    baseline:left.receipt,trial:right.receipt,choice,original:left.original}
  let writes=0,reads=0,replace=false
  const unavailable=async():Promise<never>=>{writes++;throw Error('照会から実行しない')}
  const approval={approval:async()=>null,permission:async()=>null}
  const issued:CreativeCampaignIssuer={dealId,invalidated,service:{
    writer:writer.identify,approval,planning:{plan:unavailable,permit:unavailable},quota:unavailable,retain:unavailable,
    async current(_,actor,selected,lock){
      assert.deepEqual([actor,selected,lock],[director,dealId,false])
      return {assignment,campaign,record:example,policy:pilot,event,product:paperCup,invalidated}
    },
    async publication(actorId,selected){
      reads++
      if(replace)approval.permission=async()=>null
      return {actorId,dealId:selected,companyId,campaignId,campaignRevision:1,invalidated,source:null}
    },
  }}
  let resolutions=0
  const resolve:Parameters<typeof connectCaseCampaign>[2]=async(login,selected)=>{
    assert.deepEqual([login.actor,selected],[director.actorId,dealId])
    resolutions++
    return {read:()=>issued,session:{
      async query<T>(sql:string){
        assert.match(sql,/phase1_lead_evidence/)
        return {rows:[{evidence:example.evidence} as T]}
      },exec:unavailable,discard(){writes++},
    }}
  }
  assert.deepEqual(casePublications,{review:null,campaign:null})
  assert.ok(Object.isFrozen(casePublications))
  const access=bindCasePublications({review:null,campaign:resolve},identify)
  const source=access.campaign
  assert.ok(source&&Object.isFrozen(access))
  assert.equal(access.review,null)
  const view=connectCaseCampaign(dealId,director.actorId,resolve,identify)
  assert.deepEqual(await connectCaseCampaign(dealId,director.actorId,null,identify)(),hidden)
  assert.deepEqual(await Reflect.apply(view,undefined,[dealId]),hidden)
  assert.deepEqual(await connectCaseCampaign(dealId,reviewer.actorId,resolve,identify)(),hidden)
  assert.equal(resolutions,0)
  const desk=await source(await identify(),dealId)
  assert.ok(desk)
  assert.deepEqual(Object.keys(desk),['summary'])
  assert.deepEqual(await caseCampaign(dealId,director.actorId,source,identify),hold)
  assert.deepEqual(await view(),hold)
  deal.client_id=id(980)
  assert.deepEqual(await view(),hidden)
  deal.client_id=lead.clientId
  profile.role='sales'
  assert.deepEqual(await view(),hidden)
  assert.equal(resolutions,4)
  profile.role='admin'
  replace=true
  assert.deepEqual(await view(),hidden)
  assert.deepEqual(await desk.summary(),hidden)
  replace=false
  let checks=0
  const revokeAtReturn=async()=>{
    if(++checks===2)stop.abort()
    return identify()
  }
  assert.deepEqual(await caseCampaign(dealId,director.actorId,source,revokeAtReturn),hidden)
  assert.ok(stop.signal.aborted)
  assert.deepEqual(await view(),hidden)
  assert.deepEqual({writes,reads},{writes:0,reads:4})
})

test('G05/G07/K08 | 合意と同じ売上会社の集客実績だけを匿名で再照会。欠測・任命撤回で旧金額を返さない',async t=>{
  const s=await scenario(true,'additional')
  const {store,identify,approvalReader,assets,issue,approval}=s.placement()
  issue()
  const {ref,wonOn}=s.conversion,{accounting}=s.records
  assert.ok('ownerDb' in accounting)
  const {dealId,clientId}=ref,period={from:wonOn,through:wonOn},invoiceRevision=s.bill.revision
  const {identify:login}=session(dealId,clientId,identify())
  const scope={companyId,ref,period,invoiceRevision,statementRevision:1}
  const [line]=s.bill.lines,stop=new AbortController()
  Object.assign(s.bill,{issuer:companyId})
  const costIssue={companyId,evidenceId:id(974),revision:1,saleRevision:5,wonOn,
    mediaEvidenceId:s.signed.conversion.media.evidenceId,costRevision:1,
    expenses:s.accountingExpenses.map(({id,basis,jpy})=>{assert.ok(jpy!==null);return {id,basis,jpy}})}
  Object.assign(s.signed,{costIssue:structuredClone(costIssue)})
  let revoke=false,issuedStop=new AbortController()
  const source:CampaignOutcomeSource={scope,store,records:s.records,approval:approvalReader,assets,outcome:{
    writer:identify(sales),ownerDb:accounting.ownerDb,partner:s.referral?.records,attribution:accounting.signedConversion,
    async history(_,owner,target){
      const history=await accounting.history(owner,target)
      return history&&{...history,cases:history.cases.map(row=>({...row,edition:{invoiceRevision,saleRevision:5}}))}
    },
    accounting:{revision:accounting.revision,async statement(...args){
      const statement=await accounting.statement(...args)
      return statement&&{...statement,costIssue,saleRevision:5}
    }},
    async issuedCosts(){
      if(revoke)stop.abort()
      return {...scope,directorId:director.actorId,ownerId:sales.actorId,saleRevision:5,evidenceId:id(974),
        revision:1,currency:'JPY',tax:'excluded',accessUntilMs:Date.now()+60000,invalidated:issuedStop.signal,
        lines:[{orderId:id(975),quoteId:line.quote_id,priceRevision:line.price_revision,costJpy:1800,state:'confirmed'}]}
    },
  }}
  const grant={actorId:director.actorId,dealId,companyId,invalidated:stop.signal,source,async confirm(){}}
  const read=createCampaignCase(async()=>grant,login)
  grant.companyId=id(991)
  assert.deepEqual(await read(dealId),hidden)
  assert.equal(s.reads.media,0)
  grant.companyId=companyId
  const view=await read(dealId)
  assert.equal(view.state,'matched')
  assert.ok(view.displayForMs>0&&view.displayForMs<=60000)
  assert.ok(!('accessUntilMs' in view))
  function sameDisplay(next:typeof view){
    assert.equal(next.state,'matched')
    assert.ok(next.displayForMs>0&&next.displayForMs<=60000)
    assert.deepEqual(next,{...view,displayForMs:next.displayForMs})
  }
  assert.deepEqual(view.attribution,{basis:'signed',medium:'web',wonOn})
  assert.deepEqual(view.actual,{bookedJpy:2533,returnedNetJpy:0,caseMinutes:30,
    grossProfitJpy:733,acquisitionJpy:172,contributionJpy:561})
  assert.doesNotMatch(JSON.stringify(view),/Id"|[a-f0-9]{8}-|evidence|revision|source|record|actor|receipt/i)
  assert.deepEqual(view.costs.production,{inGrossJpy:8,additionalJpy:12})
  // The case owner supplies the sales login. The publication carries only
  // its own posting, and the existing measurement contains the charge.
  const db=await accounting.ownerDb(sales.actorId)
  assert.ok(db&&s.referral)
  const {target}=s.signed.conversion
  const assignment={ownerId:sales.actorId,target}
  const partnerEvidence:CampaignSales={...s.referral.records,async history(actor,key){
    assert.deepEqual([actor,key],[sales,target])
    const rows=await accounting.history(actor,key)
    return rows&&{...rows,cases:rows.cases.map(row=>({...row,edition:{invoiceRevision,saleRevision:5},
      expenses:null,outcome:row.outcome&&{...row.outcome,costJpy:null}}))}
  }}
  const service={db,writer:identify(sales),partnerEvidence}
  const {accounting:book,attribution,issuedCosts}=source.outcome
  const published={scope,posting:{accounting:book,attribution,issuedCosts}}
  assert.equal(bindCampaignEdition({scope,outcome:source.outcome},s.records,service,assignment),null)
  assert.equal(bindCampaignEdition(published,s.records,{...service,partnerEvidence:null},assignment),null)
  let measurement=0,otherMedium=false
  const records={...s.records,async expenses(...args:Parameters<typeof s.records.expenses>){
    const row=await s.records.expenses(...args)
    // Identical execution ID, time, sale and amount. The posting must
    // reject the other channel returned after the campaign's first read.
    return row&&otherMedium&&++measurement>1?{...row,execution:{...row.execution,medium:'other'}}:row
  }}
  const native=bindCampaignEdition(published,records,service,assignment)
  assert.ok(native)
  const joined=createCampaignCase(async()=>({...grant,source:{...source,records,outcome:native.outcome}}),login)
  sameDisplay(await joined(dealId))
  otherMedium=true
  assert.deepEqual(await joined(dealId),hold)
  assert.ok(measurement>1)
  service.partnerEvidence={...partnerEvidence}
  assert.equal(native.current(),false)

  // The registered sales desk and the director's campaign use the same two
  // publishers. Neither supplies a prebuilt history or chooses a connection.
  // The sales desk checks the current business day. Use the campaign's
  // synthetic clock so this order has actually been recognized on that day.
  t.mock.timers.enable({apis:['Date'],now:s.live.now()})
  const live=new AbortController(),saleStop=new AbortController(),termsStop=new AbortController()
  const selected={...assignment,requestId:id(999),reviewerId:reviewer.actorId}
  const {contracts,allocation}=s.referral
  const scopeOfSale={ownerId:sales.actorId,target,ref,period,wonOn,first:true,
    bookedJpy:2533,returnedNetJpy:0,freightNetJpy:0,edition:{invoiceRevision,saleRevision:5}}
  const sale={...scopeOfSale,state:'recognized' as const,invalidated:saleStop.signal}
  const claim={...structuredClone(scopeOfSale),contracts,allocations:[allocation],invalidated:termsStop.signal}
  let available=true
  const raw:CampaignSales={...s.referral.records,
    async postings(actor,key){
      assert.deepEqual([actor,key],[sales,target])
      return available?sale:null
    },
    async referral(actor,key){
      assert.deepEqual([actor,key],[sales,target])
      return claim
    }}
  const forbidden=async():Promise<never>=>assert.fail('照会以外の操作')
  const assigned:AssignedSales={ownerId:sales.actorId,dealId,db:{...db,
    transaction:run=>run({async query<T>(sql:string,args?:unknown[]){
      assert.match(sql,/k.payload as assignment/)
      assert.deepEqual(args,[sales.actorId,dealId])
      return {rows:[{assignment:selected,registered:true} as T]}
    }})},current:()=>live.signal,policy:pilot,planner:mockPlanner,
    evidence:forbidden,budget:forbidden,expense:forbidden,delivery:null,partnerEvidence:raw}
  const {runtime}=connectAssignedSales(bindIssuedSales(selected,()=>assigned))
  const inbox=createSalesWorkflow(runtime,identify(sales)).inbox
  const seller=()=>inbox.referralReview(dealId)
  const crm={ownerDb:accounting.ownerDb,partnerEvidence:raw}
  const direct=createCaseInbox(crm,identify(sales))
  const connect=(evidence:CampaignSales)=>bindCampaignEdition(published,s.records,
    {db,writer:identify(sales),partnerEvidence:evidence},assignment)
  assert.equal(connect({...raw,history:partnerEvidence.history} as unknown as CampaignSales),null)
  const connected=connect(raw)
  assert.ok(connected)
  const report=createCampaignCase(async()=>({...grant,source:{...source,outcome:connected.outcome}}),login)
  const credited=await seller()
  assert.ok(credited.status==='observed'&&credited.shares?.[0].stage==='paid'&&!credited.canPay)
  assert.doesNotMatch(JSON.stringify(credited),/Jpy|partnerId|receiptId|contractId/)
  assert.deepEqual(await direct.referralReview(dealId),credited)
  assert.equal((await createCaseInbox(crm,login).referralReview(dealId)).status,'hold')
  sameDisplay(await report(dealId))
  available=false
  assert.equal((await seller()).status,'hold')
  assert.deepEqual(await report(dealId),hold)
  available=true
  termsStop.abort()
  assert.equal((await direct.referralReview(dealId)).status,'hold')
  assert.equal((await seller()).status,'hold')
  assert.deepEqual(await report(dealId),hold)
  Object.assign(raw,{history:partnerEvidence.history})
  assert.equal(connected.current(),false)
  assert.equal((await seller()).status,'hold')
  t.mock.timers.reset()
  // The amount has already been reconciled. A withdrawal during the last
  // case login must still suppress it, with no second reconciliation.
  async function withdrawn(change:()=>void){
    let matched=0,logins=0
    const desk:CampaignSummarySource=async()=>({async summary(keep){
      const result=await read(dealId,keep)
      if(result.state==='matched')matched++
      return result
    }})
    const result=await caseCampaign(dealId,director.actorId,desk,async()=>{
      if(++logins===2)change()
      return login()
    })
    assert.deepEqual([matched,logins,result],[1,2,hidden])
  }
  const project=await store.resolve(director,dealId)
  assert.ok(project?.planning)
  const {reader}=project.planning
  const plan=await reader.plan(project.ownerDb,director,dealId,project.campaignId)
  assert.ok(plan)
  const permit=await reader.permit(project.ownerDb,director,plan.permitId)
  assert.ok(permit)
  await withdrawn(()=>{Object.assign(permit,{decision:'stopped'})})
  Object.assign(permit,{decision:'allowed'})
  await withdrawn(()=>{s.entries[0].expense.revision++})
  s.entries[0].expense.revision--
  await withdrawn(()=>{approval.revision++})
  approval.revision--
  // The invoice stays unchanged. A separate referral withdrawal or a
  // transferred payment record must still suppress the previous amounts.
  assert.ok(s.referral)
  const {review,payment}=s.referral
  const stopped=new AbortController()
  review.invalidated=stopped.signal
  await withdrawn(()=>stopped.abort())
  review.invalidated=new AbortController().signal
  await withdrawn(()=>{Object.assign(payment,{ownerId:id(988)})})
  payment.ownerId=sales.actorId
  await withdrawn(()=>issuedStop.abort())
  issuedStop=new AbortController()
  sameDisplay(await read(dealId))
  const issued=source.outcome.issuedCosts
  source.outcome.issuedCosts=null
  assert.deepEqual(await read(dealId),hold)
  source.outcome.issuedCosts=issued
  revoke=true
  assert.deepEqual(await read(dealId),hidden)
  assert.equal(stop.signal.aborted,true)
  s.unchanged()
})
