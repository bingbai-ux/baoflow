import type { ApprovedOrder, OrderRef } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import { dateInJapan, isPartner } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import type { Placement } from './creative-approval'
import type { Ledger } from '../operations/records'
import { validDue } from '../portal/document-review'
import type { InvoiceLine } from '../process/invoice-format'
import { isQuantityUnit } from '../process/package-spec'
import { stableRecord } from './archive'
import { connectConfirmedReorder, openChannelHistory, readChannelSeries, readRepeatPurchase } from './channel'
import { readCrmFields, type CrmTarget } from './crm'
import { assignedCrmTarget } from './crm-account'
import { requireTool } from './engine'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import { projectOutcome, readRecordedOrder, type Outcome } from './outcome'
import type { PartnerReader } from './partner'
import { confirmIssuedCosts,type ReadIssuedOrderCosts } from './order-cost'
import { readPartnerPosting,readReferralExclusion,type ExclusionRecords,type PartnerPosting,type PartnerRecords,
  type ReferralExclusion } from './partner-outcome'
import type { SalesQuota } from './sales-quota'

type Period=Readonly<{from:string;through:string}>
type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Line=Required<Pick<InvoiceLine,'quote_id'|'price_revision'|'quantity'|'quantity_unit'|'unit_jpy'|'net_jpy'>>
// The accounting service owns the current, corrected amounts per adopted
// line. bookedJpy is already net of returns. Never infer it from the order.
type Posting=Readonly<Line & Pick<Outcome,'returnedNetJpy'|'bookedJpy'|'costJpy'>>
type Media=Readonly<{
  campaignId:string;revision:number;requestId:string;draftRevision:number;adoptedVersion:number
  placement?:Placement&Readonly<{mediaRevision:number}>
  adoptedSeal:string;evidenceId:string;executedAt:number;observedAt:number;costRevision:number
}>
type Conversion=Readonly<{media:Media;ref:OrderRef;directorId:string;ownerId:string;target:CrmTarget}>
type ExpenseLine=Readonly<{expenseId:number;basis:'additional'|'inGross'}>
type CreativePosting=Readonly<{
  media:readonly ExpenseLine[]
  drafts:readonly (ExpenseLine&Readonly<{requestId:string;evidenceId:string;revision:number}>)[]
}>
// This link is supplied independently by the statement and signed
// attribution. The signature also covers statementRevision, invoiceRevision,
// the media window and the partner/creative posting identities.
type CostIssue=Readonly<{
  companyId:string;evidenceId:string;revision:number;saleRevision:number
  mediaEvidenceId:string;costRevision:number;wonOn:string
  expenses:readonly {id:number;basis:'additional'|'inGross';jpy:number}[]
}>
type Statement=Readonly<{
  directorId:string;ownerId:string;ref:OrderRef;period:Period;invoiceRevision:string
  revision:number;operationRevision:number;lines:readonly Posting[];invalidated:AbortSignal
  partner?:PartnerPosting;creative?:CreativePosting;costIssue?:CostIssue;exclusion?:ReferralExclusion
}>
// Private read-only dependencies. Pin the director's assignment and the
// current accounting period through the read. Replacements, even reversions,
// must invalidate the old statement and the sales owner's history.
type SalesRecords=Pick<PartnerReader,'ownerDb'|'agreement'|'history'>&{
  recheck?():Promise<()=>void>
  partner?:PartnerRecords
}
export type CaseOutcomeReader=(SalesRecords&Pick<PartnerReader,'confirmedReorder'>|
  {bindSales(actor:StaffScope,report:Statement,media?:Media):SalesRecords})&{
  // The enclosing campaign may recheck this posting through its final login.
  // No amounts, order identities or additional reads are passed to the caller.
  keepPosting?(confirm:()=>void):void
  // If selected, only the issued read is permitted. No direct-cost fallback.
  issuedCosts?:ReadIssuedOrderCosts|null
  exclusion?:ExclusionRecords|null
  // Private source verifies the unique attribution signature over these
  // exact fields. Revoke if the decision, link or any covered revision changes.
  signedConversion?(actor:StaffScope,ref:OrderRef,evidenceId:string):Promise<Readonly<{
    signature:'verified';conversion:Conversion;statementRevision:number;invoiceRevision:string
    operationRevision:number;invalidated:AbortSignal;partner?:PartnerPosting;creative?:CreativePosting;costIssue?:CostIssue
    exclusion?:ReferralExclusion
  }>|null>
  statement(actor:StaffScope,dealId:string,period:Period):Promise<Statement|null>
  revision(actor:StaffScope,dealId:string,period:Period):Promise<number|null>
}

