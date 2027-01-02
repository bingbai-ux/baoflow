import type { PartnerScope, StaffScope } from '../contracts/work'
import { isPartner, referralCheck, sources, type LinkedDeal, type Source, type Term } from '../leads/lead'
import { stableRecord } from './archive'
import { assignedProjectFrom, CrmReadError, type readCrmFields } from './crm'
import { requireTool } from './engine'
import { canonicalId } from './lead'
import { partnerShare, projectOutcome, ReferralAuthority, type Outcome } from './outcome'

type Proof=Pick<Outcome,'referralReview'|'referralAuthority'>
type Reader=Parameters<typeof readCrmFields>[0]

type Row={
  marker:string; permission:string; source:Source; version:number; evidenceVersion:number
  latest:number; retired:boolean; selected:number|null; coverage:Term['coverage']|null
  lastAction:'candidate'|'cancel_candidate'|null; lastRevision:number|null
  check:LinkedDeal['referral_check']; agreed:boolean; missing:boolean; basis:boolean|null
  termAuthor?:string; candidateAuthor?:string; candidateId?:string
  attribution?:{leadId:string;clientId:string;contactId:string;agreementId:string;seq:number
    wonOn:string;term:Term|null;latestHash:string|null}
}

// The enquiry queue can be in review because of a different project. Use
// #9's decision for this case, including its same-day first-order check.
// Cancelling a candidate clears term_revision. Only the last event on THIS
// deal distinguishes cancellation from never having assigned a revision.
const query=(compare:boolean,allocation:boolean,checkReviewer:boolean)=>`
  select l.source,l.version,l.last_term as latest,l.retired,c.term_revision as selected,
         c.referral_check as "check",c.agreed,c.missing_evidence as missing,t.coverage,
         x.action as "lastAction",x.term_revision as "lastRevision",
         (t.tax_basis='excluding' and t.freight_basis='excluding') as basis,
         ${checkReviewer?`exists(select 1 from public.profiles approver
           where approver.id=$3 and approver.role='admin') as "reviewerActive",`:''}
         public.phase1_lead_growth(l.id,l.client_id,d.contact_id) as permission,
         (ev.data->>'revision')::integer as "evidenceVersion",
         jsonb_build_array(o.request_id,b.request_id,d.client_id,d.contact_id,x.request_id,
           ev.data#>>'{history,0,at}',a.id,a.seq,a.agreed_at)::text as marker
         ${allocation?',t.created_by as "termAuthor",x.actor_id as "candidateAuthor",x.request_id as "candidateId"':''}
         ${compare?`,jsonb_build_object(
           'leadId',l.id,'clientId',d.client_id,'contactId',d.contact_id,
           'agreementId',a.id,'seq',a.seq,'wonOn',(a.agreed_at at time zone 'Asia/Tokyo')::date,
           'term',to_jsonb(t)-'lead_id'-'created_by',
           'latestHash',(select encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex')
             from public.sales_referral_terms r where r.lead_id=l.id and r.revision=l.last_term)
         ) as attribution`:''}
    ${assignedProjectFrom}
    join public.sales_lead_cases c on c.lead_id=l.id and c.deal_id=d.id
    cross join lateral public.phase1_lead_evidence(l.id,l.client_id,null,null) ev(data)
    left join public.order_agreements a on a.deal_id=d.id and a.status='agreed' and not c.missing_evidence
    left join lateral (
      select action,term_revision,request_id,owner_id,version${allocation?',actor_id':''},
             lead(action) over w as prior_action,lead(term_revision) over w as prior_revision
        from public.sales_lead_events
       where lead_id=l.id and deal_id=d.id and action in ('candidate','cancel_candidate')
       window w as (order by version desc)
       order by version desc limit 1
    ) x on true
    left join public.sales_referral_terms t on t.lead_id=l.id and t.revision=c.term_revision
   where current_setting('transaction_isolation')='read committed'
     and not (c.archived or c.mismatched) and l.lost_reason is null
     and (x.action is null or (x.owner_id=p.id and x.version>b.version
       and ((x.action='candidate' and (x.prior_action is null or x.prior_action='cancel_candidate'))
         or (x.action='cancel_candidate' and x.prior_action='candidate' and x.prior_revision=x.term_revision))
       and not exists(select 1 from public.sales_lead_events moved
         where moved.lead_id=l.id and moved.version>x.version and moved.owner_id<>p.id)))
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

async function readSource(db:Reader,actor:StaffScope,dealId:string,source?:Proof|null|(()=>Proof|null),
  refresh?:()=>Promise<Reader>,splitReviewer?:string){
  requireTool('sales','read-lead')
  const {role,actorId}=actor
  if(typeof window!=='undefined'||role!=='sales'||![actorId,dealId].every(canonicalId))
    throw new CrmReadError('mismatch')
  const pin=(proof?:Proof|null)=>({proof,authority:proof?.referralAuthority,review:proof?.referralReview})
  const supplied=pin(typeof source==='function'?null:source)
  const allocation=typeof source==='function'||!!splitReviewer
  const compare=allocation||(supplied.authority instanceof ReferralAuthority&&supplied.review?.kind==='allocated')
  async function read(connection:Reader,reviewerId?:string){
    const sql=query(compare,allocation,!!reviewerId)
    let result
    try{
      result=await connection.query<Row & {reviewerActive?:boolean}>(sql,
        reviewerId?[dealId,actorId,reviewerId]:[dealId,actorId])
    }catch{throw new CrmReadError('unavailable')}
    const r=result.rows[0]
    if(result.rows.length!==1||!r?.marker||actor.role!==role||actor.actorId!==actorId)
      throw new CrmReadError('mismatch')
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
  // Check the authenticated owner and CRM permission before consulting
  // a staff-side allocation reader. Keep the supplied proof pinned.
  const initialRow=await read(db)
  const before=stableRecord(initialRow)
  const {proof,authority,review}=typeof source==='function'
    ?pin(initialRow.check==='verify'&&initialRow.basis===true?source():null):supplied
  function confirmed(){
    if(!(authority instanceof ReferralAuthority)||!review)return false
    try{return authority.matchesReview(review)&&authority===proof?.referralAuthority&&review===proof.referralReview}
    catch{throw new CrmReadError('unavailable')}
  }
  const initial=confirmed()
  // Only query the selected reviewer on the owner's connection after the
  // independent evidence passed. Never take the directory role from that evidence.
  const reviewerId=splitReviewer??(allocation&&initial&&review?.kind==='allocated'?review.reviewerId:undefined)
  const {reviewerActive,...current}=await read(refresh?await refresh():db,reviewerId)
  if(before!==stableRecord(current))throw new CrmReadError('mismatch')
  const eligible=!allocation||(!!reviewerId&&reviewerActive===true)
  return {current,reviewerActive:reviewerActive===true,review:initial&&eligible&&confirmed()?structuredClone(review):null}
}

// A sales-only pointer. Even #9's verify (or no candidate) does not supply
// the separate ReferralReview / ReferralAuthority required by outcome.ts.
export async function readCrmReferral(db:Reader,actor:StaffScope,dealId:string,refresh?:()=>Promise<Reader>){
  const {current}=await readSource(db,actor,dealId,undefined,refresh)
  return {
    status:'hold',source:current.source,leadVersion:current.version,evidenceVersion:current.evidenceVersion,
    selectedRevision:current.selected,latestRevision:current.latest||null,retiredForNew:current.retired,
    cancelledRevision:current.lastAction==='cancel_candidate'?current.lastRevision:null,
    coverage:current.coverage,check:current.check,reason:reason(current),
  } as const
}

// Snapshot the *entire* consultation on both sides of the existing per-case
// checks. A later sibling read may overlap a cancellation of an earlier one.
// No caller-supplied list, fallback to a subset, or inference from the newest
// lead term. Do not expose any records until the last owner check succeeds.
type Member={dealId:string;count:number;version:number;evidence:number;permission:string;
  selected:number|null;check:Row['check'];marker:string}
const members=`
  select d.id as "dealId",q.case_count::integer as count,q.version,
         (ev.data->>'revision')::integer as evidence,
         public.phase1_lead_growth(q.id,q.client_id,d.contact_id) as permission,
         c.term_revision as selected,c.referral_check as "check",
         jsonb_build_array(q.client_id,d.contact_id,c.linked_at,c.agreed,c.missing_evidence)::text as marker
    from public.sales_lead_queue q
    join public.profiles p on p.id=q.owner_id and p.id=auth.uid() and p.role='sales'
    join public.sales_lead_cases c on c.lead_id=q.id and not (c.archived or c.mismatched)
    join public.deals d on d.id=c.deal_id and d.sales_user_id=p.id and d.client_id=q.client_id
    cross join lateral public.phase1_lead_evidence(q.id,q.client_id,1,null) ev(data)
   where q.id=$1 and p.id=$2 and current_setting('transaction_isolation')='read committed'
     and (ev.data->>'leadVersion')::integer=q.version
   order by d.id`

export async function readCrmReferralCases(db:Reader,actor:StaffScope,leadId:string,refresh?:()=>Promise<Reader>){
  requireTool('sales','read-lead')
  const {actorId}=actor
  if(typeof window!=='undefined'||actor.role!=='sales'||![actorId,leadId].every(canonicalId))
    throw new CrmReadError('mismatch')
  async function roster(connection:Reader){
    let result
    try{result=await connection.query<Member>(members,[leadId,actorId])}
    catch{throw new CrmReadError('unavailable')}
    const {rows}=result
    if(actor.role!=='sales'||actor.actorId!==actorId||!rows.length||
      new Set(rows.map(r=>r.dealId)).size!==rows.length||rows.some(r=>!canonicalId(r.dealId)||!r.marker||
        r.count!==rows.length||r.version!==rows[0].version||r.evidence!==rows[0].evidence))
      throw new CrmReadError('mismatch')
    if(rows.some(r=>r.permission!=='allowed'))throw new CrmReadError('permission')
    return rows
  }
  const cases=await roster(db)
  const stamp=stableRecord(cases)
  const tasks=[]
  for(const member of cases){
    const item=await readCrmReferral(db,actor,member.dealId)
    if(member.version!==item.leadVersion||member.evidence!==item.evidenceVersion||
      member.selected!==item.selectedRevision||member.check!==item.check)throw new CrmReadError('mismatch')
    tasks.push({dealId:member.dealId,item})
  }
  if(stableRecord(await roster(refresh?await refresh():db))!==stamp||stableRecord(cases)!==stamp)
    throw new CrmReadError('mismatch')
  return tasks
}

// A server comparison, never an Outcome, a partner identity or a payment
// decision. #9 binds a single provisional term, not an allocation split.
export async function compareCrmReferral(db:Reader,actor:StaffScope,dealId:string,proof:Proof|null){
  const {current,review}=await readSource(db,actor,dealId,proof)
  return compareTerms(dealId,current,review)
}

function compareTerms(dealId:string,r:Row,review:Proof['referralReview']|null){
  const held=(comparison:'cancelled'|'unknown'|'different'|'matched')=>
    ({status:'hold',terms:comparison,canContact:false,canOrder:false,canPay:false} as const)
  if(r.lastAction==='cancel_candidate')return held('cancelled')
  const a=r.attribution
  if(!isPartner(r.source)||r.selected===null||r.missing||!r.agreed||!a?.term||!a.latestHash||
     review?.kind!=='allocated'||!Array.isArray(review.entries)||review.entries.length!==1)return held('unknown')
  const entry=review.entries[0]
  if(!entry?.term||![review.evidenceId,entry.partnerId,entry.actorId,entry.contractId,entry.confirmationId,
     a.leadId,a.clientId,a.contactId,a.agreementId].every(canonicalId)||
     new Set([review.evidenceId,entry.contractId,entry.confirmationId]).size!==3||
     ![entry.eligibleJpy,review.returnedNetJpy,review.freightNetJpy].every(n=>Number.isSafeInteger(n)&&n>=0)||
     !Number.isSafeInteger(a.seq)||a.seq<1||typeof review.first!=='boolean')return held('unknown')
  return held(sameTerm(dealId,r,review,entry.term)?'matched':'different')
}

function sameTerm(dealId:string,r:Row,review:Pick<Outcome,'ref'|'lead'|'wonOn'|'first'>,term:Term){
  const {ref,lead}=review,a=r.attribution
  return !!a?.term && !!a.latestHash && isPartner(r.source) && r.agreed && !r.missing &&
    r.check==='verify' && r.basis===true && r.selected===a.term.revision &&
    ref?.dealId===dealId&&ref.clientId===a.clientId&&ref.agreementId===a.agreementId&&ref.seq===a.seq&&
    lead?.leadId===a.leadId&&lead.version===r.version&&lead.clientId===a.clientId&&lead.contactId===a.contactId&&
    review.wonOn===a.wonOn&&(r.coverage!=='first'||review.first)&&stableRecord(term)===stableRecord(a.term)
}

// A blank candidate is only a consistency check. It cannot establish an
// exclusion. Reuse the owner-bound read and the separate reviewer directory
// check, including the latest cancellation even when both columns are null.
export async function checkCrmReferralExclusion(db:Reader,actor:StaffScope,facts:Outcome,
  evidenceVersion:number,reviewerId:string){
  if(!canonicalId(reviewerId)||reviewerId===actor.actorId)return false
  const {ref,lead,wonOn}=facts
  const {current:r,reviewerActive}=await readSource(db,actor,ref.dealId,undefined,undefined,reviewerId)
  const a=r.attribution
  return reviewerActive&&r.lastAction===null&&r.selected===null&&r.check===null&&r.agreed&&!r.missing&&
    r.evidenceVersion===evidenceVersion&&r.version===lead.version&&a?.leadId===lead.leadId&&
    a.contactId===lead.contactId&&a.clientId===ref.clientId&&a.agreementId===ref.agreementId&&
    a.seq===ref.seq&&a.wonOn===wonOn&&a.term===null
}

// Only the selected CRM contract is anchored here. A re-registration of
// identical terms has a different candidate event and must be reviewed anew.
export async function checkCrmPartnerTerm(db:Reader,actor:StaffScope,facts:Outcome,term:Term,
  candidateId:string,reviewerId:string,termAuthor:string,evidenceVersion:number){
  if(!canonicalId(reviewerId)||reviewerId===actor.actorId||!canonicalId(candidateId))return false
  const {current,reviewerActive}=await readSource(db,actor,facts.ref.dealId,undefined,undefined,reviewerId)
  return reviewerActive && current.evidenceVersion===evidenceVersion &&
    current.lastAction==='candidate' && current.candidateId===candidateId &&
    current.termAuthor===termAuthor &&
    [current.termAuthor,current.candidateAuthor].every(id=>id&&canonicalId(id)&&id!==reviewerId) &&
    sameTerm(facts.ref.dealId,current,facts,term)
}

// Internal scope check only. The server supplies the current partner login
// separately from the salesperson's connection. Never hand a projection,
// amount, customer or another partner's cancellation to the caller.
type Assignment=Readonly<{recipient:PartnerScope;facts:Outcome;original?:Outcome['order']}>
export async function readCrmAllocation(db:Reader,actor:StaffScope,dealId:string,read:()=>Assignment|null){
  const actorId=actor.actorId
  const observed:{first?:Assignment;stamp?:string;authority?:ReferralAuthority}={}
  const load=()=>{
    try{return read()}catch{throw new CrmReadError('unavailable')}
  }
  const {current,review}=await readSource(db,actor,dealId,()=>{
    const input=load()
    if(!input?.facts||input.recipient?.role!=='partner')return null
    const {referralReview:review,referralAuthority:authority}=input.facts
    if(!(authority instanceof ReferralAuthority)||review?.kind!=='allocated'||
      !review.reviewerId||review.reviewerId===actorId||review.reviewerId===input.recipient.actorId)return null
    try{if(!authority.assignedReviewer(review))return null}
    catch{throw new CrmReadError('unavailable')}
    observed.first=input
    observed.stamp=stableRecord(input)
    observed.authority=input.facts.referralAuthority
    return input.facts
  })
  const {first,stamp,authority}=observed
  if(!first||!authority||review?.kind!=='allocated'||!review.reviewerId||
    compareTerms(dealId,current,review).terms!=='matched')return null
  // The people who created the selected term and registered the candidate
  // are independently excluded. Neither is evidence of an approval.
  if(![current.termAuthor,current.candidateAuthor].every(id=>id && canonicalId(id) && id!==review.reviewerId))
    return null
  const same=(value:Assignment|null)=>value?.facts?.referralAuthority===authority&&stableRecord(value)===stamp
  if(!same(first)||first.facts.state==='cancelled'||first.facts.allocations?.length!==1)return null
  let projection
  try{projection=projectOutcome(first.facts.lead,first.facts,first.original)}
  catch{throw new CrmReadError('mismatch')}
  // The second read may itself observe a cancellation. partnerShare checks
  // the independent decision and its current assignment after this read.
  if(!same(load())||!same(first))return null
  const own=partnerShare(first.recipient,projection)
  if(actor.role!=='sales'||actor.actorId!==actorId)throw new CrmReadError('mismatch')
  if(!own||!['confirmed','paid','scheduled'].includes(own.state)||!same(first))return null
  return {status:'hold',revision:own.revision,canContact:false,canOrder:false,canPay:false} as const
}
