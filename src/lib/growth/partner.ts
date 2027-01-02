import type { ApprovedOrder, OrderRef } from '../contracts/operations'
import type { OperationsPort, StaffScope } from '../contracts/work'
import { channels, dateInJapan, isPartner, sources, type Channel, type Source } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { connectConfirmedReorder, openChannelHistory, readChannelSeries,
  type ChannelCase, type ChannelHistory, type ConfirmedReorder } from './channel'
import { readCrmFields, type CrmTarget } from './crm'
import { assignedCrmTarget } from './crm-account'
import { checkCrmPartnerTerm } from './crm-referral'
import { readSalesBrief } from './intake'
import { canonicalId } from './lead'
import { comparePartnerStages, projectOutcome, readRecordedOrder, ReferralAuthority, type Outcome } from './outcome'

type Service='referral'|'appointment'|'closing'
type Phase='candidate'|'confirmed'|'scheduled'|'paid'
type Share=Outcome['allocations'][number]
type Contract=Pick<Share,'partnerId'|'contractId'|'actorId'|'term'|'active'> &
  Readonly<{service?:Service;authorId?:string}>
// The controller supplies existing independently reviewed records only.
// A candidate has no confirmed amount. A scheduled payment is not a receipt.
export type PartnerEvidence=Readonly<{
  target:CrmTarget;ref:OrderRef;acquisition:OrderRef;first:boolean;wonOn:string
  returnedNetJpy:number;freightNetJpy:number;bookedJpy:number
  evidenceId:string;candidateId:string;primaryContractId:string;reviewerId:string
  assignment:Readonly<{active:boolean;reviewerId:string;evidenceId:string;ref:OrderRef}>
  entries:readonly Readonly<{service:Service;stage:Phase;amountJpy:number|null;allocation:Share}>[]
}>
type Expense=Readonly<{id:number;basis:'additional'|'inGross';jpy:number|null}>
type PartnerCase=ChannelCase & Readonly<{
  // Independently loaded, current signed terms and complete expense detail
  // for this order version. A missing source is never an empty statement.
  contracts:readonly Contract[]|null
  expenses:readonly Expense[]|null
}>
export type PartnerReader=Pick<OperationsPort,'agreement'> & {
  ownerDb:(actorId:string)=>Promise<Parameters<typeof readCrmFields>[0]|null>
  confirmedReorder?:ConfirmedReorder
  // Only the signed distribution, its current reviewer assignment and the
  // independently recorded per-contract evidence. No payout operation.
  compensation?:(actor:StaffScope,target:CrmTarget)=>Promise<PartnerEvidence|null>
  // Invalidate on any correction, including a return, compensation record or
  // change to a contract, the approved order, a cost basis, or the actor's access.
  history:(actor:StaffScope,target:CrmTarget)=>Promise<ChannelHistory<PartnerCase>|null>
}

const restricted={canPay:false,canContact:false,canOrder:false} as const
const hold={...restricted,status:'hold',next:'案件の担当・許諾と原本の版を確認'} as const

// Contract matching is separate from a referral decision. #9 has only
// one selected term per deal. A split cannot be approved from that marker.
function contractState({outcome,contracts}:PartnerCase,original?:ApprovedOrder){
  if(!outcome||outcome.state!=='recognized'||!original||!contracts?.length||
    contracts.length!==outcome.allocations.length)return 'unknown'
  try{
    for(const line of outcome.allocations){
      const current=contracts.find(c=>c.contractId===line.contractId)
      if(current?.active!==true||!line.active||current.partnerId!==line.partnerId||
        current.actorId!==line.actorId||stableRecord(current.term)!==stableRecord(line.term))return 'unknown'
    }
    // Reuse the existing checks for coverage, terms, duplicates and the
    // maximum eligible base after freight and returns. Do not disclose fees.
    projectOutcome(outcome.lead,{...outcome,referralAuthority:undefined},original)
    return 'matched'
  }catch{return 'unknown'}
}

const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)

