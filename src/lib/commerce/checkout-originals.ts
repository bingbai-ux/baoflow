import { sameProduct, type DesignRef, type ProductKey } from '../contracts/catalog'
import { sameBuyer, stableStamp, type Shop } from './checkout'
import { initialConfirmation, matchInspection, type InitialCustody, type InitialInspection } from './checkout-custody'
import { readInitialReceipt, type InitialReceiptRecovery, type InitialReceiptTicket } from './checkout-recovery'
import { bindCustomerCheckout, checkoutBuyer, type CheckoutCase, type CheckoutIssuer, type CheckoutSession } from './customer-checkout'
import { assigned, requestNumber, reviewFingerprint } from './draft'
import { amount } from './forecast'
import { validDeadline } from './period'
import type { BuyerDemandSources } from './purchase-comparison'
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
    Review & {offers:readonly Offer[];inspection?:InitialInspection}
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
  recovery?:InitialReceiptRecovery
  custody?(sql:Sql,owner:CheckoutCase['scope'],dealId:string):Promise<InitialCustody|null>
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

// Compare the delivery selected at review, including the destination even
// when the destination change leaves the shipping charge unchanged.
export function matchesCheckoutDelivery(row:ProductKey & {terms:Delivery},line:Review['lines'][number]){
  const {design,addressId,rates,plans,storage,deliveryPriceRevision,invoiceTaxPercent}=line
  return sameProduct(row,design)&&same(row.terms,{addressId,rates,plans,storage,deliveryPriceRevision,invoiceTaxPercent})&&
    amount(rates.direct)&&amount(rates.taxPercent)&&rates.taxPercent<=100
}

async function assignmentDate(sql:Sql,owner:CheckoutCase['scope'],id:string){
  const {rows}=await sql.query<Assignment & {dealUpdatedAt:string}>(checkoutBuyerSql,[id,owner.clientId,owner.actorId])
  check(rows.length===1&&rows[0].actorId===owner.actorId&&rows[0].clientId===owner.clientId&&
    rows[0].dealId===id&&validDeadline(rows[0].dealUpdatedAt))
  return rows[0].dealUpdatedAt
}

type Custody=Awaited<ReturnType<typeof initialConfirmation>>
const held={state:'held'} as const
const lookup={state:'lookup'} as const

