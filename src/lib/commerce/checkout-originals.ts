import { sameProduct, type DesignRef, type ProductKey } from '../contracts/catalog'
import { stableStamp, type Shop } from './checkout'
import { bindCustomerCheckout, type CheckoutCase, type CheckoutSession } from './customer-checkout'
import { assigned } from './draft'
import { amount } from './forecast'
import { validDeadline } from './period'
import { portalReader, type PortalPurchaseRecord } from './portal-checkout'
import type { PortalPublications } from './portal-originals'

type Sql=Parameters<Parameters<PortalPublications['ownerDb']>[1]>[0]
type Assignment=CheckoutCase['assignment']
type Review=NonNullable<PortalPurchaseRecord['review']>
type Delivery=Pick<Shop,'addressId'|'rates'|'plans'|'storage'|'deliveryPriceRevision'|'invoiceTaxPercent'>
type Subject=Readonly<{assignment:Assignment;reviewRevision:string;purpose:'purchase'|'quote'}>
type Offer=Shop['offer']

// The decision retains the approved projection, including the selected tiers.
// It cannot be reconstructed from the latest price or the uploaded artwork.
export type CheckoutRecords={
  purchase:PortalPurchaseRecord & Readonly<{dealUpdatedAt:string;review:null|(
    Review & {offers:readonly Offer[]}
  )}>
  catalog:Pick<Offer,'product'|'packing'>
  pricing:NonNullable<Offer['price']>
  rights:Subject & {design:DesignRef}
  delivery:Subject & ProductKey & {terms:Delivery}
  factory:Subject & {offer:Offer}
}

// Only the owner-bound server can supply these independent current sets.
// Include withdrawals. Invalidate on any replacement through the last read.
// No authority is inferred from #9 visibility or from catalog publication.
export type CheckoutPage<T>=Readonly<{
  complete:true;revision:string;status:'approved'|'withdrawn'|'pending'
  validFrom:string;validUntil:string;invalidated:AbortSignal;rows:readonly T[]
}>
export interface CheckoutPublications extends Pick<PortalPublications,'ownerDb'|'now'>{
  current<K extends keyof CheckoutRecords>(sql:Sql,kind:K,dealId:string):Promise<CheckoutPage<CheckoutRecords[K]>|null>
}

export const checkoutBuyerSql=`select p.id as "actorId",p.client_id as "clientId",d.id as "dealId",
  to_jsonb(d.updated_at) as "dealUpdatedAt"
  from public.profiles p join public.deals d on d.client_id=p.client_id
  where p.id=auth.uid() and p.role='client' and p.client_id=public.my_client_id()
    and d.id=$1 and p.client_id=$2 and p.id=$3 and d.archived_at is null and d.simple_status='quoting'
    and current_setting('transaction_isolation')='read committed' limit 2`

const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
function check(ok:unknown):asserts ok{if(!ok)throw Error('案件と購入条件の再確認が必要です')}
function one<T>(rows:readonly T[],matches:(v:T)=>boolean){
  const selected=rows.filter(matches)
  check(selected.length===1)
  return selected[0]
}

