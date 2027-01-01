import assert from 'node:assert/strict'
import test from 'node:test'
import { createCaseInbox } from '../src/lib/growth/case-inbox'
import type { CompanyEvidenceReader } from '../src/lib/growth/company-sources'
import { account, example, id, reviewer } from './fixtures/growth'
import { exerciseNow, lead, paperCup, sales } from './fixtures/standard-cup'

// No database. The authenticated enquiry, declaration and permitted reference
// are independent synthetic records. A won deal supplies no annual spend.
test('営業の企業照会で申告・参考数量・見込みを分け、担当・許諾・原本の変更は金額を保留する',async()=>{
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
  const ownerDb:CompanyEvidenceReader['ownerDb']=async actor=>{
    if(actor!==ownerId)return null
    return {async query<T>(sql:string){
      const one=(v:unknown)=>({rows:[v as T]})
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
