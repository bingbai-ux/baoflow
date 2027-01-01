import assert from 'node:assert/strict'
import { crmDraftReader } from '../../src/lib/growth/crm'
import { salesClock } from '../../src/lib/growth/clock'
import { AgentExercise } from '../../src/lib/growth/engine'
import { SalesFlow } from '../../src/lib/growth/sales'
import { accepted, account, alternateIdentity, id, mockPlanner, pilot, reviewer } from './growth'
import { currentEvent, currentRecord, claimDraft, isolatedJob, type ExerciseDB } from './growth-archive'
import type { growthCrmCommands } from './growth-crm'
import { sales } from './standard-cup'

export type CrmCommands=ReturnType<typeof growthCrmCommands>
export const nextFollow={owner_id:sales.actorId,due_on:'2027-01-06',next_action:'営業の資料を照合'}

// A distinct synthetic company and recipient with the original company's
// e-mail address. Only #9's own contact-key comparison can connect them.
export async function sharedRecipient(db:ExerciseDB,crm:CrmCommands,sample:Awaited<ReturnType<typeof openCrmDraft>>){
  const clientId=id(986),name='合成の別法人'
  await db.query('insert into clients(id,company_name) values ($1,$2)',[clientId,name])
  await db.query(`insert into client_contacts(client_id,name,email,is_primary)
    select $1,'別法人の窓口',email,true from client_contacts where id=$2 and client_id=$3 and email is not null`,
    [clientId,sample.target.lead.contactId,sample.target.lead.clientId])
  const opened=await crm.save({...nextFollow,action:'open',company_name:name,client_id:clientId,
    source:'sales',title:'共有する窓口の停止'})
  const contact=await crm.one<{id:string;tag:string}>(`select c->>'id' as id,c->>'tag' as tag
    from jsonb_array_elements(phase1_lead_evidence($1,$2,null,null)->'contacts') c`,
    [opened.lead_id,clientId])
  assert.notEqual(clientId,sample.target.lead.clientId)
  assert.notEqual(contact.id,sample.target.lead.contactId)
  assert.notEqual(opened.lead_id,sample.target.lead.leadId)
  return {ref:{leadId:opened.lead_id,clientId,contactId:contact.id,version:opened.version},
    evidence:{...sample.evidence,contact_id:contact.id,contact_tag:contact.tag}}
}

export async function openCrmDraft(crm:CrmCommands,validUntil?:string,second=false){
  const requestId=id(second?971:970)
  const clientId=second?id(973):account.clientId
  const identity=second?alternateIdentity(clientId):currentRecord().identity
  assert.ok(identity.state==='matched')
  const opened=await crm.save({action:'open',company_name:second?identity.registered.name:account.name,client_id:clientId,
    source:'web',title:second?'合成の別案件の相談':'合成の紙カップ相談',...nextFollow},requestId)
  const contact=await crm.one<{id:string;tag:string}>(`select c->>'id' as id,c->>'tag' as tag
    from jsonb_array_elements(phase1_lead_evidence($1,$2,null,null)->'contacts') c`,
    [opened.lead_id,clientId])
  const start=await crm.save({action:'start',lead_id:opened.lead_id,version:String(opened.version),
    ...nextFollow,note:'合成の確認'})
  const project=await crm.save({action:'project',lead_id:opened.lead_id,version:String(start.version),
    client_id:clientId,contact_id:contact.id,deal_name:'合成の紙カップ',channel:'assisted'})
  assert.ok(project.deal_id)
  const lead={leadId:opened.lead_id,clientId,contactId:contact.id,version:project.version}
  const initial=currentRecord()
  if(validUntil!==undefined)initial.guide.validUntil=validUntil
  const evidence={...initial.evidence,contact_id:contact.id,contact_tag:contact.tag}
  const evidenceVersion=await crm.record(lead,0,evidence)
  assert.equal(evidenceVersion,1)
  const target={lead,dealId:project.deal_id,requestId,evidenceVersion}
  const record={...initial,identity,evidence,evidenceVersion,ref:lead}
  const event={...currentEvent(),...(second?{eventId:id(972)}:{}),lead,sourceId:lead.leadId,revision:lead.version}

  function worker(db:ExerciseDB,now?:()=>number){
    const {source}=isolatedJob(db,record,mockPlanner,pilot,'sales')
    const reader=crmDraftReader({db,actor:sales},target,record,crm)
    const flow=new SalesFlow(new AgentExercise(pilot),{...source,...reader,...(now?{now}:salesClock(db))},mockPlanner)
    const prepare=()=>flow.prepare(event,sales)
    const review=()=>flow.review(reviewer,event.eventId,accepted)
    const handoff=()=>flow.handoff(sales,event.eventId,'sales')
    return {flow,prepare,review,handoff,archive:source.archive}
  }
  return {worker,target,evidence,event,claim:(db:ExerciseDB)=>claimDraft(db,event),
    async receipt(db:ExerciseDB){
      const {rows}=await db.query<{
        draft:unknown;assessment:unknown;original:unknown;held:boolean;handed:string|null;
        status:string;result:string;attempts:number;units:number
      }>(`select d.draft,d.assessment,v.original,h.request is not null as held,d.handed_at::text as handed,
          w.status,w.result_id as result,w.attempts,d.units
          from test_growth.drafts d join bao_jobs.work w on w.id=d.job
          left join test_growth.verdicts v on v.request=d.request
          left join test_growth.withdrawals h on h.request=d.request where d.request=$1`,[event.eventId])
      assert.equal(rows.length,1)
      return rows[0]
    },
  }
}
