import assert from 'node:assert/strict'
import test from 'node:test'
import { createCaseInbox } from '../src/lib/growth/case-inbox'
import type { AnnualSpendReader, CompanyEvidenceReader } from '../src/lib/growth/company-sources'
import { bindIssuedSales, connectAssignedSales, type AssignedSales } from '../src/lib/growth/sales-owner'
import { createSalesWorkflow } from '../src/lib/growth/workflow'
import { account, example, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { exerciseNow, lead, paperCup, sales } from './fixtures/standard-cup'

// No database. The authenticated enquiry, declaration and permitted reference
// are independent synthetic records. A won deal supplies no annual spend.
test('営業の企業照会で申告・参考数量・見込みを分け、担当・許諾・原本の変更は金額を保留する',async t=>{
  const ownerId=sales.actorId,dealId=id(744),day='2027-01-04'
  const target={lead,dealId,requestId:id(745),evidenceVersion:1}
  const profile={requestId:id(746),version:lead.version,recordedOn:day}
  const scope={ownerId,target,profile}
  const stop=new AbortController(),invalidated=stop.signal
  const provenance={checkedOn:day,updatedOn:day,revision:1,purpose:'internal-sales',stopped:false} as const
  const declaration={...provenance,access:'self',id:id(747),annualJpy:13200} as const
  const source=(n:number)=>({...provenance,id:id(n),access:'permitted',clearanceId:id(n+10),
    clientId:lead.clientId,corporationNumber:account.corporationNumber,
    sku:paperCup.sku,specRevision:paperCup.specRevision,unit:'個'} as const)
  const signal={...source(748),trigger:'opening'} as const
  const annual={...source(749),units:12000},reference={...source(750),units:100,netJpy:2533}
  const company={identity:example.identity,product:paperCup,signal:example.signal,
    documents:{directory:[account],signal,annual,reference,cleared:structuredClone([signal,annual,reference])}}
  let logged:string=ownerId,refresh=()=>{},owner:string=ownerId,permission='allowed'
  let loads=0
  const assignment={ownerId,target,reviewerId:reviewer.actorId,requestId:id(782)}
  const ownerDb=async(actor:string)=>{
    if(actor!==ownerId)return null
    return {async query<T>(sql:string){
      const one=(v:unknown)=>({rows:[v as T]})
      if(sql.includes('k.payload as assignment'))return one({assignment,registered:true})
      if(sql.includes('jsonb_build_object'))return one(target)
      if(sql.includes('phase1_lead_growth'))return one({intakeOn:day,intakeOwner:ownerId,owner,permission,
        evidenceVersion:1,recordedAt:exerciseNow,agreed:true,agreementId:id(780),seq:1,wonOn:day})
      if(sql.includes('potential_sen'))return one({sen:1320000,permission,brand:'matched',site:false,marker:'a'.repeat(64)})
      if(sql.includes('as "recordedOn"'))return one(profile)
      if(sql.includes('clock_timestamp'))return one({at:Date.parse(exerciseNow)})
      throw Error('unexpected read')
    }}
  }
  type Login=NonNullable<Parameters<typeof createCaseInbox>[1]>
  const login:Login=async()=>({actor:logged,db:{} as NonNullable<Awaited<ReturnType<Login>>>['db']})
  type Evidence=Omit<CompanyEvidenceReader,'ownerDb'>
  const evidence:Evidence={
    async declaration(key){
      assert.deepEqual(key,scope)
      loads++
      return {scope,data:declaration,invalidated}
    },
    async company(key){
      assert.deepEqual(key,scope)
      refresh()
      return {scope,data:company,invalidated}
    },
  }
  const open=(companyEvidence:Evidence|null=evidence)=>createCaseInbox({ownerDb,companyEvidence},login).accountTask(dealId)
  const checked=await open()
  assert.ok(checked.status==='checked')
  assert.deepEqual([checked.declaration?.annualJpy,checked.company?.reference?.units,checked.company?.reference?.netJpy,
    checked.company?.potentialJpy,checked.annualSpendJpy,checked.canOrder,checked.canContact],[13200,100,2533,303960,null,false,false])
  assert.doesNotMatch(JSON.stringify(checked),/20000000-|つばめ|corporationNumber|clearanceId|contactId/)
  await t.test('担当受付で年間購入実績の利用許可と原本を照合。実績ゼロ、欠測、取消、別企業を区別',async()=>{
    const connection=await ownerDb(ownerId)
    assert.ok(connection)
    const live=new AbortController(),grant=new AbortController(),statement=new AbortController()
    const period={from:'2026-01-01',through:'2026-12-31'}
    const edition={kind:'annual-purchases',issuerId:id(783),id:id(784),revision:1,
      basisRevision:'synthetic-annual-1',clientId:account.clientId,corporationNumber:account.corporationNumber,
      period,currency:'JPY',tax:'included'} as const
    const clearance={scope:structuredClone(scope),invalidated:grant.signal,data:{edition:structuredClone(edition),
      id:id(785),revision:2,checkedOn:day,access:'permitted',purpose:'internal-sales',matching:'allowed',stopped:false}} as const
    const actual={scope:structuredClone({...scope,ownerId:ownerId as string}),invalidated:statement.signal,data:{edition:structuredClone(edition),
      complete:true as const,annualSpendJpy:88000,updatedOn:day}}
    let reads=0,missing=false,after=()=>{}
    const annualSpend:AnnualSpendReader={
      async clearance(key){assert.deepEqual(key,scope);return clearance},
      async statement(key){
        assert.deepEqual(key,scope)
        reads++
        after()
        return missing?null:actual
      },
    }
    const forbidden=async():Promise<never>=>assert.fail('企業照会のみ')
    const source:AssignedSales={
      ownerId,dealId,db:{...connection,transaction:run=>run(connection)},current:()=>live.signal,
      companyEvidence:{...evidence,annualSpend},policy:pilot,planner:mockPlanner,
      evidence:forbidden,budget:forbidden,expense:forbidden,delivery:null,
    }
    const {runtime}=connectAssignedSales(bindIssuedSales(assignment,()=>source))
    const read=()=>createSalesWorkflow(runtime,login).inbox.accountTask(dealId)
    const expect=async(value:number|null)=>{
      const result=await read()
      assert.ok(result.status==='checked'&&'annualSpend' in result)
      assert.equal(result.annualSpendJpy,value)
      assert.deepEqual(result.annualSpend,value===null?{status:'hold'}:{status:'checked',period,
        currency:'JPY',tax:'included',revision:actual.data.edition.revision,updatedOn:day,checkedOn:day})
      assert.deepEqual([result.declaration?.annualJpy,result.company?.potentialJpy,result.canOrder,result.canContact],
        [13200,303960,false,false])
      assert.doesNotMatch(JSON.stringify(result),/20000000-|つばめ|corporationNumber|issuerId|basisRevision|contactId/)
    }
    await expect(88000)
    missing=true
    await expect(null)
    missing=false
    actual.data.annualSpendJpy=0
    Object.assign(actual.data.edition,{revision:2})
    await expect(null) // new edition, previous clearance
    Object.assign(clearance.data.edition,{revision:2})
    await expect(0)
    const before=reads
    for(const changed of [{stopped:true},{matching:'unknown'},{purpose:'other'}]){
      const original={...clearance.data}
      Object.assign(clearance.data,changed)
      await expect(null)
      Object.assign(clearance.data,original)
    }
    for(const changed of [{clientId:id(789)},{corporationNumber:'0000000000002'},
      {period:{from:day,through:day}},{id:reference.id}]){
      const original={...clearance.data.edition}
      Object.assign(clearance.data.edition,changed)
      await expect(null)
      Object.assign(clearance.data.edition,original)
    }
    assert.equal(reads,before)
    for(const change of [{issuerId:id(795)},{tax:'excluded'},{basisRevision:'revised'},
      {period:{from:'2025-01-01',through:'2025-12-31'}}]){
      const original={...actual.data.edition}
      Object.assign(actual.data.edition,change)
      await expect(null)
      Object.assign(actual.data.edition,original)
    }
    actual.scope.ownerId=reviewer.actorId
    await expect(null)
    actual.scope.ownerId=ownerId
    after=()=>grant.abort()
    await expect(null)
    const stopped=reads
    await expect(null)
    assert.equal(reads,stopped)
    live.abort()
    assert.equal((await read()).status,'hold')
  })
  const deny=async(reader:Evidence|null=evidence)=>{
    const held=await open(reader)
    assert.equal(held.status,'hold')
    assert.doesNotMatch(JSON.stringify(held),/Jpy|declaration|company|13200|303960|2533/)
  }
  await deny(null)
  await deny({...evidence,declaration:async()=>null})
  await deny({...evidence,company:async()=>null})
  await deny({...evidence,company:async()=>({scope,invalidated,data:{...company,documents:{...company.documents,
    reference:{...reference,revision:2}}}})})
  await deny({...evidence,declaration:async()=>({scope:{...scope,target:{...target,
    lead:{...lead,clientId:id(781)}}},invalidated,data:declaration})})
  refresh=()=>{logged=reviewer.actorId}
  await deny()
  logged=ownerId
  refresh=()=>{owner=reviewer.actorId}
  await deny()
  owner=ownerId
  refresh=()=>{permission='stopped'}
  await deny()
  const before=loads
  await deny()
  assert.equal(loads,before)
  permission='allowed'
  refresh=()=>stop.abort()
  await deny()
  await deny()
})