// Reject a withdrawn or mismatched review before reading its payment details.
// The later CRM read also verifies the reviewer's current role and independence.
export function assignedPartnerReview(actor:StaffScope,review:Omit<PartnerEvidence,'entries'>){
  const {assignment,reviewerId,evidenceId,candidateId,primaryContractId,ref}=review
  return [reviewerId,evidenceId,candidateId,primaryContractId].every(canonicalId)&&reviewerId!==actor.actorId&&
    assignment?.active===true&&assignment.reviewerId===reviewerId&&
    assignment.evidenceId===evidenceId&&same(assignment.ref,ref)
}

// A contract may cover later purchases. Its review, confirmations and
// payments belong to one sale, even when that sale is no longer reviewable.
export function partnerProofs(cases:readonly PartnerCase[]){
  const owners=new Map<string,PartnerCase|null>()
  for(const row of cases){
    const reserve=(id?:string)=>{
      if(id)owners.set(id,owners.has(id)&&owners.get(id)!==row?null:row)
    }
    reserve(row.outcome?.referralReview?.evidenceId)
    for(const a of row.outcome?.allocations??[]){
      reserve(a.confirmationId)
      reserve(a.scheduleId)
      reserve(a.receiptId)
    }
  }
  return (row:PartnerCase,id:string)=>{
    if(owners.has(id)&&owners.get(id)!==row)return false
    owners.set(id,null) // Already counted, including in this same split.
    return true
  }
}

// Compare all participants together. No partial disclosure when one contract,
// assignment, cancellation or payment is missing or belongs to another case.
export async function compareRewards(reader:Pick<PartnerReader,'compensation'>,db:Parameters<typeof readCrmFields>[0],actor:StaffScope,
  row:PartnerCase,original:ApprovedOrder,acquisition:OrderRef,claim:ReturnType<typeof partnerProofs>){
  const {outcome:facts,contracts,target}=row
  const read=reader.compensation
  if(!facts||!contracts?.length||!read||contracts.length!==facts.allocations.length||
    !same(target.lead,facts.lead)||facts.first!==same(facts.ref,acquisition))return null
  const fetch=()=>read.call(reader,{...actor},structuredClone(target))
  const proof=structuredClone(await fetch())
  if(!proof||!same(proof.target,target)||!same(proof.ref,facts.ref)||!same(proof.acquisition,acquisition)||
    proof.wonOn!==facts.wonOn||proof.first!==facts.first||proof.returnedNetJpy!==facts.returnedNetJpy||
    proof.bookedJpy!==facts.bookedJpy||proof.freightNetJpy!==facts.freightNetJpy||
    !Array.isArray(proof.entries)||proof.entries.length!==contracts.length)return null
  if(!assignedPartnerReview(actor,proof))return null
  const {reviewerId,evidenceId,candidateId,primaryContractId}=proof
  const primary=contracts.find(c=>c.contractId===primaryContractId)
  if(!primary?.authorId)return null
  // An older single-beneficiary review must not be repurposed as proof of
  // a split. Honour its withdrawal if the source supplies both projections.
  const {referralReview:prior,referralAuthority:authority}=facts
  if(prior||authority){
    if(prior?.kind!=='allocated'||!(authority instanceof ReferralAuthority)||!authority.confirms(prior)||prior.evidenceId!==evidenceId||
      prior.reviewerId!==reviewerId||!same(prior.lead,facts.lead)||!same(prior.ref,facts.ref)||
      prior.first!==facts.first||prior.wonOn!==facts.wonOn||prior.returnedNetJpy!==facts.returnedNetJpy||
      prior.freightNetJpy!==facts.freightNetJpy||prior.entries.length!==contracts.length||
      !facts.allocations.every(({partnerId,actorId,contractId,term,eligibleJpy,confirmationId})=>
        prior.entries.some(e=>same(e,{partnerId,actorId,contractId,term,eligibleJpy,confirmationId}))))return null
  }
  let states
  try{states=comparePartnerStages(facts,original,primaryContractId)}catch{return null}
  const details:{service:Service;stage:Phase}[]=[]
  const ids=[candidateId,evidenceId]
  for(const [i,allocation] of facts.allocations.entries()){
    const {partnerId,actorId,contractId,term,active,confirmationId,scheduleId,receiptId}=allocation
    const contract=contracts.find(c=>c.contractId===contractId)
    const entry=proof.entries.find(e=>e.allocation?.contractId===contractId)
    const {state,whole}=states[i]
    const stage=state==='estimated'?'candidate':state
    if(!entry||!contract||contract.active!==true||active!==true||
      !contract.authorId||!canonicalId(contract.authorId)||contract.authorId===reviewerId||
      contract.actorId!==actorId||actorId===reviewerId||actorId===actor.actorId||contract.partnerId!==partnerId||
      !same(contract.term,term)||!same(entry.allocation,allocation)||
      !['referral','appointment','closing'].includes(entry.service)||entry.service!==contract.service||
      !['candidate','confirmed','scheduled','paid'].includes(stage)||stage!==entry.stage||whole===null||
      entry.amountJpy!==(stage==='candidate'?null:whole))return null
    details.push({service:entry.service,stage:entry.stage})
    for(const identifier of [confirmationId,scheduleId,receiptId])if(identifier!==undefined)ids.push(identifier)
  }
  if(!await checkCrmPartnerTerm(db,actor,facts,primary.term,candidateId,reviewerId,primary.authorId,target.evidenceVersion)||
    reader.compensation!==read||!same(proof,await fetch())||prior&&!authority?.confirms(prior))return null
  for(const id of ids){
    if(!claim(row,id)||contracts.some(c=>c.contractId===id))throw Error('別の報酬の記録が含まれています')
  }
  return details
}

