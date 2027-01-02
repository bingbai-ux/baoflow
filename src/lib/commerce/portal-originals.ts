// Private composition only. No request can choose a target, authority or DB.
import type { ClientScope } from '../contracts/work'
import { sameBuyer, stableStamp } from './checkout'
import type { CustomerReorderAdapter } from './customer-reorder'
import { beginDelivery } from './delivered-source'
import { requestNumber } from './draft'
import { validDeadline } from './period'
import { createPricedPortalIssuer, type PortalDestination, type PortalPricingRecords, type PortalPricingSource } from './portal-pricing'
import { createPortalReorderAction } from './portal-reorder'

type Session=Parameters<typeof createPortalReorderAction>[0]
type Args=Parameters<PortalPricingSource['originals']>
type Sql=Args[0]
type Key=Args[2]
type Records=PortalPricingRecords
type Subject=NonNullable<Records['adoption']>['subject']
type Snapshot<T>=Readonly<{record:T;invalidated:AbortSignal}>
type Pinned<K extends keyof Records>=Snapshot<NonNullable<Records[K]>>
type Read<K extends keyof Records>=(sql:Sql,owner:ClientScope,subject:Subject)=>Promise<Pinned<K>|null>

// Each provider must lock its own current record through the enclosing
// ownerDb commit. Invalidate even a temporary withdrawal or replacement.
// The key narrows the search. It must not populate a missing record.
export interface PortalOwnerSource extends Pick<PortalPricingSource,'ownerDb'|'now'> {
  assignment(sql:Sql,owner:ClientScope,sourceId:string):Promise<(Pinned<'assignment'> & {destination?:PortalDestination})|null>
  adoption:Read<'adoption'>
  pricing:Read<'pricing'>
  reuse:Read<'reuse'>
}

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('購入確認の原本を取得できません')
}

// Verify the customer who approved the active quotation before consulting
// any private directory. #9 purchase_confirmation subsequently locks this
// approval, the paid invoice, the delivered order and the quoting target.
// A parent_deal_id or another open quotation is not an assignment.
export const portalBuyerSql=`select p.id as "actorId",p.client_id as "clientId",d.id as "sourceId",
  a.id as "agreementId",q.snapshot->>'revision' as "agreementRevision",to_jsonb(a.expires_at) as "agreementUntil"
  from public.profiles p join public.deals d on d.client_id=p.client_id
  join public.client_document_packets q on q.deal_id=d.id and q.client_id=p.client_id
  join public.client_document_responses r on r.packet_id=q.id and r.created_by=p.id
  join public.order_agreements a on a.deal_id=d.id and a.status='agreed'
    and a.id::text=q.snapshot->>'agreement_id' and a.snapshot->>'revision'=q.snapshot->>'revision'
  where p.id=auth.uid() and p.role='client' and p.client_id=public.my_client_id()
    and d.id=$1 and p.client_id=$2 and p.id=$3 and d.archived_at is null and d.simple_status='delivered'
    and q.document_type='quotation' and q.status='active' and r.decision='approved'
    and current_setting('transaction_isolation')='read committed' limit 2`

export type PortalPublicationRecords={ [K in 'destination'|'adoption'|'pricing'|'reuse']:NonNullable<Records[K]> }
// A private host binds Auth, pins the complete current set (including
// withdrawals) and invokes validate synchronously immediately before commit.
// These four publications are not supplied by the #9 checkout command.
export interface PortalPublications{
  now():number
  ownerDb<T>(owner:ClientScope,run:(sql:Sql)=>Promise<T>,validate:()=>void):Promise<T>
  current<K extends keyof PortalPublicationRecords>(sql:Sql,kind:K,sourceId:string):Promise<Readonly<{
    complete:true;rows:readonly PortalPublicationRecords[K][];invalidated:AbortSignal
  }>|null>
}

