// Server owner for the case path. Only the case ID is selected by the caller.
// The independently authenticated writer connection stays the CRM principal.
// Login, CRM permission and the grant for a medium each have a separate owner.
import type { Product } from '../contracts/catalog'
import type { StaffScope } from '../contracts/work'
import type { Evidence } from '../leads/evidence'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { bindCampaignEdition, createCampaignCase, type CampaignPublication, type CampaignSales, type KeepCampaignCheck } from './campaign-case'
import type { CampaignRecords } from './campaign-records'
import { salesClock } from './clock'
import type { CreativeApprovalReader } from './creative-approval'
import type { CreativeAssetReader } from './creative-assets'
import { createCaseCreativeHandoff, type KeepReviewCheck } from './creative-handoff'
import { connectRecoveryRoster, type CreativeRecoveryAuthority, type RecoveryRoster } from './creative-recovery'
import { AssignedClaimUnconfirmed, bindCreativeDispatch, type CreativeDispatch } from './creative-assigned'
import { CreativeCommitUnconfirmed, creativeWriter, trackCreativeSource, type CreativeSession, type RetainCreativeSources } from './creative-transaction'
import { connectCreativeCase, type CreativeHost } from './creative-storage'
import { assignedProjectFrom, CrmReadError, readCrmFields } from './crm'
import type { Transaction } from './crm-save'
import { draftJob, requireActive, type DraftAssignment } from './job-store'
import { canonicalId, type Opportunity } from './lead'
import type { SalesSource } from './sales'

type Session=typeof staffForLeads
type Current=NonNullable<Awaited<ReturnType<CreativeHost['resolve']>>>
type Source=Readonly<{
  campaign:Current['campaign'];policy:Current['policy'];event:Current['scope']['event']
  assignment:DraftAssignment;invalidated:AbortSignal
  record:Omit<Opportunity,'evidence'>;product:Product
}>