// A shared revision must not describe a different service on a repeat.
export function consistentContracts(cases:readonly PartnerCase[]){
  const versions=new Map<string,string>(),conflicts=new Set<string>()
  const key=(c:Contract)=>stableRecord([c.contractId,c.term?.revision])
  for(const row of cases)for(const contract of row.contracts??[]){
    const ref=key(contract),value=stableRecord(contract)
    if(versions.has(ref)&&versions.get(ref)!==value)conflicts.add(ref)
    versions.set(ref,value)
  }
  return (row:PartnerCase)=>!row.contracts?.some(c=>conflicts.has(key(c)))
}

async function salesProfile(staff:NonNullable<Awaited<ReturnType<typeof staffForLeads>>>){
  const role=await staff.db.from('profiles').select('role').eq('id',staff.actor).maybeSingle()
  return !role.error&&role.data?.role==='sales'
}

type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
// Server-only metadata. An owner and permission check must still succeed
// before displaying a route or looking up a case's registration history.
export async function registeredOrigin({db,actor}:Session,dealId:string){
  const link=await db.from('sales_lead_deals').select('lead_id,channel,term_revision').eq('deal_id',dealId).maybeSingle()
  if(link.error)throw Error('案件と相談を照合できません')
  if(!link.data)return null
  const {lead_id:leadId,channel,term_revision:term}=link.data
  if(!canonicalId(leadId)||!Object.hasOwn(channels,channel))throw Error('受注経路を確認してください')
  const row=await db.from('sales_lead_queue').select('owner_id,client_id,version,source')
    .eq('id',leadId).eq('owner_id',actor).maybeSingle()
  if(row.error)throw Error('相談を照合できません')
  if(row.data?.owner_id!==actor)return null
  const {version,source,client_id:clientId}=row.data
  if(!canonicalId(clientId)||!Number.isSafeInteger(version)||version<1||!Object.hasOwn(sources,source)||
    term!==null&&(!isPartner(source)||!Number.isSafeInteger(term)||term<1))throw Error('相談経路を確認してください')
  return {leadId,clientId,term,version,source:source as Source,channel:channel as Channel}
}

