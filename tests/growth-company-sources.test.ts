import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import type { CompanyEvidenceReader } from '../src/lib/growth/company-sources'
import { createCompanyAccountTask } from '../src/lib/growth/crm-account'
import { account, example, id, reviewer } from './fixtures/growth'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { paperCup, sales } from './fixtures/standard-cup'

// One synthetic #9 case. The declaration and cleared company documents
// are independent fixtures. Neither is inferred from staff-entered text.
test('G02 | 本人申告・企業資料・案件を営業本人で照合し、移管や撤回で過去の金額を出さない',async()=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const {target,evidence}=await openCrmDraft(crm)
    const profileId=id(902),{dealId,lead}=target
    const profile=await crm.save({action:'profile',company_name:account.name,title:'合成の紙カップ相談',
      source:'web',potential_yen:'13200',lead_id:lead.leadId,version:String(lead.version)},profileId)
    const recorded=await crm.one<{day:string}>(`
      select (created_at at time zone 'Asia/Tokyo')::date::text as day
        from sales_lead_events where request_id=$1`,[profileId])
    const current={...lead,version:profile.version}
    const scope={ownerId:sales.actorId,target:{...target,lead:current},
      profile:{requestId:profileId,version:profile.version,recordedOn:recorded.day}}
    const control=new AbortController()
    const provenance={updatedOn:'2020-01-10',checkedOn:recorded.day,revision:1,
      purpose:'internal-sales',stopped:false} as const
    const self={...provenance,access:'self',id:id(903),annualJpy:13200} as const
    const document=(n:number)=>({...provenance,id:id(n),access:'permitted',clearanceId:id(n+10),
      clientId:lead.clientId,corporationNumber:account.corporationNumber,
      sku:paperCup.sku,specRevision:paperCup.specRevision,unit:'個'} as const)
    const signal={...document(906),trigger:'opening'} as const
    const annual={...document(907),units:12000}
    const reference={...document(908),units:100,netJpy:2533}
    const company={identity:example.identity,product:paperCup,signal:example.signal,
      documents:{directory:[account],signal,annual,reference,cleared:structuredClone([signal,annual,reference])}}
    const session=createClient('https://company.invalid','synthetic',{accessToken:async()=>null,
      global:{fetch:async()=>assert.fail('外部アクセス禁止')}})
    let actor:string=sales.actorId
    const login=async()=>({actor,db:session})
    const sources:CompanyEvidenceReader={
      ownerDb:async()=>db,
      declaration:async()=>({scope,invalidated:control.signal,data:self}),
      company:async()=>({scope,invalidated:control.signal,data:company}),
    }
    const open=(change:Partial<CompanyEvidenceReader>={})=>createCompanyAccountTask({...sources,...change},login)(dealId)
    const result=await open()
    assert.ok(result.status==='checked')
    assert.deepEqual(result.declaration,{annualJpy:13200,source:'self',revision:1,updatedOn:provenance.updatedOn,
      recordedOn:recorded.day,checkedOn:recorded.day,purpose:provenance.purpose})
    assert.deepEqual([result.company?.signal.source,result.company?.annual?.units,result.company?.potentialJpy,
      result.annualSpendJpy,result.canContact,result.canOrder],['permitted',12000,303960,null,false,false])
    assert.doesNotMatch(JSON.stringify(result),/つばめ|20000000-|corporationNumber|contactId|@/)
    const missing=await open({declaration:async()=>null,company:async()=>null})
    assert.ok(missing.status==='checked'&&missing.declaration===null&&missing.company===null&&missing.next)
    const denied=async(change:Partial<CompanyEvidenceReader>={})=>{
      const row=await open(change)
      assert.ok(row.status==='hold'&&!('declaration' in row)&&!('company' in row))
    }
    for(const data of [{...self,annualJpy:0},{...self,updatedOn:'2020-02-30'},{...self,stopped:true}])
      await denied({declaration:async()=>({scope,invalidated:control.signal,data})})
    await denied({company:async()=>({scope:{...scope,ownerId:reviewer.actorId},invalidated:control.signal,data:company})})
    await denied({company:async()=>({scope,invalidated:control.signal,data:{...company,
      documents:{...company.documents,signal:{...signal,revision:2}}}})})
    actor=reviewer.actorId
    await denied()
    actor=sales.actorId
    await denied({company:async key=>{actor=reviewer.actorId;return sources.company(key)}})
    actor=sales.actorId
    await db.exec('begin')
    try{
      await crm.record(current,1,{...evidence,stopped:true})
      await denied()
      await crm.record(current,2,{...evidence,resume_reason:'合成の再確認'})
      await denied()
    }finally{await db.exec('rollback')}
    await db.exec('begin')
    try{
      let transferred=false
      await denied({company:async key=>{
        const moved=await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,version:String(current.version),
          owner_id:reviewer.actorId,note:'合成の担当変更'})
        transferred=moved.version===current.version+1
        return sources.company(key)
      }})
      assert.equal(transferred,true)
    }finally{await db.exec('rollback')}
    assert.deepEqual(await open(),result)
    await denied({company:async key=>{control.abort();return sources.company(key)}})
    await denied()
  }finally{await db.close()}
})
