import assert from 'node:assert/strict'
import { createCaseInbox } from '../../src/lib/growth/case-inbox'
import { createCompanyAccountTask } from '../../src/lib/growth/crm-account'
import type { CompanyEvidenceReader } from '../../src/lib/growth/company-sources'
import type { CrmTarget } from '../../src/lib/growth/crm'
import { account, example, id } from './growth'
import type { ExerciseDB } from './growth-archive'
import type { CrmCommands } from './growth-crm-save'
import { paperCup, sales } from './standard-cup'

type Login=NonNullable<Parameters<typeof createCompanyAccountTask>[1]>

// In the existing isolated #9 journey, the lead, profile and event time are
// actual SQL records. Only the declaration and cleared documents are synthetic.
export async function verifyCompanyEvidence(db:ExerciseDB,crm:CrmCommands,target:CrmTarget,identify:Login){
  const {dealId,lead}=target
  const ownerId=sales.actorId
  const ownerDb:CompanyEvidenceReader['ownerDb']=async actor=>actor===ownerId?db:null
  const empty=createCompanyAccountTask({ownerDb,declaration:async()=>null,company:async()=>null},identify)
  const missing=await empty(dealId)
  assert.ok(missing.status==='checked'&&missing.declaration===null&&missing.company===null)
  const requestId=id(902)
  const {version}=await crm.save({action:'profile',company_name:account.name,title:'合成の紙カップ相談',
    source:'web',potential_yen:'13200',lead_id:lead.leadId,version:String(lead.version)},requestId)
  assert.equal(version,lead.version+1)
  const {day}=await crm.one<{day:string}>(`select (created_at at time zone 'Asia/Tokyo')::date::text as day
    from public.sales_lead_events where request_id=$1 and lead_id=$2 and version=$3
      and actor_id=auth.uid() and action='profile'`,[requestId,lead.leadId,version])
  const scope={ownerId,target:{...target,lead:{...lead,version}},profile:{requestId,version,recordedOn:day}}
  const control=new AbortController(),invalidated=control.signal
  const provenance={updatedOn:'2020-01-10',checkedOn:day,revision:1,purpose:'internal-sales',stopped:false} as const
  const self={...provenance,access:'self',id:id(903),annualJpy:13200} as const
  const cleared=(n:number)=>({...provenance,id:id(n),access:'permitted',clearanceId:id(n+10),
    clientId:account.clientId,corporationNumber:account.corporationNumber,
    sku:paperCup.sku,specRevision:paperCup.specRevision,unit:'個'} as const)
  const signal={...cleared(906),trigger:'opening'} as const
  const annual={...cleared(907),units:12000},reference={...cleared(908),units:100,netJpy:2533}
  const documents={directory:[account],signal,annual,reference,cleared:structuredClone([signal,annual,reference])}
  const company={identity:example.identity,product:paperCup,signal:example.signal,documents}
  // The sales case, not the form, provides the current company and actor.
  const inbox=createCaseInbox({ownerDb,companyEvidence:{
    declaration:async()=>({scope,invalidated,data:self}),company:async()=>({scope,invalidated,data:company}),
  }},identify)
  // A potential entered by staff is still not a declaration by itself.
  const without=await empty(dealId)
  assert.ok(without.status==='checked'&&without.declaration===null)
  const result=await inbox.accountTask(dealId)
  assert.ok(result.status==='checked'&&'declaration' in result)
  assert.deepEqual([result.company?.reference?.units,result.company?.reference?.netJpy],[100,2533])
  assert.deepEqual(result.declaration,{annualJpy:13200,source:'self',revision:1,
    updatedOn:provenance.updatedOn,recordedOn:day,checkedOn:day,purpose:'internal-sales'})
  assert.deepEqual([result.company?.signal.source,result.company?.annual?.units,result.company?.potentialJpy,
    result.annualSpendJpy,result.canContact,result.canOrder],['permitted',12000,303960,null,false,false])
  assert.doesNotMatch(JSON.stringify(result),/つばめ|corporationNumber|contactId|@/)
  control.abort()
  const stopped=await inbox.accountTask(dealId)
  assert.ok(stopped.status==='hold'&&!('declaration' in stopped)&&!('company' in stopped))
}