type Origin=NonNullable<Awaited<ReturnType<typeof registeredOrigin>>>
type Mark=Readonly<{receipt:string;prior?:string;revision:number;cancelled:boolean}>
export async function registeredPartner(dealId:string,staff:Session,identify:typeof staffForLeads,route:Origin){
  const {leadId,clientId,version,source,term}=route
  const login=async()=>{
    const current=await identify()
    return current?.actor===staff.actor?current:null
  }
  // #9 clears the selected revision on cancellation. The preceding event
  // must name this case's candidate, not the lead's latest terms.
  const entry:{mark:Mark|null}={mark:null}
  const brief=await readSalesBrief(dealId,login,{leadId,clientId,version,async read(){
    if(!isPartner(source))return
    const current=await login()
    if(!current)throw Error('担当を確認してください')
    const {data,error}=await current.db.from('sales_lead_events')
      .select('lead_id,deal_id,owner_id,version,action,term_revision,request_id')
      .eq('lead_id',leadId).eq('deal_id',dealId).in('action',['candidate','cancel_candidate'])
      .order('version',{ascending:false}).limit(2)
    if(error||!data||data.length>2||data.some(e=>e.lead_id!==leadId||e.deal_id!==dealId||
      e.owner_id!==staff.actor||!canonicalId(e.request_id)||!Number.isSafeInteger(e.version)||
      e.version<1||e.version>version||!Number.isSafeInteger(e.term_revision)||e.term_revision<1))
      throw Error('紹介候補の履歴を照合できません')
    const [last,prior]=data
    if(!last&&term===null)return
    const cancelled=last?.action==='cancel_candidate'
    if(!last||prior&&(prior.version>=last.version||prior.request_id===last.request_id)||
      (cancelled?term!==null||prior?.action!=='candidate'||prior.term_revision!==last.term_revision:
        last.action!=='candidate'||last.term_revision!==term||prior&&prior.action!=='cancel_candidate'))
      throw Error('紹介条件の指定版を確認してください')
    entry.mark={receipt:last.request_id,prior:prior?.request_id,revision:last.term_revision,cancelled}
  }})
  if(brief.intake.status!=='checked'||brief.intake.permission!=='allowed'||
    (brief.referral?.revision??null)!==term||!await login())throw Error('担当と相談の版を照合できません')
  return {referral:brief.referral,evidenceVersion:brief.intake.evidenceVersion,mark:entry.mark}
}

async function registered(dealId:string,staff:Session,identify:typeof staffForLeads){
  const route=await registeredOrigin(staff,dealId)
  if(!route)return hold
  const {referral,mark}=await registeredPartner(dealId,staff,identify,route)
  return {...restricted,status:'registered',source:route.source,
    recordedChannel:route.channel,referral,...(mark?{cancelledRevision:mark.cancelled?mark.revision:null}:{}),
    acquired:'unknown',bookedJpy:null,selfJpy:null,grossProfitJpy:null,additionalJpy:null,
    next:'初回の合意と今回の購入記録を照合'} as const
}