export function createPortalOwnerSource(host:PortalPublications):PortalOwnerSource{
  const transactions=new WeakMap<Sql,{owner:ClientScope;subject?:Subject;watch:(signal:AbortSignal,until:number)=>void}>()
  const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
  async function read<K extends keyof PortalPublicationRecords>(sql:Sql,owner:ClientScope,kind:K,sourceId:string,subject?:Subject){
    const tx=transactions.get(sql)
    check(tx&&sameBuyer(tx.owner,owner)&&requestNumber(sourceId)&&
      (kind==='destination'||subject&&tx.subject&&same(subject,tx.subject)))
    const page=await host.current(sql,kind,sourceId)
    check(page?.complete===true&&Array.isArray(page.rows)&&page.rows.length===1)
    const record:PortalPublicationRecords[K]=structuredClone(page.rows[0])
    const now=host.now()
    check(record.status==='approved'&&validDeadline(record.validFrom)&&validDeadline(record.validUntil)&&
      Number.isSafeInteger(now)&&Date.parse(record.validFrom)<=now&&now<Date.parse(record.validUntil)&&
      (!subject||same(record.subject,subject)))
    // A price already expired at read time is quote-only. An active price
    // expiring while a draft is staged must still roll back before commit.
    const offer='price' in record?Date.parse(record.price.expiresAt):NaN
    tx.watch(page.invalidated,Math.min(Date.parse(record.validUntil),offer>now?offer:Infinity))
    return {record,invalidated:page.invalidated}
  }
  return {
    now:()=>host.now(),
    async ownerDb(owner,run){
      check(typeof window==='undefined'&&owner.role==='client')
      const signals:AbortSignal[]=[]
      let last=host.now(),expires=Infinity,returned=false,validated=false
      const active=()=>{
        const now=host.now()
        check(Number.isSafeInteger(now)&&now>=last&&now<expires&&signals.every(s=>!s.aborted))
        last=now
      }
      const result=await host.ownerDb(owner,async sql=>{
        check(!transactions.has(sql)&&!returned)
        transactions.set(sql,{owner,watch(signal,until){
          check(signal instanceof AbortSignal)
          signals.push(signal)
          expires=Math.min(expires,until)
          active()
        }})
        try{
          const result=await run(sql)
          active()
          returned=true
          return result
        }finally{transactions.delete(sql)}
      },()=>{check(returned&&!validated);active();validated=true})
      check(validated)
      return result
    },
    async assignment(sql,owner,sourceId){
      const tx=transactions.get(sql)
      check(tx&&sameBuyer(tx.owner,owner))
      const {rows}=await sql.query<Omit<Records['assignment'],'dealId'> & Pick<Subject,'agreementId'|'agreementRevision'>
        & {agreementUntil:string}>(
        portalBuyerSql,[sourceId,owner.clientId,owner.actorId])
      check(rows.length===1&&rows[0].actorId===owner.actorId&&rows[0].clientId===owner.clientId&&
        rows[0].sourceId===sourceId&&validDeadline(rows[0].agreementUntil))
      const {record:destination,invalidated}=await read(sql,owner,'destination',sourceId)
      const {assignment,agreementId,agreementRevision}=destination.subject
      check(destination.purpose==='reorder'&&assignment.sourceId===sourceId&&assignment.actorId===owner.actorId&&
        assignment.clientId===owner.clientId&&agreementId===rows[0].agreementId&&agreementRevision===rows[0].agreementRevision)
      tx.watch(invalidated,Date.parse(rows[0].agreementUntil))
      tx.subject=structuredClone(destination.subject)
      return {record:assignment,invalidated,destination}
    },
    adoption:(sql,owner,key)=>read(sql,owner,'adoption',key.assignment.sourceId,key),
    pricing:(sql,owner,key)=>read(sql,owner,'pricing',key.assignment.sourceId,key),
    reuse:(sql,owner,key)=>read(sql,owner,'reuse',key.assignment.sourceId,key),
  }
}

// Compile fixed allowlists once. No bank, supplier price, address or token.
// Do not filter by a requested PO or quote. A second active row must be
// visible to the cardinality check. The proof routine sees this same buyer.
const fields=(alias:string,list:string,json=false)=>list.split(' ').map(key=>
  "'"+key+"',"+alias+(json?"->'"+key+"'":"."+key)).join(',')
export const portalOrderSql=`select jsonb_build_object(
  'deal',jsonb_build_object(${fields('d','id client_id simple_status archived_at')}),
  'agreement',jsonb_build_object(${fields('a','id deal_id seq status expires_at')},
    'snapshot',jsonb_build_object('issuer',jsonb_build_object('id',a.snapshot#>'{issuer,id}'),
      ${fields('a.snapshot','revision lines settlement subtotal_jpy tax_jpy tax_rate total_jpy payment_conditions',true)})),
  'offer',jsonb_build_object(${fields('o','id deal_id status round choices expires_at')},
    'snapshot',jsonb_build_object(${fields('o.snapshot','revision round tax_rate items',true)})),
  'quote',jsonb_build_object(${fields('q','id deal_id status variant_id factory_id spec_revision price_revision quantity quantity_unit selling_price_jpy total_billing_jpy total_billing_tax_jpy')},
    'factory_response',jsonb_build_object('line',jsonb_build_object(
      ${fields("(q.factory_response->'line')",'product_id variant_id spec_revision quantity quantity_unit pcs_per_carton carton_w_cm carton_d_cm carton_h_cm gross_weight_kg',true)}))),
  'variant',jsonb_build_object(${fields('v','id product_id spec_revision quantity_unit specification')}),
  'purchase',jsonb_build_object(${fields('f','id deal_id status factory_id quantity source_quote_id')},
    'snapshot',jsonb_build_object(${fields('f.snapshot','agreement_revision spec_revision variant_id quantity quantity_unit specification pcs_per_carton carton_width_cm carton_depth_cm carton_height_cm gross_weight_kg diagram material',true)}))
  ) as records, public.phase1_proofs(d.id,f.id) as proofs
  from public.deals d
  join public.order_agreements a on a.deal_id=d.id and a.status='agreed'
  join public.price_offers o on o.deal_id=d.id and o.status='approved'
  join public.deal_quotes q on q.deal_id=d.id and q.status='approved'
  join public.deal_product_variants v on v.id=q.variant_id
  join public.deal_products p on p.id=v.product_id and p.deal_id=d.id
  join public.factory_purchase_orders f on f.deal_id=d.id and f.status='ordered'
  where d.id=$1 and d.client_id=$2 and auth.uid()=$3 and public.my_client_id()=d.client_id
    and d.simple_status='delivered' and d.archived_at is null
    and current_setting('transaction_isolation')='read committed'
  limit 2 for share of d,a,o,q,v,p,f nowait`

