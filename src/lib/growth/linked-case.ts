import type { StaffScope } from '../contracts/work'
import { CrmReadError, type CrmTarget, type readCrmFields } from './crm'
import { requireTool } from './engine'
import { canonicalId } from './lead'

export type LinkedTarget=CrmTarget & Readonly<{linkRequestId:string;linkVersion:number}>
type Reader=Parameters<typeof readCrmFields>[0]
type Match={marker:string;permission:string}

// Only metadata is needed. Neither the command body (not granted to staff)
// nor the CRM history leaves PostgreSQL. An existing deal can predate intake.
const query=`
  select jsonb_build_array(o.actor_id,o.owner_id,o.created_at,b.actor_id,b.owner_id,b.created_at,
           l.qualified_at,q.updated_at,d.created_at,a.id,a.seq,a.agreed_at,ev.data#>>'{history,0,at}')::text as marker,
         public.phase1_lead_growth(l.id,l.client_id,d.contact_id) as permission
    from public.sales_leads l
    join public.sales_lead_queue q on q.id=l.id
    join public.profiles p on p.id=l.owner_id and p.id=auth.uid() and p.id=$1 and p.role::text=$2
    join public.sales_lead_events o on o.lead_id=l.id and o.action='open' and o.version=1
      and o.request_id=$3 and o.actor_id=l.created_by and o.created_at=l.created_at and o.deal_id is null
    join public.sales_lead_deals ld on ld.lead_id=l.id and ld.deal_id=$4
    join public.sales_lead_cases c on c.lead_id=l.id and c.deal_id=ld.deal_id
    join public.deals d on d.id=ld.deal_id and d.client_id=l.client_id and d.contact_id=$5
    join public.client_contacts recipient on recipient.id=d.contact_id and recipient.client_id=l.client_id
    join public.sales_lead_events b on b.lead_id=l.id and b.deal_id=d.id and b.action='link'
      and b.request_id=$10 and b.version=$11 and b.actor_id=ld.linked_by and b.created_at=ld.linked_at
    join public.sales_lead_events last_event on last_event.lead_id=l.id and last_event.version=l.version
      and last_event.owner_id=l.owner_id
    cross join lateral (
      select count(*) as n,max(version) as latest,
        count(*) filter(where action='open') as openings,
        count(*) filter(where action='start') as starts,
        count(*) filter(where deal_id=d.id and action in ('project','link')) as bindings,
        bool_and(isfinite(created_at) and created_at between o.created_at and l.updated_at
          and (version=1 or created_at>=prev_at)
          and (action<>'start' or (version<b.version and created_at<=l.qualified_at))
          and (action in ('open','start','follow','reopen') or owner_id=prev_owner)) as consistent
      from (select version,action,deal_id,created_at,owner_id,
              lag(created_at) over w as prev_at,lag(owner_id) over w as prev_owner
              from public.sales_lead_events where lead_id=l.id window w as (order by version)) events
    ) history
    cross join lateral public.phase1_lead_evidence(l.id,l.client_id,null,null) ev(data)
    left join public.order_agreements a on a.deal_id=d.id and a.status='agreed'
   where l.id=$6 and l.client_id=$7 and l.version=$8 and q.phase in ('deal','quote','contract','repeat')
     and history.n=l.version and history.latest=l.version and history.consistent
     and history.openings=1 and history.starts=1 and history.bindings=1
     and isfinite(l.qualified_at) and l.qualified_at between l.created_at and l.updated_at
     and not(c.archived or c.mismatched or c.missing_evidence)
     and isfinite(l.updated_at) and l.updated_at<=statement_timestamp()
     and isfinite(d.created_at) and d.created_at<=ld.linked_at
     and ((not c.agreed and a.id is null) or (c.agreed and a.id is not null and a.seq>0
       and isfinite(a.agreed_at) and a.agreed_at between d.created_at and statement_timestamp()))
     and (ev.data->>'leadVersion')::integer=l.version and (ev.data->>'revision')::integer=$9
     and (ev.data#>>'{history,0,revision}')::integer=$9
     and (ev.data#>>'{history,0,at}')::timestamptz between o.created_at and statement_timestamp()
     and current_setting('transaction_isolation')='read committed'`

// Authenticated staff connection, expected identifiers from the server.
// No new-project attribution, permission grant or draft can be derived here.
export async function readLinkedCase(db:Reader,actor:StaffScope,target:LinkedTarget){
  requireTool('sales','read-lead')
  const {actorId,role}=actor
  const {requestId,dealId,linkRequestId,linkVersion,evidenceVersion,lead}=target
  const {leadId,clientId,contactId,version}=lead
  if(![actorId,requestId,dealId,contactId,leadId,clientId,linkRequestId].every(canonicalId)||
    ![version,linkVersion,evidenceVersion].every(Number.isSafeInteger)||linkRequestId===requestId||
    linkVersion<=1||linkVersion>version||evidenceVersion<1||!['sales','admin'].includes(role))
    throw new CrmReadError('mismatch')

  async function read(){
    let result
    try{
      result=await db.query<Match>(query,[actorId,role,requestId,dealId,contactId,leadId,clientId,
        version,evidenceVersion,linkRequestId,linkVersion])
    }catch{throw new CrmReadError('unavailable')}
    const row=result.rows[0]
    if(result.rows.length!==1||typeof row?.marker!=='string'||!row.marker)throw new CrmReadError('mismatch')
    if(row.permission!=='allowed')throw new CrmReadError('permission')
    return row.marker
  }

  // A second READ COMMITTED snapshot catches changes while the first is
  // being returned. This read-only result never authorizes a later write.
  const initial=await read()
  if(await read()!==initial)throw new CrmReadError('mismatch')
  return {kind:'link',status:'hold',leadVersion:version,linkVersion,
    canContact:false,canOrder:false,wonOn:null,referral:null} as const
}