const restricted={canContact:false,canOrder:false,canPay:false,proposalJpy:null} as const
const hold={...restricted,status:'hold',next:'担当・期間と受注、会計、業務の原本を確認'} as const
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
const day=(d:string)=>validDue(d)&&!d.startsWith('0000')
const inside=(p:Period,d:string)=>day(d)&&d>=p.from&&d<=p.through
const amount=(n:number)=>Number.isSafeInteger(n)&&n>=0
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('案件と同じ期間の原本を照合してください')
}

async function invoice(db:Session['db'],dealId:string,media?:Media,companyId?:string){
  // Read only the adopted lines and totals. Do not select the full invoice.
  const fields='id,deal_id,seq,revision:snapshot->>revision,lines:snapshot->lines,subtotal:snapshot->subtotal_jpy,tax:snapshot->tax_jpy,total:snapshot->total_jpy'
  const agreement=db.from('order_agreements')
  const query=(companyId?agreement.select(`${fields},issuer:snapshot->issuer->>id`):agreement.select(fields))
    .eq('deal_id',dealId).eq('status','agreed')
  // A Japan date alone cannot exclude an earlier sale on the same day.
  // Compare in PostgreSQL to preserve sub-millisecond precision.
  if(media)query.gte('agreed_at',new Date(media.executedAt).toISOString())
    .lte('agreed_at',new Date(media.observedAt).toISOString())
  const result=await query.maybeSingle()
  check(!result.error&&result.data?.deal_id===dealId&&Array.isArray(result.data.lines))
  if(companyId)check('issuer' in result.data&&result.data.issuer===companyId)
  const lines=result.data.lines.map(line=>{
    check(line&&typeof line==='object'&&!Array.isArray(line))
    const {quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}=line
    check(typeof quote_id==='string'&&typeof price_revision==='string'&&typeof quantity==='number'&&
      typeof quantity_unit==='string'&&typeof unit_jpy==='number'&&typeof net_jpy==='number')
    return {quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}
  })
  return {...result.data,lines}
}

function reconcile(bill:Awaited<ReturnType<typeof invoice>>,statement:Statement,order:ApprovedOrder,sale:Outcome){
  const {lines}=statement
  check(bill.id===order.agreementId&&bill.seq===order.seq&&canonicalId(bill.revision)&&
    bill.revision===statement.invoiceRevision&&bill.tax===order.invoice.tax_jpy&&bill.total===order.invoice.total_jpy&&
    Array.isArray(lines)&&Array.isArray(bill.lines)&&bill.lines.length===lines.length&&lines.length)
  const keys=new Set<string>()
  let net=0,returned=0,booked:number|null=0,cost:number|null=0
  for(const [i,line] of bill.lines.entries()){
    const row=lines[i]
    const {quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}=line
    check(canonicalId(quote_id)&&!keys.has(quote_id)&&canonicalId(price_revision)&&
      amount(quantity)&&quantity>0&&isQuantityUnit(quantity_unit)&&Number.isFinite(unit_jpy)&&unit_jpy>0&&
      amount(net_jpy)&&net_jpy>0&&row.quote_id===quote_id&&row.price_revision===price_revision&&
      row.quantity===quantity&&row.quantity_unit===quantity_unit&&row.unit_jpy===unit_jpy&&row.net_jpy===net_jpy&&
      amount(row.returnedNetJpy)&&row.returnedNetJpy<=net_jpy&&
      (row.bookedJpy===null||amount(row.bookedJpy)&&row.bookedJpy<=net_jpy-row.returnedNetJpy)&&
      (row.costJpy===null||amount(row.costJpy)))
    keys.add(quote_id)
    net+=net_jpy
    returned+=row.returnedNetJpy
    booked=booked===null||row.bookedJpy===null?null:booked+row.bookedJpy
    cost=cost===null||row.costJpy===null?null:cost+row.costJpy
  }
  check(net===bill.subtotal&&net===order.invoice.subtotal_jpy&&returned===sale.returnedNetJpy&&
    booked===sale.bookedJpy&&cost===sale.costJpy)
}

