import type { StaffScope } from '../contracts/work'
import { isPartner, referralCheck, sources, type LinkedDeal, type Source, type Term } from '../leads/lead'
import { stableRecord } from './archive'
import { assignedProjectFrom, CrmReadError, type readCrmFields } from './crm'
import { requireTool } from './engine'
import { canonicalId } from './lead'

type Row={
  marker:string; permission:string; source:Source; version:number; evidenceVersion:number
  latest:number; retired:boolean; selected:number|null; coverage:Term['coverage']|null
  lastAction:'candidate'|'cancel_candidate'|null; lastRevision:number|null
  check:LinkedDeal['referral_check']; agreed:boolean; missing:boolean; basis:boolean|null
}

// The enquiry queue can be in review because of a different project. Use
// #9's decision for this case, including its same-day first-order check.
// Cancelling a candidate clears term_revision. Only the last event on THIS
// deal distinguishes cancellation from never having assigned a revision.
const query=`
  select l.source,l.version,l.last_term as latest,l.retired,c.term_revision as selected,
         c.referral_check as "check",c.agreed,c.missing_evidence as missing,t.coverage,
         x.action as "lastAction",x.term_revision as "lastRevision",
         (t.tax_basis='excluding' and t.freight_basis='excluding') as basis,
         public.phase1_lead_growth(l.id,l.client_id,d.contact_id) as permission,
         (ev.data->>'revision')::integer as "evidenceVersion",
         jsonb_build_array(o.request_id,b.request_id,d.client_id,d.contact_id,x.request_id,
           ev.data#>>'{history,0,at}',a.id,a.seq,a.agreed_at)::text as marker
    ${assignedProjectFrom}
    join public.sales_lead_cases c on c.lead_id=l.id and c.deal_id=d.id
    cross join lateral public.phase1_lead_evidence(l.id,l.client_id,null,null) ev(data)
    left join public.order_agreements a on a.deal_id=d.id and a.status='agreed' and not c.missing_evidence
    left join lateral (
      select action,term_revision,request_id from public.sales_lead_events
       where lead_id=l.id and deal_id=d.id and action in ('candidate','cancel_candidate')
       order by version desc limit 1
    ) x on true
    left join public.sales_referral_terms t on t.lead_id=l.id and t.revision=c.term_revision
   where current_setting('transaction_isolation')='read committed'
     and not (c.archived or c.mismatched) and l.lost_reason is null
     and d.created_at between o.created_at and c.linked_at and c.linked_at<=statement_timestamp()
     and (ev.data->>'leadVersion')::integer=l.version
     and ((ev.data->>'revision')::integer=0 or
       ((ev.data#>>'{history,0,revision}')::integer=(ev.data->>'revision')::integer
        and (ev.data#>>'{history,0,at}')::timestamptz between o.created_at and statement_timestamp()))
     and (c.missing_evidence or (not c.agreed and a.id is null) or
          (c.agreed and a.seq>0 and a.agreed_at between c.linked_at and statement_timestamp()))
     and (select count(*)=l.version and max(version)=l.version
            and bool_and(isfinite(created_at) and created_at between o.created_at and statement_timestamp())
            from public.sales_lead_events where lead_id=l.id)
     and (select count(*)=l.last_term and coalesce(max(revision),0)=l.last_term
            and count(*) filter(where r.partner is distinct from l.partner or btrim(r.evidence)='')=0
            from public.sales_referral_terms r where r.lead_id=l.id)
   limit 2`

function reason(row:Row){
  if(row.missing)return '契約日時と有効な合意の件数を確認してください'
  if(row.source==='unknown'||row.source==='other')return '相談の流入元を確認してください'
  if(!isPartner(row.source))return '紹介・代行の登録なし。紹介料の有無は未確認です'
  if(row.lastAction==='cancel_candidate')return '候補は取消済みです。以前の審査は使えません'
  if(!row.latest)return '紹介・代行の条件が未登録です'
  if(row.selected===null)return row.retired?'新しい候補への適用を停止中です':'この案件の条件版が未指定です'
  if(row.check && row.check!=='verify')return referralCheck[row.check]
  if(row.basis!==true)return '税と送料の対象範囲を確認してください'
  return '案件の指定版と紹介先・配分の独立した審査記録を照合してください'
}

// A sales-only pointer. Even #9's verify (or no candidate) does not supply
// the separate ReferralReview / ReferralAuthority required by outcome.ts.
export async function readCrmReferral(db:Parameters<typeof readCrmFields>[0],actor:StaffScope,dealId:string){
  requireTool('sales','read-lead')
  const {role,actorId}=actor
  if(typeof window!=='undefined'||role!=='sales'||![actorId,dealId].every(canonicalId))
    throw new CrmReadError('mismatch')
  async function read(){
    let result
    try{result=await db.query<Row>(query,[dealId,actorId])}catch{throw new CrmReadError('unavailable')}
    const r=result.rows[0]
    if(result.rows.length!==1||!r?.marker)throw new CrmReadError('mismatch')
    if(r.permission!=='allowed'||!Number.isSafeInteger(r.evidenceVersion)||r.evidenceVersion<1)
      throw new CrmReadError('permission')
    if(!Number.isSafeInteger(r.version)||r.version<1||!Number.isSafeInteger(r.latest)||r.latest<0||
      ![r.retired,r.agreed,r.missing].every(value=>typeof value==='boolean')||
      !Object.hasOwn(sources,r.source)||(!isPartner(r.source)&&r.latest!==0)||(r.retired&&!r.latest)||
      (r.lastRevision!==null&&(!Number.isSafeInteger(r.lastRevision)||r.lastRevision<1||r.lastRevision>r.latest))||
      (r.lastAction===null)!==(r.lastRevision===null)||
      (r.lastAction!==null&&r.lastAction!=='candidate'&&r.lastAction!=='cancel_candidate')||
      (r.lastAction==='candidate'?r.lastRevision:null)!==r.selected||
      (r.selected===null?r.check!==null||r.coverage!==null:
        (!r.check||!Object.hasOwn(referralCheck,r.check)||(r.coverage!=='first'&&r.coverage!=='including_repeats')||
          (r.check==='verify'&&!r.agreed)||(r.check==='waiting'&&r.agreed))))
      throw new CrmReadError('mismatch')
    return r
  }
  const first=await read(),current=await read()
  if(stableRecord(first)!==stableRecord(current))throw new CrmReadError('mismatch')
  return {
    status:'hold',source:current.source,leadVersion:current.version,evidenceVersion:current.evidenceVersion,
    selectedRevision:current.selected,latestRevision:current.latest||null,retiredForNew:current.retired,
    cancelledRevision:current.lastAction==='cancel_candidate'?current.lastRevision:null,
    coverage:current.coverage,check:current.check,reason:reason(current),
  } as const
}