/** Without an authenticated proof and a transactional issuer, preview only. */
export function bindOwnerCheckout(db:CheckoutSession,dealId:string,host?:CheckoutPublications|null,demand?:BuyerDemandSources){
  const quote={state:'quote',reason:'購入審査と利用権・見積条件を再確認してください'} as const
  let clock=-Infinity,live:(()=>void)|undefined,inspected=false
  const now=()=>{
    const n=host?.now()
    check(n!==undefined&&Number.isSafeInteger(n)&&n>=clock)
    return clock=n
  }
  const custody=host?.custody,recovery=host?.recovery
  let attempted:InitialReceiptTicket|undefined
  let bound:CheckoutCase['scope']|undefined,basis:Custody['basis']|undefined
  type Publication=Readonly<{invalidated:AbortSignal;untilMs:number}>
  let publication:Publication|undefined
  let displayed:{version:string;fingerprint:string;basis:Custody['basis'];active:()=>void;publication?:Publication}|undefined
  // A request number alone does not identify the displayed terms. Retain
  // the original issuer and both proofs even if the write reply is lost.
  function remember(ticket:InitialReceiptTicket){
    check(!attempted||same(attempted,ticket))
    attempted??=Object.freeze(ticket)
  }
  async function within<T>(owner:CheckoutCase['scope'],id:string,deal:CheckoutCase['deal']|undefined,
    run:(ctx:CheckoutCase|null,slot?:Custody)=>Promise<T>,previous?:()=>void){
      check(host&&deal&&id===dealId&&host.custody===custody&&(!bound||sameBuyer(bound,owner)))
      bound=owner
      let verifyProof:(()=>void)|undefined
      const signals:AbortSignal[]=[],editions:unknown[]=[]
      let until=Infinity,done=false,validated=false
      const active=()=>{
        previous?.()
        verifyProof?.()
        check(host.custody===custody&&now()<until&&signals.every(s=>!s.aborted))
      }
      const result=await host.ownerDb(owner,async sql=>{
        check(!done)
        const buyer=()=>assignmentDate(sql,owner,id)
        const updated=await buyer()
        let factoryPage:string|undefined
        const read=async<K extends keyof CheckoutRecords>(kind:K):Promise<readonly CheckoutRecords[K][]>=>{
          const page=await host.current(sql,kind,id)
          check(page?.complete===true&&Array.isArray(page.rows)&&page.invalidated instanceof AbortSignal&&
            page.status==='approved'&&typeof page.revision==='string'&&page.revision.trim()&&
            validDeadline(page.validFrom)&&validDeadline(page.validUntil)&&Date.parse(page.validFrom)<=now())
          signals.push(page.invalidated)
          until=Math.min(until,Date.parse(page.validUntil))
          active()
          const edition=[kind,page.revision,page.validFrom,page.validUntil]
          editions.push(edition)
          if(kind==='factory'){
            const version=stableStamp([edition,page.rows])
            check(!factoryPage||factoryPage===version)
            factoryPage=version
          }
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
            const {design,addressId}=line
            const grant=one(rights,row=>row.design.id===design.id)
            const delivery=one(deliveries,row=>sameProduct(row,design)&&row.terms.addressId===addressId)
            check(subject(grant)&&design.rights==='cleared'&&same(grant.design,design)&&subject(delivery)&&
              matchesCheckoutDelivery(delivery,line))
          }
          const catalog=await read('catalog'),prices=await read('pricing')
          const factoryOffer=async(ref:string)=>{
            const row=one(await read('factory'),r=>r.offer.price?.factoryReviewId===ref)
            check(subject(row))
            return row.offer
          }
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
            readFactoryOffer:factoryOffer,
          },now)
          const ctx=await reader.current(owner,id,deal)
          if(!ctx?.review)return ctx
          // Also bind the private editions stripped by the buyer projection.
          return {...ctx,review:{...ctx.review,revision:stableStamp([updated,editions,review.revision])},
            // The independent answer covers a complete price book. Recheck
            // that exact publication, then return only the approved tiers.
            async readFactoryOffer(ref,assigned){
              check(factoryPage&&assigned.dealId===id&&sameBuyer(assigned.scope,owner))
              const {offer}=one(ctx.choices,s=>s.offer.price?.factoryReviewId===ref)
              const full=await factoryOffer(ref)
              check(offer.price&&full.price)
              const ids=new Set(offer.price.tiers.map(t=>t.quoteId))
              return {...full,price:{...full.price,tiers:full.price.tiers.filter(t=>ids.has(t.quoteId))}}
            },
          }
        }
        let ctx=await resolve()
        let slot:Custody|undefined
        if(custody&&ctx?.review){
          const locked=await custody.call(host,sql,owner,id)
          check(locked&&review?.inspection&&typeof locked.save==='function'&&typeof locked.cancel==='function')
          const proof=locked.inspection
          const observed=ctx
          const ownerEdition=locked.ownerEdition
          const {validFrom,validUntil,invalidated}=proof
          verifyProof=()=>{
            check(locked.ownerEdition===ownerEdition&&locked.issuerId===proof.issuerId&&locked.inspectionEdition===proof.inspectionEdition&&
              proof===locked.inspection&&proof.invalidated===invalidated&&
              proof.validFrom===validFrom&&proof.validUntil===validUntil)
            matchInspection(proof,review.inspection,observed,now())
          }
          verifyProof()
          signals.push(proof.invalidated)
          until=Math.min(until,Date.parse(proof.validUntil))
          const revision=stableStamp([ctx.review.revision,review.inspection,proof.validFrom,proof.validUntil,
            ...(ownerEdition===undefined?[]:[ownerEdition])])
          ctx={...ctx,review:{...ctx.review,revision}}
          slot=await initialConfirmation(locked,ctx,now,active)
          // draftReceiver takes synchronous snapshots before and after
          // staging. Only this transaction's pinned factory page qualifies.
          const ref=ctx.choices[0].offer.price?.factoryReviewId
          if(ref){
            slot.tx.factoryVersions=(ids,assigned)=>{
              active()
              check(factoryPage&&assigned.dealId===id&&sameBuyer(assigned.scope,owner)&&same(ids,[ref]))
              return new Map([[ref,factoryPage]])
            }
          }
        }
        active()
        const value=await run(ctx,slot)
        check(await buyer()===updated)
        active()
        done=true
        return value
      },()=>{check(done&&!validated);active();validated=true})
      check(validated)
      return {result,active,publication:demand?.originals?{invalidated:AbortSignal.any(signals),untilMs:until}:undefined}
  }
  const issuer:CheckoutIssuer|null=custody?{
    source:'record',issueWithDraft:true,
    async transact(owner,id,run,deal){
      check(live)
      return (await within(owner,id,deal,async(_,slot)=>{
        check(slot&&!slot.existing)
        return run(slot.tx)
      },live)).result
    },
  }:null
  const checkout=bindCustomerCheckout(()=>db,dealId,host?{
    now,
    comparisonReview(){
      const prior=displayed?.publication
      return prior&&publication?{invalidated:AbortSignal.any([prior.invalidated,publication.invalidated]),
        untilMs:Math.min(prior.untilMs,publication.untilMs)}:publication
    },
    async current(owner,id,deal){
      const {result,active,publication:latest}=await within(owner,id,deal,async(ctx,slot)=>{
        check(!attempted&&!slot?.existing)
        basis=slot?.basis
        return ctx
      })
      // Later estimates must not replace the revocation signals attached to
      // the displayed purchase, even when a publisher reissues the same terms.
      const retained=displayed?.active
      publication=latest
      live=retained?()=>{retained();active()}:active
      return result
    },
  }:null,issuer,demand,withUsage)
  // A lost reply pins this session's attempt. A new session requires
  // the owner's retained ticket. Never use the current purchase to find it.
  async function receipt(){
    checkout.retireComparison()
    try{
      check(host&&recovery&&host.recovery===recovery)
      const {owner}=await checkoutBuyer(db,dealId)
      check(!bound||sameBuyer(bound,owner))
      bound=owner
      let entered=false,validated=false
      let ready:Awaited<ReturnType<typeof readInitialReceipt>>|undefined
      const active=()=>{
        check(ready&&host?.recovery===recovery)
        ready.active()
      }
      await host.ownerDb(owner,async sql=>{
        check(!entered)
        entered=true
        const before=await assignmentDate(sql,owner,dealId)
        const read=await readInitialReceipt(recovery,sql,owner,dealId,now,attempted)
        check(sameBuyer((await checkoutBuyer(db,dealId)).owner,owner)&&await assignmentDate(sql,owner,dealId)===before)
        await read.recheck()
        ready=read
      },()=>{check(!validated);active();validated=true})
      check(validated&&ready)
      active()
      remember(ready.ticket)
      return ready.result
    }catch{return lookup}
  }
  // Cancellation still needs the current inspection, terms and authority.
  // A lookup grant is never sufficient to modify the original.
  async function cancel(cancelId:string){
    try{
      const {owner,deal}=await checkoutBuyer(db,dealId)
      const {result,active}=await within(owner,dealId,deal,async(_,slot)=>{
        check(slot?.existing?.requestId===cancelId&&sameBuyer((await checkoutBuyer(db,dealId)).owner,owner))
        remember({...slot.basis,requestId:cancelId,proof:slot.existing.proof})
        await slot.cancel(cancelId)
        return {state:'cancelled',requestId:cancelId} as const
      })
      active()
      return result
    }catch{return lookup}
  }
  let pending=false
  const {statement,readStatement}=checkout
  async function withUsage<T>(run:()=>Promise<T>,saving=false){
    const held={state:'held'} as const
    if(!inspected||!live||pending||attempted)return held
    const previous=live
    let started=false
    try{
      previous()
      started=true
      const result=await run()
      if(!saving&&(!inspected||pending||attempted))return held
      previous()
      live()
      return result
    }catch{return started&&saving?{state:'recheck'} as const:held}
  }
  return {
    ...(checkout.openComparison?{openComparison:checkout.openComparison}:{}),
    ...(issuer||recovery?{receipt}:{}),
    ...(issuer?{
      async accept(version:string){
        if(pending||attempted)return lookup
        if(!inspected||!live||!displayed||displayed.version!==version||
          !checkout.preparedFor(displayed.fingerprint))return held
        const {fingerprint}=displayed
        pending=true
        try{
          live()
          const requestId=crypto.randomUUID()
          remember({...displayed.basis,requestId,proof:fingerprint})
          const result=await checkout.accept(requestId,fingerprint)
          return result.state==='review'?{state:'review',requestId:result.requestId} as const:result
        }catch{checkout.retireComparison();return lookup}
      },
      async cancel(requestId:string){
        if(!requestNumber(requestId))return held
        pending=true
        checkout.retireComparison()
        return cancel(requestId)
      },
    }:{}),
    async inspect(){
      displayed=undefined
      inspected=false
      const result=await checkout.inspect()
      if(result.state!=='approved')return result
      try{check(live);live();inspected=true;return result}catch{return quote}
    },
    async compare(...args:Parameters<typeof checkout.compare>){
      if(!inspected||!live||pending||attempted)return quote
      const previous=live
      try{
        previous()
        const result=await checkout.compare(...args)
        previous()
        live()
        if(result.state==='blocked')checkout.retireComparison()
        return result
      }catch{checkout.retireComparison();return quote}
    },
    ...(statement?{statement:(...args:Parameters<typeof statement>)=>
      withUsage(()=>statement(...args),args[1]?.kind!=='read')}:{}),
    ...(!statement&&readStatement?{async readStatement(...args:Parameters<typeof readStatement>){
      const result=await withUsage(()=>readStatement(...args))
      if(result.state!=='read')checkout.retireComparison()
      return result
    }}:{}),
    async prepare(...args:Parameters<typeof checkout.prepare>){
      if(!inspected||!live)return quote
      const inspectedVersion=live
      const previous=displayed?.version
      inspected=false
      displayed=undefined
      try{
        inspectedVersion()
        const result=await checkout.prepare(...args)
        if(result.state!=='prepared')return result
        if(issuer){
          check(basis)
          const original=basis
          const version=await reviewFingerprint({stamp:stableStamp([original.approval,result.fingerprint])})
          displayed={version,fingerprint:result.fingerprint,basis:original,active:live,publication}
        }
        inspectedVersion()
        live()
        inspected=true
        return displayed?{...result,fingerprint:displayed.version}:result
      }catch{displayed=undefined;return quote}
      finally{if(!inspected||previous&&previous!==displayed?.version)checkout.retireComparison()}
    },
  }
}
