import type { ApprovedOrder, OrderRef } from '../contracts/operations'
import type { OperationsPort, StaffScope } from '../contracts/work'
import { channels, dateInJapan, sources, type Channel, type Source } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { readChannelSeries, type ChannelCase } from './channel'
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
  // Only the signed distribution, its current reviewer assignment and the
  // independently recorded per-contract evidence. No payout operation.
  compensation?:(actor:StaffScope,target:CrmTarget)=>Promise<PartnerEvidence|null>
  // Invalidate on any correction, including a return, compensation record or
  // change to a contract, the approved order, a cost basis, or the actor's access.
  history:(actor:StaffScope,target:CrmTarget)=>Promise<Readonly<{
    acquisition:OrderRef|null;cases:readonly PartnerCase[];invalidated:AbortSignal
  }>|null>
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

// Compare all participants together. No partial disclosure when one contract,
// assignment, cancellation or payment is missing or belongs to another case.
async function compareRewards(reader:PartnerReader,db:Parameters<typeof readCrmFields>[0],actor:StaffScope,
  row:PartnerCase,original:ApprovedOrder,acquisition:OrderRef,used:Set<string>){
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
  const {assignment,reviewerId,evidenceId,candidateId,primaryContractId}=proof
  if(![reviewerId,evidenceId,candidateId,primaryContractId].every(canonicalId)||reviewerId===actor.actorId||
    assignment?.active!==true||assignment.reviewerId!==reviewerId||
    assignment.evidenceId!==evidenceId||!same(assignment.ref,facts.ref))return null
  const primary=contracts.find(c=>c.contractId===primaryContractId)
  if(!primary)return null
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
  if(!await checkCrmPartnerTerm(db,actor,facts,primary.term,candidateId,reviewerId)||
    reader.compensation!==read||!same(proof,await fetch())||prior&&!authority?.confirms(prior))return null
  for(const id of ids){
    if(used.has(id)||contracts.some(c=>c.contractId===id))throw Error('別の報酬の記録が含まれています')
    used.add(id)
  }
  return details
}

function costSummary(cases:readonly PartnerCase[]){
  const ids=new Set<number>()
  let gross:number|null=null,extra=0,complete=true
  for(const {outcome,expenses} of cases){
    if(outcome?.state!=='recognized')continue
    if(outcome.costJpy===null||outcome.bookedJpy===null)return {grossProfitJpy:null,additionalJpy:null}
    gross=(gross??0)+outcome.bookedJpy-outcome.costJpy
    if(!Number.isSafeInteger(gross))return {grossProfitJpy:null,additionalJpy:null}
    if(!expenses){complete=false;continue}
    let included=0
    for(const {id,jpy,basis} of expenses){
      if(!Number.isSafeInteger(id)||id<1||ids.has(id)||jpy===null||!Number.isSafeInteger(jpy)||jpy<0){
        complete=false
        break
      }
      ids.add(id)
      if(basis==='inGross')included+=jpy
      else if(basis==='additional')extra+=jpy
      else complete=false
    }
    if(included>outcome.costJpy)complete=false
  }
  // The gross margin already contains inGross costs. No deduction of
  // a commission estimate or a second copy of the same expense.
  return {grossProfitJpy:gross,additionalJpy:gross!==null&&complete&&Number.isSafeInteger(extra)?extra:null}
}

// Even without an order/contract reader the authenticated user can check
// the selected project's recorded route. It does not establish acquisition,
// self-service, a sale or a contract.
async function registered(dealId:string,staff:NonNullable<Awaited<ReturnType<typeof staffForLeads>>>,
  identify:typeof staffForLeads){
  const actorId=staff.actor
  const row=await staff.db.from('sales_lead_deals').select('lead_id,channel').eq('deal_id',dealId).maybeSingle()
  if(row.error||!row.data||!Object.hasOwn(channels,row.data.channel))return hold
  const lead=await staff.db.from('sales_lead_queue').select('version,source')
    .eq('id',row.data.lead_id).eq('owner_id',actorId).maybeSingle()
  if(lead.error||!lead.data||!Object.hasOwn(sources,lead.data.source))return hold
  const brief=await readSalesBrief(dealId,async()=>{
    const current=await identify()
    return current?.actor===actorId?current:null
  })
  if(brief.intake.status!=='checked'||brief.intake.permission!=='allowed'||
    brief.intake.leadVersion!==lead.data.version)return hold
  return {...restricted,status:'registered',source:lead.data.source as Source,
    recordedChannel:row.data.channel as Channel,referral:brief.referral,
    acquired:'unknown',bookedJpy:null,selfJpy:null,grossProfitJpy:null,additionalJpy:null,
    next:'初回の合意と今回の購入記録を照合'} as const
}