async function page(db:Session['db'],dealId:string,before:number|null){
  const {data,error}=await db.rpc('phase1_operation_case',{p_deal:dealId,p_before:before})
  check(!error&&data?.readOnly===false&&Array.isArray(data.history))
  return data as Ledger
}
const header=({revision,day,firstDay,legacy,complete,costs,minutes}:Ledger)=>
  stableRecord([revision,day,firstDay,legacy,complete,costs,minutes])

// #9 returns a lifetime total and 20 events per page. A correction can
// move the original work outside this period, including across a page.
async function operations(db:Session['db'],statement:Statement,wonOn:string){
  const {ref:{dealId},period,operationRevision}=statement
  const head=await page(db,dealId,null)
  const version=header(head)
  check(amount(operationRevision)&&head.revision===operationRevision&&day(head.day)&&head.day>=period.through&&
    day(head.firstDay)&&head.firstDay<=wonOn)
  const replaced=new Map<number,number>()
  const ids=new Set<string>()
  let minutes=0,total=0,expected=operationRevision,latestWork=0
  let reconciliation:Ledger['history'][number]|undefined
  let current=head
  while(expected){
    check(header(current)===version&&current.history.length===Math.min(20,expected))
    for(const row of current.history){
      check(row.revision===expected--&&canonicalId(row.id)&&!ids.has(row.id)&&day(row.day)&&
        row.day>=head.firstDay&&row.day<=head.day&&row.fields.kind===row.kind&&
        ['work','reconcile','reply'].includes(row.kind))
      ids.add(row.id)
      if(row.kind==='reconcile')reconciliation??=row
      if(row.kind!=='work')continue
      latestWork=Math.max(row.revision,latestWork)
      check(row.replaced===(replaced.get(row.revision)??null)&&row.minutes!==null&&amount(row.minutes)&&
        row.minutes<=1440&&(row.minutes>0||row.prior!==null))
      replaced.delete(row.revision)
      if(row.prior!==null){
        check(amount(row.prior)&&row.prior>0&&row.prior<row.revision&&!replaced.has(row.prior))
        replaced.set(row.prior,row.revision)
      }
      if(row.replaced!==null)continue
      total+=row.minutes
      if(inside(period,row.day))minutes+=row.minutes
    }
    if(expected)current=await page(db,dealId,expected+1)
  }
  check(!replaced.size&&(total||null)===head.minutes&&(operationRevision||!head.history.length))
  const measured={minutes:minutes||null,humanSeconds:null}
  const unknown={...measured,actualJpy:null,includedAdditionalJpy:null,includedStorageJpy:null}
  const cost=head.costs
  // Actual landed cost is case-wide, not the accounting cost of sales.
  // Do not allocate it to a partial window or add its components again.
  if(head.legacy!==false||head.complete!==true||!minutes||head.firstDay<period.from||
    reconciliation?.fields.kind!=='reconcile'||reconciliation.revision<=latestWork||
    !inside(period,reconciliation.day)||cost?.kind!=='reconcile'||cost.complete!=='yes')return {version,values:unknown}
  const {actual,additional,storage}=cost
  const valid=(n:unknown)=>typeof n==='string'&&/^(0|[1-9]\d{0,11})$/.test(n)
  const fields=reconciliation.fields
  if(fields.complete!=='yes'||actual!==fields.actual||additional!==fields.additional||storage!==fields.storage||
    ![actual,additional,storage].every(valid)||Number(storage)>Number(additional)||Number(additional)>Number(actual))
    return {version,values:unknown}
  return {version,values:{...measured,actualJpy:Number(actual),includedAdditionalJpy:Number(additional),
    includedStorageJpy:Number(storage)}}
}

