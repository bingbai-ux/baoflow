import type { GrowthDecision } from '../contracts/work'
import { decisions } from '../leads/evidence'
import type { Phase } from '../leads/lead'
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
async function assigned({actor,db}:Staff,{lead:{leadId,clientId,version}}:CrmTarget){
  const [profile,queue]=await Promise.all([
    db.from('profiles').select('role').eq('id',actor).maybeSingle(),
    db.from('sales_lead_queue').select('owner_id,client_id,version,phase,due_on')
      .eq('id',leadId).eq('owner_id',actor).maybeSingle(),
  ])
  if(profile.error||queue.error)throw new Hold('unavailable')
  const q=queue.data
  if(profile.data?.role!=='sales'||q?.owner_id!==actor)throw new Hold('unassigned')
  if(q.version!==version)throw new Hold('stale')
  if(q.client_id!==clientId||!['deal','quote','contract','repeat'].includes(q.phase))throw new Hold('mismatch')
  const due=q.due_on
  if(due!==null&&(typeof due!=='string'||!/^\d{4}-\d\d-\d\d$/.test(due)||
    new Date(due+'T00:00:00Z').toISOString().slice(0,10)!==due))throw new Hold('unavailable')
  return {phase:q.phase as Phase,dueOn:due as string|null}
}

// Fetch only the opening, qualification and project markers. The newest row
// plus the exact count and #9's unique positive versions detect missing activity
// even when the opening is no longer on the first history page.
async function project({actor,db}:Staff,{lead:{leadId,version},dealId,requestId}:CrmTarget){
  const [lead,recent,first,bound,link]=await Promise.all([
    db.from('sales_leads').select('version,created_by,created_at,qualified_at')
      .eq('id',leadId).eq('owner_id',actor).maybeSingle(),
    db.from('sales_lead_events').select('version,owner_id',{count:'exact'})
      .eq('lead_id',leadId).order('version',{ascending:false}).limit(1),
    db.from('sales_lead_events').select('version,request_id,action,actor_id,created_at,deal_id',{count:'exact'})
      .eq('lead_id',leadId).in('action',['open','start']).order('version').limit(2),
    db.from('sales_lead_events').select('version,action,actor_id,created_at')
      .eq('lead_id',leadId).eq('deal_id',dealId).in('action',['project','link']).maybeSingle(),
    db.from('sales_lead_deals').select('linked_by,linked_at')
      .eq('lead_id',leadId).eq('deal_id',dealId).maybeSingle(),
  ])
  if([lead,recent,first,bound,link].some(r=>r.error)||recent.count==null||first.count==null)
    throw new Hold('unavailable')
  const l=lead.data, latest=recent.data?.[0], binding=bound.data, relation=link.data
  const [opening,start]=first.data??[]
  if(!l||l.version!==version||latest?.version!==version)throw new Hold('stale')
  if(recent.count!==version||latest.owner_id!==actor||first.count!==2||
    opening?.action!=='open'||opening.version!==1||opening.request_id!==requestId||
    opening.actor_id!==l.created_by||opening.created_at!==l.created_at||opening.deal_id!==null||
    start?.action!=='start'||start.deal_id!==null||!Number.isFinite(Date.parse(l.qualified_at))||
    !binding||!relation||binding.actor_id!==relation.linked_by||binding.created_at!==relation.linked_at||
    !(start.version>1&&start.version<binding.version&&binding.version<=version)||
    !(Date.parse(opening.created_at)<=Date.parse(start.created_at)&&Date.parse(start.created_at)<=Date.parse(binding.created_at)))
    throw new Hold('mismatch')
  if(binding.action==='link')throw new Hold('linked')
  if(binding.action!=='project')throw new Hold('mismatch')
  return {opened:opening.created_at,linked:binding.created_at}
}

// Server-only. A checked intake reports current CRM state, never a draft,
// job receipt or authority to contact. Revalidate atomically at a later save.
export async function readSalesIntake(target:CrmTarget,identify:typeof staffForLeads=staffForLeads){
  try{
    requireTool('sales','read-lead')
    if(typeof window!=='undefined')throw new Hold('unassigned')
    const pinned=structuredClone(target)
    const {lead:{leadId,clientId,contactId,version},requestId,dealId,evidenceVersion}=pinned
    if(![leadId,clientId,contactId,dealId,requestId].every(canonicalId)||
      !Number.isSafeInteger(version)||version<1||!Number.isSafeInteger(evidenceVersion)||evidenceVersion<0)
      throw new Hold('mismatch')
    const staff=await identify()
    if(!staff||!canonicalId(staff.actor))throw new Hold('unassigned')
    const actor=staff.actor
    const before=await assigned(staff,pinned)
    const {opened,linked}=await project(staff,pinned)
    const current=await identify()
    if(!current||current.actor!==actor)throw new Hold('unassigned')
    const {db}=current
    const [after,deal,record]=await Promise.all([
      assigned(current,pinned),
      db.from('deals').select('id').eq('id',dealId).eq('client_id',clientId).eq('contact_id',contactId)
        .gte('created_at',opened).lte('created_at',linked).maybeSingle(),
      db.from('sales_lead_cases').select('archived,mismatched,missing_evidence,linked_at')
        .eq('lead_id',leadId).eq('deal_id',dealId).maybeSingle(),
    ])
    if(before.phase!==after.phase||before.dueOn!==after.dueOn)throw new Hold('stale')
    if(deal.error||record.error)throw new Hold('unavailable')
    const c=record.data
    if(deal.data?.id!==dealId||c?.archived!==false||c.mismatched!==false||
      c.missing_evidence!==false||c.linked_at!==linked)throw new Hold('mismatch')

    const scope={p_lead_id:leadId,p_client_id:clientId}
    const result=await db.rpc('phase1_lead_growth',{...scope,p_contact_id:contactId})
    if(result.error)throw new Hold('unavailable')
    const permission=decision(result.data)
    // No evidence history needed. The summary checks the lead version again,
    // including ownership changes made during the contact-specific lookup.
    const evidence=await db.rpc('phase1_lead_evidence',{...scope,p_before:1,p_request_id:null})
    const state=evidence.data
    if(evidence.error||!Number.isSafeInteger(state?.revision)||!Number.isSafeInteger(state?.leadVersion)||
      !Array.isArray(state.contacts))throw new Hold('unavailable')
    if(state.leadVersion!==version||state.revision!==evidenceVersion)throw new Hold('stale')
    if(!state.contacts.some((contact:{id:string})=>contact.id===contactId))throw new Hold('mismatch')
    const latest=decision(state.decision)
    if((permission==='allowed'&&(!evidenceVersion||latest!=='allowed'))||
      (latest==='stopped'&&permission!=='stopped'))throw new Hold('stale')
    return {...restricted,status:'checked',permission,...after,leadVersion:version,evidenceVersion} as const
  }catch(error){
    const reason=error instanceof Hold?error.reason:'unavailable'
    return {...restricted,status:'hold',reason,permission:null} as const
  }
}
