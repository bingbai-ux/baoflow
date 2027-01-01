import type { GrowthDecision, NextTask } from '../contracts/work'
import { decisions } from '../leads/evidence'
import { nextLeadTask, referralCheck, type LinkedDeal, type Phase } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import type { CrmTarget } from './crm'
import { requireTool } from './engine'
import { canonicalId } from './lead'

type Staff=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Reason='unassigned'|'mismatch'|'stale'|'linked'|'unavailable'
const restricted={canContact:false,canOrder:false} as const
class Hold extends Error {
  constructor(readonly reason:Reason){super(reason)}
}
function decision(value:unknown):GrowthDecision{
  if(typeof value!=='string'||!Object.hasOwn(decisions,value))throw new Hold('unavailable')
  return value as GrowthDecision
}

// The #9 staff grant includes administrators and other salespeople. Narrow it to
// the current salesperson before looking up activity or the scope of consent.
async function assigned({actor,db}:Staff,leadId:string,clientId:string,expected?:number){
  const [profile,queue]=await Promise.all([
    db.from('profiles').select('role').eq('id',actor).maybeSingle(),
    db.from('sales_lead_queue').select('owner_id,client_id,version,phase,due_on')
      .eq('id',leadId).eq('owner_id',actor).maybeSingle(),
  ])
  if(profile.error||queue.error)throw new Hold('unavailable')
  const q=queue.data
  if(profile.data?.role!=='sales'||q?.owner_id!==actor)throw new Hold('unassigned')
  if(!Number.isSafeInteger(q.version)||q.version<1)throw new Hold('unavailable')
  if(expected!==undefined&&q.version!==expected)throw new Hold('stale')
  if(q.client_id!==clientId||!['deal','quote','contract','repeat'].includes(q.phase))throw new Hold('mismatch')
  const due=q.due_on
  if(due!==null&&(typeof due!=='string'||!/^\d{4}-\d\d-\d\d$/.test(due)||
    new Date(due+'T00:00:00Z').toISOString().slice(0,10)!==due))throw new Hold('unavailable')
  return {phase:q.phase as Phase,dueOn:due as string|null,leadVersion:q.version as number}
}

// Fetch only the opening, qualification and project markers. The newest row
// plus the exact count and #9's unique positive versions detect missing activity
// even when the opening is no longer on the first history page.
async function project({actor,db}:Staff,leadId:string,dealId:string,version:number,
  relation:{linked_by:string;linked_at:string},requestId?:string){
  const [lead,recent,first,bound]=await Promise.all([
    db.from('sales_leads').select('version,created_by,created_at,qualified_at')
      .eq('id',leadId).eq('owner_id',actor).maybeSingle(),
    db.from('sales_lead_events').select('version,owner_id',{count:'exact'})
      .eq('lead_id',leadId).order('version',{ascending:false}).limit(1),
    db.from('sales_lead_events').select('version,request_id,action,actor_id,created_at,deal_id',{count:'exact'})
      .eq('lead_id',leadId).in('action',['open','start']).order('version').limit(2),
    db.from('sales_lead_events').select('version,action,actor_id,created_at')
      .eq('lead_id',leadId).eq('deal_id',dealId).in('action',['project','link']).maybeSingle(),
  ])
  if([lead,recent,first,bound].some(r=>r.error)||recent.count==null||first.count==null)
    throw new Hold('unavailable')
  const l=lead.data, latest=recent.data?.[0], binding=bound.data
  const [opening,start]=first.data??[]
  if(!l||l.version!==version||latest?.version!==version)throw new Hold('stale')
  if(recent.count!==version||latest.owner_id!==actor||first.count!==2||
    opening?.action!=='open'||opening.version!==1||!canonicalId(opening.request_id)||
    (requestId!==undefined&&opening.request_id!==requestId)||
    opening.actor_id!==l.created_by||opening.created_at!==l.created_at||opening.deal_id!==null||
    start?.action!=='start'||start.deal_id!==null||!Number.isFinite(Date.parse(l.qualified_at))||
    !binding||binding.actor_id!==relation.linked_by||binding.created_at!==relation.linked_at||
    !(start.version>1&&start.version<binding.version&&binding.version<=version)||
    !(Date.parse(opening.created_at)<=Date.parse(start.created_at)&&Date.parse(start.created_at)<=Date.parse(binding.created_at)))
    throw new Hold('mismatch')
  if(binding.action==='link')throw new Hold('linked')
  if(binding.action!=='project')throw new Hold('mismatch')
  return {opened:opening.created_at,linked:binding.created_at}
}