// One selected case, with the original acquisition used only for channel
// checks. Never include an earlier order in the period's revenue or work.
function source(reader:CaseOutcomeReader|null,identify:typeof staffForLeads,conversion?:Conversion){
  // bindSales already joins and rechecks buyer originals on its own login.
  const direct=reader&&!('bindSales' in reader)?reader:null
  const reorder=direct&&connectConfirmedReorder(direct)
  const recheckPair=direct?.confirmedReorder!==undefined
  async function admin(){
    const staff=await identify()
    check(staff&&canonicalId(staff.actor))
    const profile=await staff.db.from('profiles').select('role').eq('id',staff.actor).single()
    check(!profile.error&&profile.data?.role==='admin')
    return staff
  }
  return async function read(dealId:string,range:Period){
    try{
      if(typeof window!=='undefined'||!reader||!canonicalId(dealId))return null
      requireTool('director','read-outcomes')
      const period=Object.freeze({from:range.from,through:range.through})
      check(day(period.from)&&day(period.through)&&period.from<=period.through)
      const staff=await admin(),director=Object.freeze({role:'admin',actorId:staff.actor} as const)
      if(conversion)check(conversion.directorId===staff.actor)
      const revision=await reader.revision(director,dealId,period)
      check(revision!==null&&amount(revision)&&revision>0)
      const report=await reader.statement(director,dealId,period)
      check(report&&report.directorId===staff.actor&&report.revision===revision&&same(report.period,period)&&
        report.ref.dealId===dealId&&canonicalId(report.ownerId)&&report.ownerId!==staff.actor)
      const {invalidated,costIssue}=report,stamp=stableRecord(report)
      const issued=reader.issuedCosts,exclusion=reader.exclusion
      if(report.exclusion!==undefined)check(report.exclusion&&exclusion&&costIssue&&report.partner===undefined)
      if(issued!==undefined||costIssue!==undefined){
        check(issued&&conversion&&costIssue&&report.creative&&canonicalId(costIssue.companyId)&&
          'saleRevision' in report&&amount(costIssue.saleRevision)&&costIssue.saleRevision>0&&
          costIssue.saleRevision===report.saleRevision&&costIssue.mediaEvidenceId===conversion.media.evidenceId&&
          amount(costIssue.costRevision)&&costIssue.costRevision>0&&costIssue.costRevision===conversion.media.costRevision)
      }
      requireActive(invalidated)
      let verify:(()=>void)|undefined
      if(conversion){
        check(report.ownerId===conversion.ownerId&&same(report.ref,conversion.ref)&&reader.signedConversion)
        const proof=await reader.signedConversion(director,structuredClone(report.ref),conversion.media.evidenceId)
        check(proof)
        const live=proof.invalidated
        verify=()=>{
          requireActive(live)
          check(proof.invalidated===live&&proof.signature==='verified'&&same(proof.conversion,conversion)&&
            proof.statementRevision===revision&&proof.invoiceRevision===report.invoiceRevision&&
            proof.operationRevision===report.operationRevision&&same(proof.partner,report.partner)&&
            same(proof.creative,report.creative)&&same(proof.costIssue,costIssue)&&same(proof.exclusion,report.exclusion))
        }
        verify()
      }
      requireActive(invalidated)
      const owner=Object.freeze({role:'sales',actorId:report.ownerId} as const)
      // Scope the owner's authenticated reads to this one statement. Two
      // concurrent opens must never share an order, an actor or a revision.
      const sales='bindSales' in reader?reader.bindSales(director,report,conversion?.media):reader
      const db=await sales.ownerDb(owner.actorId)
      check(db)
      const target=await assignedCrmTarget(db,owner.actorId,dealId)
      check(target.lead.clientId===report.ref.clientId&&(!conversion||same(target,conversion.target)))
      await readCrmFields(db,owner,target)
      const load=async()=>{
        const rows=await sales.history(owner,structuredClone(target))
        const raw=reorder?await reorder.attach(rows,director,owner,target):rows
        check(raw)
        return openChannelHistory(raw,target)
      }
      const {history,confirm:confirmHistory}=await load()
      const {acquisition,invalidated:withdrawn}=history
      requireActive(invalidated,withdrawn)
      const cases=history.cases.filter(row=>row.target.dealId===dealId||row.target.dealId===acquisition?.dealId)
      const index=cases.findIndex(row=>row.target.dealId===dealId)
      const selected=cases[index],sale=selected?.outcome
      check(sale&&same(selected.target,target)&&same(sale.ref,report.ref)&&inside(period,sale.wonOn))
      const salesStamp=stableRecord(history)
      const originals=new Map<string,ApprovedOrder>()
      for(const {target:other,outcome} of cases){
        check(outcome&&other.dealId===outcome.ref.dealId&&outcome.ref.clientId===report.ref.clientId&&!originals.has(other.dealId))
        originals.set(other.dealId,await readRecordedOrder(sales,owner,outcome.ref,withdrawn))
      }
      const order=originals.get(dealId)!
      const bill=await invoice(staff.db,dealId,conversion?.media,costIssue?.companyId)
      reconcile(bill,report,order,sale)
      const work=await operations(staff.db,report,sale.wonOn)
      const route=await readChannelSeries(db,owner,period.through,acquisition,
        cases.map(row=>({...row,recipient:null})),originals)
      const result=projectOutcome(target.lead,{...sale,allocations:[],referralAuthority:undefined,referralReview:undefined},order)
      let partner:Awaited<ReturnType<typeof readPartnerPosting>>|undefined
      // If the original sale came from a partner, a missing distribution
      // cannot be treated as a zero charge. A later order may have a different
      // contract scope and is still checked against its own selected terms.
      const referral=costIssue&&(sale.first&&isPartner(route.acquired)||sale.referralReview?.kind==='allocated'||
        sale.link.term_revision!==null||sale.link.referral_check!==null)
      if(conversion&&(referral||sale.allocations.length||selected.contracts?.length||report.partner)){
        check(!report.exclusion&&sales.partner&&report.partner&&acquisition&&route.acquired!=='unknown'&&
          route.orders[index].channel!=='unknown'&&'saleRevision' in report&&
          report.saleRevision===report.partner.saleRevision)
        partner=await readPartnerPosting(sales.partner,db,owner,history.cases,selected,order,
          acquisition,report.partner,report.invoiceRevision)
      }
      // Empty #9 markers also follow a cancelled candidate. A standalone
      // historical review cannot certify an exclusion on an issued sale.
      // Keep a missing review unresolved. Only a separate current appointment
      // and the same signed decision can support an explicit exclusion.
      let verifyExclusion:(()=>void)|undefined
      if(costIssue&&!partner&&(sale.referralReview!==undefined||report.exclusion)){
        check(exclusion&&report.exclusion&&sale.state==='recognized'&&acquisition&&
          route.acquired!=='unknown'&&route.orders[index].channel!=='unknown'&&
          ![costIssue.evidenceId,costIssue.mediaEvidenceId,...(report.creative?.drafts.map(d=>d.evidenceId)??[])]
            .includes(report.exclusion.evidenceId))
        verify?.()
        requireActive(invalidated,withdrawn)
        verifyExclusion=await readReferralExclusion(exclusion,db,director,owner,history.cases,selected,{
          directorId:director.actorId,ownerId:owner.actorId,ref:report.ref,target,period,
          companyId:costIssue.companyId,invoiceRevision:report.invoiceRevision,statementRevision:revision,
          saleRevision:costIssue.saleRevision,operationRevision:report.operationRevision,
          costEvidenceId:costIssue.evidenceId,costRevision:costIssue.revision,
        },report.exclusion)
      }
      let issue:Awaited<ReturnType<typeof confirmIssuedCosts>>|undefined
      if(costIssue){
        check(issued&&sale.state==='recognized'&&costIssue.wonOn===sale.wonOn&&
          costIssue.expenses.length&&same(selected.expenses,costIssue.expenses))
        verify?.()
        requireActive(invalidated,withdrawn)
        issue=await confirmIssuedCosts(issued,director,{ref:report.ref,period,
          invoiceRevision:report.invoiceRevision,statementRevision:revision},{...costIssue,ownerId:report.ownerId},
          bill.lines.map(({quote_id,price_revision},i)=>({quote_id,price_revision,costJpy:report.lines[i].costJpy})),
          route.orders[index].channel==='self'?()=>readRepeatPurchase(db,owner,selected):undefined)
      }
      const verifyOwner=await sales.recheck?.()
      const latest=recheckPair?await load():null
      if(latest)check(same(latest.history,history))
      const current=await admin()
      check(current.actor===director.actorId&&same(bill,await invoice(current.db,dealId,conversion?.media,costIssue?.companyId))&&
        header(await page(current.db,dealId,null))===work.version&&
        await reader.revision(director,dealId,period)===revision)
      const confirm=()=>{
        check(reader.issuedCosts===issued&&reader.exclusion===exclusion)
        verifyExclusion?.()
        issue?.confirm()
        verifyOwner?.()
        if(reorder)check(reorder.current())
        latest?.confirm()
        confirmHistory()
        verify?.()
        partner?.confirm()
        requireActive(invalidated,withdrawn)
        check(report.invalidated===invalidated&&history.invalidated===withdrawn&&
          stamp===stableRecord(report)&&salesStamp===stableRecord(history))
      }
      confirm()
      // One confirmed product cannot establish a self-service repeat for
      // all lines on a mixed invoice.
      const registered=route.orders[index].channel
      const channel=registered==='self'&&bill.lines.length!==1?'unknown':registered
      const complete=result.grossProfitJpy!==null&&work.values.actualJpy!==null&&
        channel!=='unknown'&&route.acquired!=='unknown'
      const view={...restricted,status:complete?'read':'partial',period,state:sale.state,
        acquired:route.acquired,channel,orderedGrossJpy:result.orderedGrossJpy,returnedNetJpy:sale.returnedNetJpy,
        bookedJpy:result.bookedJpy,grossProfitJpy:result.grossProfitJpy,...work.values,
        next:complete?null:'未計測の売上・原価・経路と作業記録を確認'} as const
      return {view,order,sale,expenses:selected.expenses,confirm,partner,recheckRepeat:issue?.recheckRepeat,
        creative:report.creative,partnerEntries:report.partner?.entries}
    }catch{return null}
  }
}

