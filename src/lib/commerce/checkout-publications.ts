// Private first-purchase publications. #9 establishes visibility and the
// quoting case only. An upload, proof or previous sale cannot be a decision.
import type { ClientScope } from '../contracts/work'
import { sameProduct } from '../contracts/catalog'
import { stableStamp } from './checkout'
import type { CheckoutPage, CheckoutPublications, CheckoutRecords } from './checkout-originals'
import type { InitialInspection } from './checkout-custody'
import type { PortalPurchaseRecord } from './portal-checkout'
import type { PortalPricingRecords } from './portal-pricing'

type Sql=Parameters<CheckoutPublications['current']>[0]
type Review=NonNullable<PortalPurchaseRecord['review']>
type Adoption=Pick<NonNullable<PortalPricingRecords['adoption']>,'product'|'factory'>
type Book=Readonly<{factoryId:string;price:CheckoutRecords['pricing']}>
type Subject=Readonly<Omit<CheckoutRecords['rights'],'design'> & {dealUpdatedAt:string}>
type Originals={
  adoption:Adoption;pricing:Book
  rights:Pick<CheckoutRecords['rights'],'design'>
  delivery:Omit<CheckoutRecords['delivery'],keyof Subject>
  factory:Pick<CheckoutRecords['factory'],'offer'> & {factoryId:string}
}
type Approval=Readonly<{
  // Frozen at review, not looked up from today's catalogue. Only tiers
  // explicitly covered by the decision belong in these reviewed books.
  inspection?:InitialInspection
  // Issuance needs all three independent publications. A catalogue-only
  // preview cannot supply them on behalf of the purchase reviewer.
  publishers?:Readonly<{factory:string;delivery:string;quotation?:string}>
  adopted:readonly (Adoption & Pick<Book,'price'>)[]
  editions:Readonly<Record<Exclude<keyof Originals,'factory'>,string> & {factory?:string;quotation?:string}>
}>
export type InitialDecision=Readonly<{
  source:'record';assignment:PortalPurchaseRecord['assignment'];dealUpdatedAt:string
  review:null|(Review & {approval?:Approval})
}>
type Page<T>=CheckoutPage<T>&{readonly subject:Subject}
type Origin=Readonly<{issuerId:string;factoryId:string;factoryReviewId:string}>
type Read<T,Extra=unknown>=(sql:Sql,owner:ClientScope,dealId:string)=>Promise<(Page<T>&Extra)|null>

// Private projection from the assigned quotation reader. No supplier costs,
// contact details or unselected offers belong in this set.
export type InitialCustomerQuotation=Readonly<{
  id:string;deal_id:string;factory_id:string;spec_revision:string;price_revision:string
  quantity:number;quantity_unit:string;moq:number
  selling_price_jpy:number;total_billing_jpy:number;total_billing_tax_jpy:number
}>

// The sale publisher owns the version and validity of the whole selection.
// A tier's price_revision or factory inspection cannot certify this issue.
export type InitialCustomerQuotationPage=CheckoutPage<InitialCustomerQuotation>&Readonly<{
  clientId:string;issuerId:string
}>

// Each provider independently resolves the complete current publication for
// the case, not a requested historical revision. Return null when unknown.
// Pin through ownerDb validation and retire the signal on any replacement.
export interface InitialCheckoutSources extends Pick<CheckoutPublications,'ownerDb'|'now'|'custody'|'recovery'> {
  purchase(sql:Sql,owner:ClientScope,dealId:string):Promise<CheckoutPage<InitialDecision>|null>
  adoption:Read<Originals['adoption']>
  pricing:Read<Originals['pricing']>
  rights:Read<Originals['rights']>
  delivery:Read<Originals['delivery'],{readonly origin?:Origin}>
  factory?:Read<Originals['factory'],{readonly origin?:Origin}>
  // Required for issuance and cancellation. A preview or an independent
  // receipt lookup can run without reading today's customer selling price.
  quotation?(sql:Sql,owner:ClientScope,dealId:string):Promise<InitialCustomerQuotationPage|null>
}

type Target={subject:Subject;approval:Approval}
type Transaction={owner:ClientScope;target?:Target}
const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
function check(ok:unknown):asserts ok{if(!ok)throw Error('初回購入の対象と採用版を確認してください')}
function projection<T,U>(page:CheckoutPage<T>,rows:readonly U[]):CheckoutPage<U>{
  const {complete,status,revision,validFrom,validUntil,invalidated}=page
  return {complete,status,revision,validFrom,validUntil,invalidated,rows}
}