// Server-only. A checked intake reports current CRM state, never a draft,
// job receipt or authority to contact. Revalidate atomically at a later save.
export async function readSalesIntake(target:CrmTarget|string,identify:typeof staffForLeads=staffForLeads){
  return (await inspect(target,identify)).intake
}

type Task=Readonly<(Pick<NextTask,'action'>&{reason:null})|(Pick<NextTask,'reason'>&{action:null})>
const reasons={
  unassigned:'担当を確認できません',mismatch:'案件と相談の照合が必要です',
  stale:'照会中に記録が変わりました',linked:'後から関連付けた案件です',unavailable:'受付を取得できません',
} satisfies Record<Reason,string>

function withheld(reason:Reason){
  return {
    intake:{...restricted,status:'hold',reason,permission:null},
    projectPhase:null,referral:null,next:{action:null,reason:reasons[reason]},
  } as const
}

// One staff view, one permission check. The case phase and any referral
// marker belong to this deal, not to the entire enquiry. A marker is only
// a pointer for review, never proof of a partner, a fee or an entitlement.
export async function readSalesBrief(dealId:string,identify:typeof staffForLeads=staffForLeads){
  if(!canonicalId(dealId))return withheld('mismatch')
  return inspect(dealId,identify)
}

export async function readSalesTask(dealId:string,identify:typeof staffForLeads=staffForLeads):Promise<Task>{
  return (await readSalesBrief(dealId,identify)).next
}