export function createCaseOutcome(reader:CaseOutcomeReader|null=null,identify=staffForLeads){
  const read=source(reader,identify)
  return async(dealId:string,period:Period)=>{
    const posted=await read(dealId,period)
    if(!posted)return hold
    try{posted.confirm();return posted.view}catch{return hold}
  }
}

// Called only inside the signed-in director's handoff. Retain the original
// privately for projectOutcome, never expose the agreement or a partner name.
export async function readCampaignPosting(reader:CaseOutcomeReader,identify:typeof staffForLeads,input:Conversion,
  usage?:()=>Promise<readonly NonNullable<SalesQuota['expense']>[]>){
  const key=structuredClone(input)
  const {executedAt,observedAt}=key.media
  const period={from:dateInJapan(new Date(executedAt)),through:dateInJapan(new Date(observedAt))}
  const posted=await source(reader,identify,key)(key.ref.dealId,period)
  check(posted&&posted.view.status==='read'&&posted.sale.state==='recognized'&&posted.expenses&&
    posted.sale.bookedJpy!==null&&posted.sale.costJpy!==null&&posted.view.minutes!==null)
  const {sale,expenses,order,confirm,partner:review}=posted
  // One signed allocation per ledger line. Never subtract a model, media
  // or partner cost a second time if the statement includes it in gross.
  const {creative}=posted
  const reconcileUsage=async()=>{
    // A partner split needs the signed partition of the remaining entries.
    // Unbound media or draft totals could contain the very same payment.
    if(!usage&&!creative){check(!review);return}
    check(usage&&creative&&creative.media.length)
    const charges=await usage()
    confirm()
    check(charges.length&&charges.length===creative.drafts.length&&
      charges.at(-1)?.requestId===key.media.requestId)
    const lines=new Map(expenses.map(e=>[e.id,e]))
    check(lines.size===expenses.length)
    for(const entry of posted.partnerEntries??[])check(lines.delete(entry.expenseId))
    function sum(entries:readonly ExpenseLine[]){
      let total=0,additional=0
      for(const {expenseId,basis} of entries){
        const line=lines.get(expenseId)
        check(line&&line.basis===basis&&line.jpy!==null&&amount(line.jpy)&&lines.delete(expenseId))
        total+=line.jpy
        if(basis==='additional')additional+=line.jpy
      }
      check(amount(total))
      return {total,additional}
    }
    // Reserve the execution receipt alongside each individual draft receipt.
    // The final observation checks these against all referral/payment proofs.
    check(key.media.evidenceId.trim()&&key.media.evidenceId.trim()===key.media.evidenceId)
    const evidence=new Set([key.media.evidenceId])
    for(const charge of charges){
      const entry=creative.drafts.find(e=>e.requestId===charge.requestId)
      check(entry&&charge.ownerId===key.ownerId&&charge.confirmed===true&&
        charge.evidenceId.trim()&&charge.evidenceId.trim()===charge.evidenceId&&
        !evidence.has(charge.evidenceId)&&entry.evidenceId===charge.evidenceId&&
        amount(charge.revision)&&charge.revision>0&&entry.revision===charge.revision&&
        charge.amountJpy!==null&&lines.get(entry.expenseId)?.jpy===charge.amountJpy)
      evidence.add(charge.evidenceId)
    }
    if(review)check(!evidence.has(review.evidenceId)&&sale.allocations.every(row=>
      [row.confirmationId,row.scheduleId,row.receiptId].every(id=>id===undefined||!evidence.has(id))))
    const model=sum(creative.drafts),media=sum(creative.media)
    // The acquisition ledger must be partitioned completely. An unbound
    // line (even a zero) is not evidence for any approved expense category.
    check(!lines.size)
    return {model,media,evidence(){confirm();return [...evidence]}}
  }
  const usageCosts=await reconcileUsage()
  // Issued costs require a signed conversion. Finish its owner, revision
  // and usage reads before checking the sales-side order one last time.
  if(posted.recheckRepeat){
    confirm()
    await posted.recheckRepeat()
    confirm()
  }
  reader.keepPosting?.(confirm)
  const model=usageCosts?.model.additional,media=usageCosts?.media.additional
  const partner=review&&{
    evidence(){confirm();return review.evidenceId},
    measured(...args:Parameters<typeof review.measured>){
      confirm()
      check(args[0].actorId===key.directorId&&args[2].modelJpy===model&&args[2].paidMediaJpy===media)
      return review.measured(...args)
    },
  }
  return {confirm,partner,usageCosts,values:{bookedJpy:sale.bookedJpy,returnedNetJpy:sale.returnedNetJpy,costJpy:sale.costJpy,
    caseMinutes:posted.view.minutes,humanSeconds:null},
    match(facts:Outcome,entries:typeof expenses|null){
      confirm()
      check(same(entries,expenses)&&same(facts.ref,sale.ref)&&same(facts.lead,sale.lead)&&
        same(facts.order,sale.order)&&same(facts.link,sale.link)&&same(facts.allocations,sale.allocations)&&
        same(facts.referralReview,sale.referralReview)&&
        facts.state===sale.state&&facts.wonOn===sale.wonOn&&facts.first===sale.first&&
        facts.bookedJpy===sale.bookedJpy&&facts.returnedNetJpy===sale.returnedNetJpy&&
        facts.costJpy===sale.costJpy&&facts.freightNetJpy===sale.freightNetJpy)
      return order
    }}
}
export type CampaignPosting=Awaited<ReturnType<typeof readCampaignPosting>>