export interface AssignedCreative extends Omit<CreativeHost,'assignedClaim'|'resolve'|'resolveRecovery'|'report'|'measurement'|'accounting'> {
  records?:CampaignRecords
  publication?:CampaignPublication
  partnerEvidence?:CampaignSales|null
  assets?:CreativeAssetReader
  approval?:CreativeApprovalReader
  writer:Session
  // Independently stored selection, product and editorial use. For writes
  // pin them through commit and revoke even on a temporary withdrawal.
  current(tx:Transaction,actor:StaffScope,dealId:string,lock:boolean):Promise<Source|null>
  // No inference from the campaign roles, stop, or a previous approval.
  // A separate appointment can outlive a campaign, never its own revocation.
  recovery?:CreativeRecoveryAuthority
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
function check(test:unknown):asserts test{
  if(!test)throw new CrmReadError('mismatch')
}
async function login(identify:Session){
  const person=await identify()
  check(person&&canonicalId(person.actor))
  const row=await person.db.from('profiles').select('role').eq('id',person.actor).single()
  const role=row.data?.role
  check(!row.error&&(role==='sales'||role==='admin'))
  return Object.freeze({actorId:person.actor,role} satisfies StaffScope)
}

async function origin(tx:Transaction,actor:StaffScope,owner:StaffScope,dealId:string,c:Source,lock:boolean){
  const {assignment:a,record,campaign}=c
  draftJob(a)
  const {target,reviewerId,ownerId}=a
  const {lead,evidenceVersion}=target
  check(owner.actorId===ownerId&&owner.role==='sales'&&target.dealId===dealId&&
    (actor.role==='sales'?actor.actorId===ownerId:
      actor.role==='admin'&&[reviewerId,campaign.directorId].includes(actor.actorId))&&
    new Set([ownerId,reviewerId,campaign.directorId]).size===3&&
    record.ownerId===ownerId&&record.reviewerId===reviewerId&&same(record.ref,lead)&&
    record.evidenceVersion===evidenceVersion&&same(c.event.lead,lead)&&
    c.event.eventId!==a.requestId&&campaign.id!==a.requestId)
  if(lock){
    const pinned=await tx.query<{id:string}>('select bao_evidence.pin_sales_scope($1::jsonb) as id',[a])
    check(pinned.rows.length===1&&pinned.rows[0].id===a.requestId)
  }
  const {rows}=await tx.query<{evidence:Evidence}>(`
    select ev.data#>'{history,0,data}' as evidence
    ${assignedProjectFrom}
    join bao_spec.commands k on k.deal_id=d.id and k.action='sales.assignment'
      and k.id=$3 and k.payload=$4::jsonb and k.result->>'registeredAt' is not null
      and k.result->>'revokedAt' is null
    join public.profiles r on r.id=k.actor and r.id=$5 and r.role='admin'
    join public.profiles m on m.id=$6 and m.role='admin'
    cross join lateral public.phase1_lead_evidence(l.id,l.client_id,null,null) ev(data)
    where l.id=$7 and l.version=$8 and d.client_id=$9 and d.contact_id=$10 and o.request_id=$11
      and (ev.data->>'revision')::integer=$12 and (ev.data#>>'{history,0,revision}')::integer=$12
      and ev.data->>'decision'='allowed'
    limit 2 ${lock?'for share of k,p,r,m nowait':''}`,
    [dealId,ownerId,a.requestId,a,reviewerId,campaign.directorId,lead.leadId,lead.version,
      lead.clientId,lead.contactId,target.requestId,evidenceVersion])
  check(rows.length===1&&rows[0].evidence)
  return rows[0].evidence
}

export function connectAssignedCreative(service:AssignedCreative,dealId:string,identify:Session=staffForLeads){
  return connectOwner(service,dealId,identify)
}

function connectOwner(service:AssignedCreative,dealId:string,identify:Session,dispatch?:ReturnType<typeof bindCreativeDispatch>){
  check(typeof window==='undefined'&&canonicalId(dealId))
  const host:CreativeHost={
    db:service.db,planning:service.planning,assignedClaim:dispatch?.claim,
    get quota(){return service.quota},
    async resolveRecovery(tx,action){
      const provider=service.recovery
      check(provider&&typeof provider.pin==='function')
      const identities=async()=>{
        const writer=await login(service.writer)
        const operator=await login(identify)
        check(writer.role==='sales'&&writer.actorId!==operator.actorId)
        return Object.freeze({writer,operator,dealId,action})
      }
      const request=await identities()
      const pin=await provider.pin(tx,request)
      check(pin&&typeof pin.beforeCommit==='function'&&typeof pin.current==='function'&&
        pin.duty.dealId===dealId&&pin.duty.writerId===request.writer.actorId&&same(pin.duty.operator,request.operator))
      const {duty}=pin
      return {duty,
        beforeCommit(owner,guard){
          check(owner===tx)
          pin.beforeCommit(tx,guard)
        },
        async current(owner){
          check(owner===tx&&same(request,await identities()))
          const current=await pin.current(tx)
          check(current&&service.recovery===provider&&pin.duty===duty)
          return current
        },
      }
    },
    async resolve(tx,lock){
      const actor=await login(identify)
      const c=await service.current(tx,actor,dealId,lock)
      check(c)
      const {campaign,invalidated,policy,assignment}=c
      const {ownerId:writerId,reviewerId,target}=assignment
      const {id:campaignId}=campaign
      const {lead}=target
      trackCreativeSource(tx,{kind:'assignment',campaignId,campaignRevision:campaign.revision,dealId,
        requestId:c.event.eventId,salesRequestId:assignment.requestId,revision:c.event.revision},
      invalidated,campaign.invalidated)
      function active(){requireActive(invalidated,campaign.invalidated)}
      active()
      const owner=await login(service.writer)
      const evidence=await origin(tx,actor,owner,dealId,c,lock)
      const crm=await readCrmFields(tx,owner,target)
      const record={...c.record,evidence}
      const version=stableRecord([assignment,c.event,record,c.product,policy,crm.source])
      const clock=salesClock(tx)
      await clock.clock.read()
      const source:SalesSource={campaignId,...clock,archive:null,
        async lookup(){throw new CrmReadError('unavailable')},
        authorizationStamp(){
          active()
          check(same(record,{...c.record,evidence})&&
            stableRecord([c.assignment,c.event,record,c.product,c.policy,crm.source])===version)
          return version
        },
        async current(){
          active()
          return structuredClone({record,product:c.product})
        },
        async growth(subject,ref){
          check(same(ref,lead)&&(same(subject,owner)||
            (subject.actorId===reviewerId&&subject.role==='admin'&&same(actor,subject))))
          const current=await readCrmFields(tx,owner,target)
          check(same(current.source,crm.source))
          await clock.clock.read()
          active()
          return current.source.permission
        },
      }
      active()
      return {actor,writerId,reviewerId,policy,salesRequestId:assignment.requestId,
        scope:{campaignId,target,event:c.event,source,invalidated},
        campaign:{...campaign,original:{...campaign.original,source:{...campaign.original.source,now:clock.now}}}}
    },
  }
  const worker=connectCreativeCase(host,dispatch)
  const desk=createCaseCreativeHandoff(worker.store,identify,service.records,service.assets,service.approval)
  // Resolve the existing creative appointment before opening accounting.
  // This also covers a withdrawn statement (no source to reconcile).
  const summary=createCampaignCase(async({actor},id,{client,owner})=>{
    const {publication,approval,assets,records}=service
    if(id!==dealId||!publication)return null
    const current=await service.current(service.db,{actorId:actor,role:'admin'},dealId,false)
    if(!current)return null
    const {campaign,assignment,invalidated}=current
    if(campaign.directorId!==actor||assignment.ownerId!==owner||assignment.target.dealId!==dealId||
      assignment.target.lead.clientId!==client||assignment.reviewerId===actor||
      !canonicalId(campaign.id)||!Number.isSafeInteger(campaign.revision)||campaign.revision<1)return null
    // A CRM transfer permanently closes the original sales assignment,
    // even if the exact same person is put back before the response.
    // Check that receipt on the authenticated writer, including on hold.
    const confirm=async()=>{
      requireActive(invalidated,campaign.invalidated)
      const writer=await login(service.writer)
      await origin(service.db,{actorId:actor,role:'admin'},writer,dealId,current,false)
      requireActive(invalidated,campaign.invalidated)
    }
    await confirm()
    const grant=await publication.call(service,actor,dealId)
    if(!grant||grant.actorId!==actor||grant.dealId!==dealId||grant.campaignId!==campaign.id||
      grant.campaignRevision!==campaign.revision)return null
    const {source:issued,companyId,invalidated:withdrawn}=grant
    const signal=AbortSignal.any([invalidated,campaign.invalidated,withdrawn])
    // Use the media owner's existing records. Only the statement can
    // choose its own period, close revision and issued cost reader.
    const edition=issued&&approval&&records&&bindCampaignEdition(issued,records,service,assignment)
    const source=issued&&approval&&records&&edition?{store:worker.store,approval,assets,
      records,scope:issued.scope,outcome:edition.outcome}:null
    return {actorId:actor,dealId,companyId,invalidated:signal,confirm,get source(){
      check(service.publication===publication&&service.records===records&&service.approval===approval&&
        service.assets===assets&&grant.actorId===actor&&grant.dealId===dealId&&
        grant.campaignId===campaign.id&&grant.campaignRevision===campaign.revision&&
        grant.invalidated===withdrawn&&grant.companyId===companyId&&grant.source===issued&&
        (!source||issued&&issued.scope===source.scope&&edition?.current()))
      return source
    }}
  },identify)
  return {...worker,desk:{...desk,summary:(keep?:KeepCampaignCheck)=>summary(dealId,keep)},
    reviewDesk(keepReview?:KeepReviewCheck){
      const {recheck,decideRevision}=createCaseCreativeHandoff(worker.reviewStore(),identify,undefined,undefined,undefined,keepReview)
      return {recheck,decideRevision}
    }}
}

// Server entry. Only a case ID may come from the route. The session,
// assignments, spending records and optional recovery directory belong
// to the authenticated host. Each API call uses its writer for every SQL
// operation, including validation and the final commit decision.
export function connectCreativeService(session:CreativeSession,
  service:Omit<AssignedCreative,'db'|'recovery'>&{retain:RetainCreativeSources;dispatch?:CreativeDispatch|null},
  dealId:string,
  identify:Session=staffForLeads,roster?:RecoveryRoster){
  check(typeof service.retain==='function')
  // Explicitly missing or revoked dispatch authority may never fall back
  // to an ordinary claim. Existing isolated hosts omit this field entirely.
  const dispatch='dispatch' in service?bindCreativeDispatch(dealId,()=>service.dispatch):undefined
  const owner=connectRecoveryRoster(creativeWriter(session,service.retain.bind(service)),roster,dispatch?.match)
  const worker=connectOwner({...service,...owner,get quota(){return service.quota??null},
    get records(){return service.records},get approval(){return service.approval},get assets(){return service.assets},
    get partnerEvidence(){return service.partnerEvidence},get publication(){return service.publication}},dealId,identify,dispatch)
  if(!dispatch)return worker
  return {...worker,async produce(...args:Parameters<typeof worker.produce>){
    try{return await worker.produce(...args)}
    catch(error){
      if(error instanceof CreativeCommitUnconfirmed)throw new AssignedClaimUnconfirmed()
      throw error
    }
  }}
}