// Bind these readers on the server. The caller selects only a deal.
export function createPartnerDesk(reader:PartnerReader|null=null,identify:typeof staffForLeads=staffForLeads){
  const reorder=reader&&connectConfirmedReorder(reader)
  return async function readPartnerTask(dealId:string){
    if(typeof window!=='undefined'||!canonicalId(dealId))return hold
    try{
      const staff=await identify()
      if(!staff||!canonicalId(staff.actor))return hold
      const actor={role:'sales',actorId:staff.actor} as const
      if(!reader)return await registered(dealId,staff,identify)
      if(!reorder?.current()||!await salesProfile(staff))return hold
      const db=await reader.ownerDb(actor.actorId)
      if(!db)return hold
      const target=await assignedCrmTarget(db,actor.actorId,dealId)
      await readCrmFields(db,actor,target)
      const load=async()=>{
        const rows=await reader.history({...actor},structuredClone(target))
        const source=await reorder.attach(rows,actor,actor,target)
        return source&&openChannelHistory(source,target)
      }
      const first=await load()
      if(!first)return hold
      const {history}=first
      const {acquisition,cases,invalidated}=history
      const selected=cases.findIndex(c=>c.target.dealId===dealId)
      if(selected<0||stableRecord(cases[selected].target)!==stableRecord(target))return hold
      const stamp=stableRecord(history)
      const originals=new Map<string,ApprovedOrder>()
      for(const row of cases){
        const {target:other,outcome}=row
        if(other.lead.clientId!==target.lead.clientId)return hold
        if(!outcome)continue
        if(outcome.ref.clientId!==target.lead.clientId||outcome.ref.dealId!==other.dealId||
          originals.has(other.dealId))return hold
        if(other.dealId!==dealId)await readCrmFields(db,actor,other)
        originals.set(other.dealId,await readRecordedOrder(reader,actor,outcome.ref,invalidated))
      }
      const asOf=dateInJapan()
      const compensation=reader.compensation
      const report=await readChannelSeries(db,actor,asOf,acquisition,
        compensation?cases.map(c=>({...c,recipient:null})):cases,originals)
      const stages=new Map<number,Awaited<ReturnType<typeof compareRewards>>>()
      if(compensation&&acquisition&&report.acquired!=='unknown'){
        const consistent=consistentContracts(cases)
        const claim=partnerProofs(cases)
        for(const [i,row] of cases.entries()){
          const order=originals.get(row.target.dealId)
          if(!order||row.outcome?.state!=='recognized'||report.orders[i].channel==='unknown'||
            !consistent(row))continue
          stages.set(i,await compareRewards(reader,db,actor,row,order,acquisition,claim))
        }
      }
      // The last payment read can overlap a correction to an earlier sale.
      // Require a fresh history and signed orders in addition to revocation of
      // the original read. A newly loaded copy need not be the same object.
      const reread=compensation||reader.confirmedReorder?await load():first
      if(!reread)return hold
      const latest=reread.history
      if(stableRecord(latest)!==stamp)return hold
      if(reread!==first)for(const {outcome} of latest.cases){
        if(outcome&&!same(originals.get(outcome.ref.dealId),
          await readRecordedOrder(reader,actor,outcome.ref,latest.invalidated)))return hold
      }
      const current=await identify()
      if(current?.actor!==actor.actorId||!await salesProfile(current)||latest.invalidated.aborted||
        stableRecord(latest)!==stamp)return hold
      const orders=report.orders.map((item,index)=>{
        const row=cases[index]
        const shares=stages.get(index)??null
        const contract=shares?'matched':compensation?'unknown':contractState(row,originals.get(row.target.dealId))
        const split=(row.outcome?.allocations.length??0)>1
        const reward=shares?'observed':item.reward==='candidate'&&(split||contract!=='matched')?'unknown':item.reward
        return {...item,selected:index===selected,contract,reward,split,shares,
          partialReturn:item.state==='recognized'&&!!row.outcome?.returnedNetJpy}
      })
      first.confirm()
      if(reread!==first)reread.confirm()
      if(!reorder.current()||compensation!==reader.compensation||invalidated.aborted||
        history.invalidated!==invalidated||stamp!==stableRecord(history)||dateInJapan()!==asOf)
        return hold
      const next=orders.some(o=>o.state==='cancelled')?'取消前の支払記録と調整の要否を確認':
        orders.some(o=>o.state==='recognized'&&o.channel==='unknown')?'未確認の受注経路を照合':
        orders.some(o=>o.partialReturn&&o.reward==='unknown')?'返品後の対象額と再審査記録を確認':
        orders.some(o=>o.split&&o.reward==='unknown')?'複数社の配分と独立した審査記録を照合':
        orders.some(o=>o.state==='recognized'&&o.reward==='unknown')?'契約の適用範囲と帰属を確認':
        '受注経路と紹介条件の照合結果を確認'
      // Profit and expense details belong to the director's case outcome.
      return {...restricted,...report,grossProfitJpy:null,additionalJpy:null,status:'observed',orders,next} as const
    }catch{return hold}
  }
}
