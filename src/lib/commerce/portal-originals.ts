// Private composition only. No request can choose a target, authority or DB.
import type { ClientScope } from '../contracts/work'
import { sameBuyer, stableStamp } from './checkout'
import type { CustomerReorderAdapter } from './customer-reorder'
import { beginDelivery } from './delivered-source'
import { requestNumber } from './draft'
import { createPricedPortalIssuer, type PortalPricingRecords, type PortalPricingSource } from './portal-pricing'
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
  assignment(sql:Sql,owner:ClientScope,sourceId:string):Promise<Pinned<'assignment'>|null>
  adoption:Read<'adoption'>
  pricing:Read<'pricing'>
  reuse:Read<'reuse'>
}

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('購入確認の原本を取得できません')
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
    const signals:AbortSignal[]=[]
    return createPricedPortalIssuer({
      now:()=>source.now(),
      ownerDb:(buyer,operate)=>source.ownerDb(buyer,operate),
      async target(sql,buyer,sourceId){
        const row=current(await source.assignment(sql,buyer,sourceId),signals)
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
        const snapshot=stableStamp([assignment,initial])
        // Rebuild the public inspection stamp independently of the locked
        // confirmation. customer-reorder compares it before and after work.
        const visible=await beginDelivery(await session(),key.sourceId)
        check(sameBuyer(visible.owner,buyer)&&visible.orderId===key.orderId&&visible.line.agreement===key.agreementId)
        const inspectionEdition=await inspection()
        return {...initial,assignment,stamp:visible.stamp,inspectionEdition,invalidated:AbortSignal.any(signals),
          async recheck(){
            const latest=current(await source.assignment(sql,buyer,key.sourceId),signals)
            check(stableStamp([latest])===stableStamp([assignment]))
            const final=await read()
            check(stableStamp([latest,final])===snapshot&&signals.every(signal=>!signal.aborted))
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