/** Pass the result to bindOwnerCheckout. The existing reader checks the
 * session, exact line/price snapshots, expirations, revocations and totals. */
export function createCheckoutPublications(source:InitialCheckoutSources):CheckoutPublications{
  const active=new WeakMap<Sql,Transaction>()
  async function read<T,U>(sql:Sql,id:string,kind:keyof Originals,provider:Read<T>|undefined,
    project:(row:T,target:Target)=>U){
    const tx=active.get(sql)
    const target=tx?.target
    check(tx&&target&&target.subject.assignment.dealId===id&&provider)
    const page=await provider.call(source,sql,tx.owner,id)
    check(page&&same(page.subject,target.subject)&&page.revision===target.approval.editions[kind]&&
      Array.isArray(page.rows))
    return projection(page,page.rows.map(row=>project(row,target)))
  }
  const handlers:{[K in keyof CheckoutRecords]:(sql:Sql,id:string)=>Promise<CheckoutPage<CheckoutRecords[K]>>}={
    async purchase(sql,id){
      const tx=active.get(sql)
      check(tx&&!tx.target)
      const page=await source.purchase(sql,tx.owner,id)
      check(page&&Array.isArray(page.rows)&&page.rows.length===1)
      const decision:InitialDecision=structuredClone(page.rows[0])
      const {source:origin,dealUpdatedAt,assignment,review}=decision
      const base={source:origin,dealUpdatedAt,assignment}
      check(origin==='record'&&same(assignment,{actorId:tx.owner.actorId,clientId:tx.owner.clientId,dealId:id}))
      if(!review||review.purpose!=='purchase'||review.status!=='approved')return projection(page,[{...base,review:null}])
      const {approval,...record}=review
      check(approval&&same(review.assignment,assignment)&&typeof page.revision==='string'&&page.revision.trim()&&
        approval.adopted.length>0&&
        approval.adopted.every(({product,factory})=>typeof factory.factoryId==='string'&&factory.factoryId.trim()&&
          review.lines.some(line=>sameProduct(line.design,product))))
      tx.target={approval,subject:{assignment,dealUpdatedAt,purpose:review.purpose,reviewRevision:review.revision}}
      const offers=approval.adopted.map(({product,factory,price})=>({product,packing:factory.packing,price}))
      // The buyer projection omits private factory IDs. Retain their
      // identity in the server-only comparison across inspect and prepare.
      const revision=stableStamp([page.revision,approval.adopted.map(a=>a.factory.factoryId)])
      return projection({...page,revision},[{...base,review:{...record,offers,inspection:approval.inspection}}])
    },
    catalog:(sql,id)=>read(sql,id,'adoption',source.adoption,(row,{approval})=>{
      const {product,factory}=row
      check(approval.adopted.some(a=>same({product,factory},{product:a.product,factory:a.factory})))
      return {product,packing:factory.packing}
    }),
    pricing:(sql,id)=>read(sql,id,'pricing',source.pricing,({price,factoryId},{approval})=>{
      check(approval.adopted.some(a=>sameProduct(a.product,price)&&a.factory.factoryId===factoryId))
      return price
    }),
    rights:(sql,id)=>read(sql,id,'rights',source.rights,({design},{subject})=>({...subject,design})),
    delivery:(sql,id)=>read(sql,id,'delivery',source.delivery,({sku,specRevision,terms},{subject})=>
      ({...subject,sku,specRevision,terms})),
    factory:(sql,id)=>read(sql,id,'factory',source.factory,({offer,factoryId},{approval,subject})=>{
      check(approval.adopted.some(a=>sameProduct(a.product,offer.product)&&a.factory.factoryId===factoryId))
      return {...subject,offer}
    }),
  }
  return {
    now:()=>source.now(),
    custody:source.custody?.bind(source),
    get recovery(){return source.recovery},
    ownerDb:(owner,run,validate)=>source.ownerDb(owner,async sql=>{
      check(typeof window==='undefined'&&owner.role==='client'&&!active.has(sql))
      active.set(sql,{owner})
      try{return await run(sql)}finally{active.delete(sql)}
    },validate),
    current:(sql,kind,id)=>handlers[kind](sql,id),
  }
}