async function inspect(target:CrmTarget|string,identify:typeof staffForLeads){
  try{
    requireTool('sales','read-lead')
    if(typeof window!=='undefined')throw new Hold('unassigned')
    // A server with a pinned draft can require its complete original target.
    // The salesperson's case view needs only the deal ID, never a client-supplied target.
    const pinned=typeof target==='string'?null:structuredClone(target)
    const dealId=typeof target==='string'?target:target.dealId
    if(!canonicalId(dealId)||(pinned&&(
      ![pinned.lead.leadId,pinned.lead.clientId,pinned.lead.contactId,pinned.requestId].every(canonicalId)||
      !Number.isSafeInteger(pinned.lead.version)||pinned.lead.version<1||
      !Number.isSafeInteger(pinned.evidenceVersion)||pinned.evidenceVersion<0)))throw new Hold('mismatch')
    const staff=await identify()
    if(!staff||!canonicalId(staff.actor))throw new Hold('unassigned')
    const actor=staff.actor
    const [link,origin]=await Promise.all([
      staff.db.from('sales_lead_deals').select('lead_id,linked_by,linked_at').eq('deal_id',dealId).maybeSingle(),
      pinned?null:staff.db.from('deals').select('client_id,contact_id').eq('id',dealId)
        .eq('sales_user_id',actor).maybeSingle(),
    ])
    if(link.error||origin?.error)throw new Hold('unavailable')
    if(!pinned&&!origin?.data)throw new Hold('unassigned')
    const leadId=link.data?.lead_id
    const clientId=pinned?pinned.lead.clientId:origin?.data?.client_id
    const contactId=pinned?pinned.lead.contactId:origin?.data?.contact_id
    if(!link.data||![leadId,clientId,contactId].every(canonicalId)||
      (pinned&&leadId!==pinned.lead.leadId))throw new Hold('mismatch')
    const before=await assigned(staff,leadId,clientId,pinned?.lead.version)
    const {leadVersion:version}=before
    const {opened,linked}=await project(staff,leadId,dealId,version,link.data,pinned?.requestId)
    const current=await identify()
    if(!current||current.actor!==actor)throw new Hold('unassigned')
    const {db}=current
    const readCase=()=>db.from('sales_lead_cases')
      .select('archived,mismatched,missing_evidence,linked_at,quoted,agreed,term_revision,referral_check')
      .eq('lead_id',leadId).eq('deal_id',dealId).maybeSingle()
    const readDeal=()=>db.from('deals').select('id,sales_user_id').eq('id',dealId)
      .eq('client_id',clientId).eq('contact_id',contactId).gte('created_at',opened).lte('created_at',linked).maybeSingle()
    const [after,deal,record]=await Promise.all([
      assigned(current,leadId,clientId,version),readDeal(),
      readCase(),
    ])
    if(before.phase!==after.phase||before.dueOn!==after.dueOn)throw new Hold('stale')
    if(deal.error||record.error)throw new Hold('unavailable')
    const c=record.data
    if(deal.data?.id!==dealId||c?.archived!==false||c.mismatched!==false||
      c.missing_evidence!==false||c.linked_at!==linked)throw new Hold('mismatch')
    if(deal.data.sales_user_id!==actor)throw new Hold('unassigned')
    // The queue aggregates the entire enquiry. A sibling's quote or agreement
    // cannot determine the next task for this particular deal.
    if(typeof c.quoted!=='boolean'||typeof c.agreed!=='boolean')throw new Hold('unavailable')
    if((c.quoted&&after.phase==='deal')||(c.agreed&&after.phase!=='contract'&&after.phase!=='repeat'))
      throw new Hold('stale')
    const projectPhase: 'contract'|'quote'|'deal'=c.agreed?'contract':c.quoted?'quote':'deal'
    const {term_revision:term,referral_check:check}=c as Pick<LinkedDeal,'term_revision'|'referral_check'>
    if((term===null)!==(check===null)||
      (term!==null&&(!Number.isSafeInteger(term)||term<1))||
      (check!==null&&(!Object.hasOwn(referralCheck,check)||check!==(c.agreed?'verify':'waiting'))))
      throw new Hold('mismatch')

    const scope={p_lead_id:leadId,p_client_id:clientId}
    // Consent can move to a different contact without changing the lead or
    // the summary label. Compare revisions around the contact-specific read.
    async function consent(){
      const evidence=await db.rpc('phase1_lead_evidence',{...scope,p_before:1,p_request_id:null})
      const state=evidence.data
      if(evidence.error||!Number.isSafeInteger(state?.revision)||state.revision<0||
        !Number.isSafeInteger(state?.leadVersion)||!Array.isArray(state.contacts))throw new Hold('unavailable')
      if(state.leadVersion!==version)throw new Hold('stale')
      if(!state.contacts.some((contact:{id:string})=>contact.id===contactId))throw new Hold('mismatch')
      return {revision:state.revision as number,latest:decision(state.decision)}
    }
    const evidenceVersion=pinned?pinned.evidenceVersion:(await consent()).revision
    const result=await db.rpc('phase1_lead_growth',{...scope,p_contact_id:contactId})
    if(result.error)throw new Hold('unavailable')
    const permission=decision(result.data)
    const [{revision,latest},confirmed,entry,final]=await Promise.all([
      consent(),readDeal(),readCase(),assigned(current,leadId,clientId,version),
    ])
    if(revision!==evidenceVersion)throw new Hold('stale')
    if(confirmed.error||entry.error)throw new Hold('unavailable')
    if(confirmed.data?.id!==dealId)throw new Hold('mismatch')
    if(confirmed.data.sales_user_id!==actor)throw new Hold('unassigned')
    if((permission==='allowed'&&(!evidenceVersion||latest!=='allowed'))||
      (latest==='stopped'&&permission!=='stopped'))throw new Hold('stale')
    // Quoting and archiving can change the next task without appending
    // either a lead event or a new permission record.
    const last=entry.data
    if(!last||last.archived!==c.archived||last.mismatched!==c.mismatched||
      last.missing_evidence!==c.missing_evidence||last.linked_at!==c.linked_at||
      last.quoted!==c.quoted||last.agreed!==c.agreed||last.term_revision!==term||last.referral_check!==check||
      final.phase!==after.phase||final.dueOn!==after.dueOn)throw new Hold('stale')
    const intake={...restricted,status:'checked',permission,...after,evidenceVersion} as const
    if(permission!=='allowed')
      return {intake,projectPhase:null,referral:null,next:{action:null,reason:decisions[permission]}} as const
    // The follow-up date and private instruction are set together. Do not
    // request the instruction or infer a permission to contact the customer.
    const action=after.dueOn===null?nextLeadTask({phase:projectPhase,next_action:null}):'相談に記録した次の対応を確認'
    const referral=term===null?null:{revision:term,check}
    return {intake,projectPhase,referral,next:{action,reason:null}} as const
  }catch(error){
    return withheld(error instanceof Hold?error.reason:'unavailable')
  }
}