/** One server session per displayed checkout. No request creation or payment. */
export function bindOwnerCheckout(db:CheckoutSession,dealId:string,host?:CheckoutPublications|null){
  const quote={state:'quote',reason:'購入審査と利用権・見積条件を再確認してください'} as const
  let clock=-Infinity,live:(()=>void)|undefined,inspected=false
  const now=()=>{
    const n=host?.now()
    check(n!==undefined&&Number.isSafeInteger(n)&&n>=clock)
    return clock=n
  }
  const checkout=bindCustomerCheckout(()=>db,dealId,host?{
    now,
    async current(owner,id,deal){
      check(deal&&id===dealId)
      const signals:AbortSignal[]=[],editions:unknown[]=[]
      let until=Infinity,done=false,validated=false
      const active=()=>check(now()<until&&signals.every(s=>!s.aborted))
      const result=await host.ownerDb(owner,async sql=>{
        check(!done)
        const buyer=async()=>{
          const {rows}=await sql.query<Assignment & {dealUpdatedAt:string}>(checkoutBuyerSql,[id,owner.clientId,owner.actorId])
          check(rows.length===1&&rows[0].actorId===owner.actorId&&rows[0].clientId===owner.clientId&&
            rows[0].dealId===id&&validDeadline(rows[0].dealUpdatedAt))
          return rows[0].dealUpdatedAt
        }
        const updated=await buyer()
        const read=async<K extends keyof CheckoutRecords>(kind:K):Promise<readonly CheckoutRecords[K][]>=>{
          const page=await host.current(sql,kind,id)
          check(page?.complete===true&&Array.isArray(page.rows)&&page.invalidated instanceof AbortSignal&&
            page.status==='approved'&&typeof page.revision==='string'&&page.revision.trim()&&
            validDeadline(page.validFrom)&&validDeadline(page.validUntil)&&Date.parse(page.validFrom)<=now())
          signals.push(page.invalidated)
          until=Math.min(until,Date.parse(page.validUntil))
          active()
          editions.push([kind,page.revision,page.validFrom,page.validUntil])
          return structuredClone(page.rows)
        }
        const purchase=one(await read('purchase'),()=>true)
        const {assignment,review}=purchase
        const unavailable:CheckoutCase={source:'record',scope:owner,deal,assignment,choices:[],review:null}
        check(purchase.source==='record'&&assigned(unavailable)&&updated===purchase.dealUpdatedAt&&Date.parse(updated)<=now())
        const resolve=async():Promise<CheckoutCase|null>=>{
          if(!review||review.purpose!=='purchase'||review.status!=='approved')return unavailable
          check(same(assignment,review.assignment)&&review.revision?.trim()&&review.lines.length)
          const subject=(row:Subject)=>row.purpose==='purchase'&&same(row.assignment,assignment)&&row.reviewRevision===review.revision
          const rights=await read('rights')
          const deliveries=await read('delivery')
          for(const line of review.lines){
            const {design,addressId,rates,plans,storage,deliveryPriceRevision,invoiceTaxPercent}=line
            const grant=one(rights,row=>row.design.id===design.id)
            const delivery=one(deliveries,row=>sameProduct(row,design)&&row.terms.addressId===addressId)
            check(subject(grant)&&design.rights==='cleared'&&same(grant.design,design)&&subject(delivery)&&
              same(delivery.terms,{addressId,rates,plans,storage,deliveryPriceRevision,invoiceTaxPercent})&&
              amount(rates.direct)&&amount(rates.taxPercent)&&rates.taxPercent<=100)
          }
          const catalog=await read('catalog'),prices=await read('pricing')
          const reader=portalReader({
            purchase:async()=>purchase,
            async offer(_,key){
              const {product,packing}=one(catalog,row=>sameProduct(row.product,key))
              const price=one(prices,row=>sameProduct(row,key))
              const frozen=one(review.offers,row=>sameProduct(row.product,key))
              const ids=new Set(review.lines.filter(l=>sameProduct(l.design,key)).flatMap(l=>l.quoteIds))
              const tiers=price.tiers.filter(t=>ids.has(t.quoteId))
              check(validDeadline(price.expiresAt)&&same(frozen,{product,packing,price:{...price,tiers}}))
              until=Math.min(until,Date.parse(price.expiresAt))
              active()
              return {product,packing,price}
            },
            async readFactoryOffer(ref){
              const row=one(await read('factory'),r=>r.offer.price?.factoryReviewId===ref)
              return subject(row)?row.offer:null
            },
          },now)
          const ctx=await reader.current(owner,id,deal)
          if(!ctx?.review)return ctx
          // Also bind the private editions stripped by the buyer projection.
          return {...ctx,review:{...ctx.review,revision:stableStamp([updated,editions,review.revision])}}
        }
        const ctx=await resolve()
        check(await buyer()===updated)
        active()
        done=true
        return ctx
      },()=>{check(done&&!validated);active();validated=true})
      check(validated)
      live=active
      return result
    },
  }:null)
  return {
    async inspect(){
      inspected=false
      const result=await checkout.inspect()
      if(result.state!=='approved')return result
      try{check(live);live();inspected=true;return result}catch{return quote}
    },
    async prepare(...args:Parameters<typeof checkout.prepare>){
      if(!inspected||!live)return quote
      const inspectedVersion=live
      inspected=false
      try{
        inspectedVersion()
        const result=await checkout.prepare(...args)
        if(result.state!=='prepared')return result
        inspectedVersion()
        live()
        inspected=true
        return result
      }catch{return quote}
    },
  }
}