// Bind these readers on the server. The caller selects only a deal.
export function createPartnerDesk(reader:PartnerReader|null=null,identify:typeof staffForLeads=staffForLeads){
  return async function readPartnerTask(dealId:string){
    if(typeof window!=='undefined'||!canonicalId(dealId))return hold
    try{
      const staff=await identify()
      if(!staff||!canonicalId(staff.actor))return hold
      const actor={role:'sales',actorId:staff.actor} as const
      if(!reader)return await registered(dealId,staff,identify)
      const db=await reader.ownerDb(actor.actorId)
      if(!db)return hold
      const target=await assignedCrmTarget(db,actor.actorId,dealId)
      await readCrmFields(db,actor,target)
      const history=await reader.history({...actor},structuredClone(target))
      if(!history)return hold
      const {acquisition,cases,invalidated}=history
      const selected=cases.findIndex(c=>c.target.dealId===dealId)
      if(!(invalidated instanceof AbortSignal)||invalidated.aborted||selected<0||
        stableRecord(cases[selected].target)!==stableRecord(target))return hold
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
      const used=new Set<string>()
      if(compensation&&acquisition&&report.acquired!=='unknown'){
        // A shared contract version cannot describe two different services
        // or terms across a first order and its repeat, even at the same rate.
        const versions=new Map<string,string>(),conflicts=new Set<string>()
        const key=(c:Contract)=>stableRecord([c.contractId,c.term?.revision])
        for(const row of cases)for(const contract of row.contracts??[]){
          const ref=key(contract),value=stableRecord(contract)
          if(versions.has(ref)&&versions.get(ref)!==value)conflicts.add(ref)
          versions.set(ref,value)
        }
        for(const [i,row] of cases.entries()){
          const order=originals.get(row.target.dealId)
          if(!order||row.outcome?.state!=='recognized'||report.orders[i].channel==='unknown'||
            row.contracts?.some(c=>conflicts.has(key(c))))continue
          stages.set(i,await compareRewards(reader,db,actor,row,order,acquisition,used))
        }
      }
      const current=await identify()
      if(current?.actor!==actor.actorId)return hold
      const role=await current.db.from('profiles').select('role').eq('id',actor.actorId).maybeSingle()
      if(role.error||role.data?.role!=='sales')return hold
      const orders=report.orders.map((item,index)=>{
        const row=cases[index]
        const shares=stages.get(index)??null
        const contract=shares?'matched':compensation?'unknown':contractState(row,originals.get(row.target.dealId))
        const split=(row.outcome?.allocations.length??0)>1
        const reward=shares?'observed':item.reward==='candidate'&&(split||contract!=='matched')?'unknown':item.reward
        return {...item,selected:index===selected,contract,reward,split,shares,
          partialReturn:item.state==='recognized'&&!!row.outcome?.returnedNetJpy}
      })
      const costs=costSummary(cases)
      if(compensation!==reader.compensation||invalidated.aborted||history.invalidated!==invalidated||stamp!==stableRecord(history)||dateInJapan()!==asOf)
        return hold
      const next=orders.some(o=>o.state==='recognized'&&o.channel==='unknown')?'未確認の受注経路を照合':
        orders.some(o=>o.partialReturn&&o.reward==='unknown')?'返品後の対象額と再審査記録を確認':
        orders.some(o=>o.split&&o.reward==='unknown')?'複数社の配分と独立した審査記録を照合':
        orders.some(o=>o.state==='recognized'&&o.reward==='unknown')?'契約の適用範囲と帰属を確認':
        costs.additionalJpy===null?'原価と追加費用の内訳を確認':'受注経路と紹介条件の照合結果を確認'
      return {...restricted,...report,...costs,status:'observed',orders,next} as const
    }catch{return hold}
  }
}