async function documents(sql:Sql,owner:ClientScope,key:Key){
  const {rows}=await sql.query<{records:Records['records'];proofs:Records['proof'][]}>(
    portalOrderSql,[key.sourceId,owner.clientId,owner.actorId])
  check(rows.length===1)
  const {records,proofs}=rows[0]
  check(Array.isArray(proofs)&&proofs.length===1&&proofs[0]?.role==='client')
  const {deal,agreement,variant,quote,purchase}=records
  check(deal.client_id===owner.clientId&&deal.id===key.sourceId&&agreement.id===key.agreementId&&
    purchase.id===key.orderId&&purchase.source_quote_id===quote.id&&proofs[0].orderId===purchase.id&&
    proofs[0].dealId===deal.id&&proofs[0].variantId===variant.id&&agreement.snapshot.revision)
  return {records,proof:proofs[0]}
}

function current<T extends object>(row:Snapshot<T>|null,signals:AbortSignal[]){
  check(row?.record&&row.invalidated instanceof AbortSignal&&!row.invalidated.aborted)
  signals.push(row.invalidated)
  return structuredClone(row.record)
}

export function createOwnerPortalIssuer(session:Session,source:PortalOwnerSource):CustomerReorderAdapter{
  return {transact(owner,id,run){
    // The initial assignment and all subsequent reads belong to this one
    // transaction, never a process cache or an earlier portal session.
    let fixed:Records['assignment']|undefined
    let destination:PortalDestination|undefined
    const signals:AbortSignal[]=[]
    return createPricedPortalIssuer({
      now:()=>source.now(),
      ownerDb:(buyer,operate)=>source.ownerDb(buyer,operate),
      async target(sql,buyer,sourceId){
        const original=await source.assignment(sql,buyer,sourceId)
        const row=current(original,signals)
        destination=structuredClone(original?.destination)
        check(row.actorId===buyer.actorId&&row.clientId===buyer.clientId&&row.sourceId===sourceId&&
          requestNumber(row.dealId)&&row.dealId!==sourceId)
        fixed=Object.freeze(row)
        return row.dealId
      },
      async originals(sql,buyer,key,inspection){
        const assignment=fixed
        check(assignment&&inspection&&key.dealId===assignment.dealId)
        async function read(){
          const {records,proof}=await documents(sql,buyer,key)
          const {agreement,variant,quote,purchase}=records
          const subject=Object.freeze({assignment:assignment!,orderId:purchase.id,agreementId:agreement.id,
            agreementRevision:agreement.snapshot.revision!,variantId:variant.id,specRevision:variant.spec_revision,quoteId:quote.id})
          const adoption=current(await source.adoption(sql,buyer,subject),signals)
          const pricing=current(await source.pricing(sql,buyer,subject),signals)
          const reuse=current(await source.reuse(sql,buyer,subject),signals)
          return {records,proof,adoption,pricing,reuse}
        }
        const initial=await read()
        const snapshot=stableStamp([assignment,destination,initial])
        // Rebuild the public inspection stamp independently of the locked
        // confirmation. customer-reorder compares it before and after work.
        const visible=await beginDelivery(await session(),key.sourceId)
        check(sameBuyer(visible.owner,buyer)&&visible.orderId===key.orderId&&visible.line.agreement===key.agreementId)
        const inspectionEdition=await inspection()
        return {...initial,assignment,destination,stamp:visible.stamp,inspectionEdition,invalidated:AbortSignal.any(signals),
          async recheck(){
            const fresh=await source.assignment(sql,buyer,key.sourceId)
            const latest=current(fresh,signals)
            check(stableStamp([latest])===stableStamp([assignment]))
            const final=await read()
            check(stableStamp([latest,fresh?.destination,final])===snapshot&&signals.every(signal=>!signal.aborted))
          }}
      },
    }).transact(owner,id,run)
  }}
}

// The standard portal stays read-only until the host has all four sources
// and an authenticated transaction. Never route an incomplete read to a demo.
export function createOwnerPortalAction(session:Session,source:PortalOwnerSource|null){
  return createPortalReorderAction(session,source?createOwnerPortalIssuer(session,source):null)
}
