import type { ClientScope } from '../contracts/work'
import { validQuantity } from '../process/offer-format'
import { supplyToday } from '../process/supply-terms'
import { sameBuyer, stableStamp } from './checkout'
import { initialReceiptStore, type InitialPublicationAuthority, type ReviewedQuotation } from './checkout-issuer'
import { matchesCheckoutDelivery, type CheckoutPage, type CheckoutPublications } from './checkout-originals'
import { createCheckoutPublications, type InitialCheckoutSources, type InitialCustomerQuotation, type InitialDecision } from './checkout-publications'
import { reviewFingerprint } from './draft'
import { validDeadline } from './period'

type Sql=Parameters<InitialPublicationAuthority['release']>[0]
type Records=Omit<InitialCheckoutSources,'ownerDb'|'now'|'custody'|'recovery'>
type Host=Pick<CheckoutPublications,'ownerDb'|'now'> & {
  ownerEdition(sql:Sql,owner:ClientScope):Promise<string>
}
type Read<T>=(sql:Sql,owner:ClientScope,id:string)=>Promise<T|null>
type Pin={verify():void;refresh():Promise<void>}
type Session={pins:Pin[];openedOn:string;verifyFactory?:()=>void}
type Supply={
  grant:NonNullable<Awaited<ReturnType<InitialPublicationAuthority['issuance']>>>
  factory:NonNullable<Awaited<ReturnType<NonNullable<Records['factory']>>>>
  inspection:NonNullable<Awaited<ReturnType<InitialPublicationAuthority['release']>>>['proof']
  factoryRead:boolean
  adoption:NonNullable<Awaited<ReturnType<Records['adoption']>>>
  delivery:NonNullable<Awaited<ReturnType<Records['delivery']>>>
  pricing:NonNullable<Awaited<ReturnType<Records['pricing']>>>
  rights:NonNullable<Awaited<ReturnType<Records['rights']>>>
}

function check(ok:unknown):asserts ok{if(!ok)throw Error('購入確認の原本と本人・会社の版を再確認してください')}

// Equality only. Compute once when the issuer records the decision, including
// the selected amounts, subject, inspection and both publisher editions.
export function initialDecisionDigest(revision:string,decision:InitialDecision){
  return reviewFingerprint({stamp:stableStamp(['initial-confirmation',revision,decision])})
}

// Capture the full publications before projection. A fresh read detects a
// replaced record, even if its published revision has not advanced. Keep
// both withdrawal signals live until the connection's final commit check.
export function pinInitialCheckout(records:Records,authority:InitialPublicationAuthority,host:Host){
  const sessions=new WeakMap<Sql,Session>()
  function watch<T extends {invalidated:AbortSignal}>(read:Read<T>):Read<T>{
    return async(sql,owner,id)=>{
      const pins=sessions.get(sql)?.pins
      check(pins)
      const first=await read(sql,owner,id)
      if(first===null)return null
      check(first)
      const version=stableStamp([first])
      const retain=(row:T)=>{
        const signal=row.invalidated
        const verify=()=>check(signal instanceof AbortSignal&&!signal.aborted&&
          row.invalidated===signal&&stableStamp([row])===version)
        verify()
        return verify
      }
      const original=retain(first)
      let latest=original
      pins.push({
        verify(){original();latest()},
        async refresh(){
          original()
          const current=await read(sql,owner,id)
          check(current)
          latest=retain(current)
        },
      })
      return first
    }
  }
  const purchase=watch(records.purchase.bind(records)),issuance=watch(authority.issuance.bind(authority))
  const adoption=watch(records.adoption.bind(records))
  const pricing=watch(records.pricing.bind(records)),rights=watch(records.rights.bind(records))
  const delivery=watch(records.delivery.bind(records)),factory=records.factory&&watch(records.factory.bind(records))
  const quotation=records.quotation&&watch(records.quotation.bind(records))
  const supply=new WeakMap<Sql,Supply>()
  const label=(s:unknown)=>typeof s==='string'&&!!s&&s.trim()===s
  async function reviewed(sql:Sql,owner:ClientScope,id:string){
    const page=await purchase(sql,owner,id)
    const decision=page?.rows[0],review=decision?.review
    if(!page||page.rows.length!==1||!decision)return page
    const assignment={actorId:owner.actorId,clientId:owner.clientId,dealId:id}
    check(decision.source==='record'&&stableStamp([decision.assignment])===stableStamp([assignment]))
    if(review===null)return page
    check(review&&stableStamp([review.assignment])===stableStamp([assignment])&&
      (review.purpose==='purchase'||review.purpose==='quote')&&['approved','pending','withdrawn'].includes(review.status))
    if(review.purpose!=='purchase'||review.status!=='approved')return page
    const quote={...page,rows:[{...decision,review:null}]}
    const {approval}=review
    const item=approval?.adopted[0],publishers=approval?.publishers
    const factoryId=item?.factory.factoryId,factoryReviewId=item?.price.factoryReviewId
    if(!factory||!quotation||!item||!factoryId||!factoryReviewId||!approval?.inspection||approval.adopted.length!==1||review.lines.length!==1||
      !publishers||publishers.factory===publishers.quotation||
      ![publishers.factory,publishers.delivery,publishers.quotation,approval.editions.factory,approval.editions.delivery,
        approval.editions.quotation,approval.editions.adoption,factoryId,factoryReviewId,page.revision].every(label))return quote
    // Derive each quote from the frozen approval. A different tier with
    // identical pricing is not proof for this quantity or this supplier.
    const {quoteIds,priceRevision}=review.lines[0]
    if(!Array.isArray(quoteIds)||!quoteIds.length||new Set(quoteIds).size!==quoteIds.length||
      !label(priceRevision)||priceRevision!==item.price.priceRevision)return quote
    const {minimumUnits}=item.price
    if(!validQuantity(minimumUnits))return quote
    const quotations:ReviewedQuotation[]=[],prices:InitialCustomerQuotation[]=[]
    for(const quoteId of quoteIds){
      const tiers=item.price.tiers.filter(t=>t.quoteId===quoteId)
      if(!label(quoteId)||tiers.length!==1)return quote
      const {quantity,unit,unitJpy,netJpy,grossJpy,specRevision}=tiers[0]
      if(tiers[0].priceRevision!==priceRevision||!validQuantity(quantity)||quantity<minimumUnits||
        unit!==item.product.unit||specRevision!==item.product.specRevision||!validQuantity(grossJpy))return quote
      quotations.push(Object.freeze({factoryId,factoryReviewId,quoteId,priceRevision,quantity}))
      prices.push({id:quoteId,deal_id:id,factory_id:factoryId,spec_revision:specRevision,price_revision:priceRevision,
        quantity,quantity_unit:unit,moq:minimumUnits,selling_price_jpy:unitJpy,
        total_billing_jpy:netJpy,total_billing_tax_jpy:grossJpy})
    }
    const digest=await initialDecisionDigest(page.revision,decision)
    const grant=await issuance(sql,owner,id)
    const {issuerId,inspectionEdition}=approval.inspection
    check(grant&&grant.purpose==='initial-confirmation'&&grant.decisionDigest===digest&&validDeadline(grant.validUntil)&&
      stableStamp([grant.key])===stableStamp([{...assignment,issuerId,inspectionEdition}]))
    if(host.now()>=Date.parse(grant.validUntil))return quote
    const subject={assignment,dealUpdatedAt:decision.dealUpdatedAt,purpose:'purchase',reviewRevision:review.revision}
    const assigned=(page:{subject:unknown})=>check(stableStamp([page.subject])===stableStamp([subject]))
    const current=(row:CheckoutPage<unknown>,kind:keyof typeof approval.editions)=>{
      check(row.complete===true&&['approved','pending','withdrawn'].includes(row.status)&&Array.isArray(row.rows)&&
        validDeadline(row.validFrom)&&validDeadline(row.validUntil))
      return row.status==='approved'&&row.revision===approval.editions[kind]&&
        Date.parse(row.validFrom)<=host.now()&&host.now()<Date.parse(row.validUntil)
    }
    const matches=(row:Supply['factory']|Supply['delivery'],kind:'factory'|'delivery')=>{
      assigned(row)
      check(row.origin?.issuerId===publishers[kind]&&row.origin.factoryId===factoryId)
      return current(row,kind)&&row.rows.length===1&&
        stableStamp([row.origin])===stableStamp([{issuerId:publishers[kind],factoryId,factoryReviewId}])
    }
    const answer=await factory(sql,owner,id)
    if(!answer||!matches(answer,'factory'))return quote
    // A different buyer, purpose or case is still blocked. Within this
    // exact review a stale adoption or reroute needs a fresh, unsent quote.
    const terms=await delivery(sql,owner,id)
    if(!terms||!matches(terms,'delivery')||!matchesCheckoutDelivery(terms.rows[0],review.lines[0]))return quote
    const catalog=await adoption(sql,owner,id)
    if(!catalog)return quote
    assigned(catalog)
    if(!current(catalog,'adoption')||catalog.rows.length!==1||
      stableStamp([catalog.rows[0].product,catalog.rows[0].factory])!==stableStamp([item.product,item.factory]))return quote
    // The proof binds the supplier answer. Independently compare every
    // customer tier, including the issued inclusive total, without deriving
    // a price from costs, rounded unit prices or the requested quantity.
    const sale=await quotation(sql,owner,id)
    if(!sale)return quote
    check(sale.issuerId===publishers.quotation&&sale.clientId===owner.clientId&&Array.isArray(sale.rows)&&
      sale.rows.every(row=>row.deal_id===id&&row.factory_id===factoryId))
    if(!current(sale,'quotation')||
      sale.rows.length!==prices.length||!prices.every(price=>{
        const rows=sale.rows.filter(row=>row?.id===price.id)
        return rows.length===1&&Object.keys(rows[0]).length===Object.keys(price).length&&
          stableStamp(rows)===stableStamp([price])
      }))return quote
    // Missing records on this approved case allow an unpriced quote only.
    // Keep foreign, ambiguous or withdrawn records on the blocked path.
    const book=await pricing(sql,owner,id)
    if(!book)return quote
    assigned(book)
    const licence=await rights(sql,owner,id)
    if(!licence)return quote
    assigned(licence)
    check(current(book,'pricing')&&current(licence,'rights')&&
      book.rows.every(row=>row.factoryId===factoryId&&row.price.clientId===owner.clientId)&&
      licence.rows.every(row=>row.design.clientId===owner.clientId))
    if(!book.rows.length||!licence.rows.length)return quote
    // One proof may cover multiple quantity tiers. Match every selected
    // tier to the separately issued factory review before presenting money.
    // Re-open the same originals before committing a save or cancellation.
    const signals:AbortSignal[]=[]
    const expected=stableStamp([{product:item.product,factory:item.factory,factoryReviewId,minimumUnits}])
    let inspection:Supply['inspection']|undefined
    for(const selected of quotations){
      const read=watch(async(sql,owner,id)=>{
        const record=await authority.release(sql,owner,id,selected)
        if(record===null)return null
        const {proof,...supply}=record
        check(sameBuyer(proof.buyer,owner)&&proof.dealId===id&&proof.issuerId===issuerId)
        if(stableStamp([supply])!==expected)return null
        return proof
      })
      const proof=await read(sql,owner,id)
      if(!proof||inspection&&stableStamp([proof])!==stableStamp([inspection]))return quote
      signals.push(proof.invalidated)
      inspection??=proof
    }
    if(!inspection)return quote
    // A factory decision covers one Japan calendar day within the original
    // proof window. Do not rewrite the expiry or the stored receipt identity.
    const session=sessions.get(sql)
    check(session)
    const {factoryCheckedOn,validFrom,validUntil}=inspection
    if(factoryCheckedOn!==session.openedOn||!validDeadline(validFrom)||!validDeadline(validUntil))return quote
    const currentProof=()=>{
      const now=host.now()
      return supplyToday(new Date(now))===factoryCheckedOn&&Date.parse(validFrom)<=now&&now<Date.parse(validUntil)
    }
    if(!currentProof())return quote
    session.verifyFactory=()=>check(currentProof())
    supply.set(sql,{grant,inspection:{...inspection,invalidated:AbortSignal.any(signals)},
      factory:answer,factoryRead:false,delivery:terms,adoption:catalog,pricing:book,rights:licence})
    // Include the independently issued window in the reviewed version. Use
    // the existing commit-time expiry check for the shorter of both windows.
    const revision=stableStamp([digest,sale.issuerId,sale.revision,sale.validFrom,sale.validUntil])
    return {...page,revision,validUntil:Date.parse(sale.validUntil)<Date.parse(page.validUntil)?sale.validUntil:page.validUntil}
  }
  const store=initialReceiptStore({
    issuance:async sql=>supply.get(sql)?.grant??null,
    proof:async sql=>supply.get(sql)?.inspection??null,
    original:authority.original.bind(authority),permit:authority.permit.bind(authority),
  },host.now)
  return createCheckoutPublications({
    now:host.now,
    purchase:reviewed,adoption:async sql=>supply.get(sql)?.adoption??null,
    pricing:async sql=>supply.get(sql)?.pricing??null,rights:async sql=>supply.get(sql)?.rights??null,
    delivery:async sql=>supply.get(sql)?.delivery??null,
    async factory(sql,owner,id){
      const scope=supply.get(sql)
      check(scope&&factory)
      if(!scope.factoryRead){
        scope.factoryRead=true
        return scope.factory
      }
      // The draft reader can ask for another live answer before staging.
      const next=await factory(sql,owner,id)
      check(next&&stableStamp([next])===stableStamp([scope.factory]))
      return next
    },
    // Receipt lookup uses only the original ticket and independent read
    // permission, including after loss of the current purchase permission.
    recovery:store.recovery,
    async custody(sql,owner,id){
      const session=sessions.get(sql)
      check(session?.verifyFactory&&session.pins.length)
      const {verifyFactory,pins}=session
      const slot=await store.custody(sql,owner,id)
      check(slot)
      const ownerEdition=await host.ownerEdition(sql,owner)
      const refresh=async()=>{
        for(const pin of pins)await pin.refresh()
        check(await host.ownerEdition(sql,owner)===ownerEdition)
      }
      return {...slot,ownerEdition,
        async save(next){verifyFactory();await slot.save(next);await refresh()},
        async cancel(expected){verifyFactory();await slot.cancel(expected);await refresh()},
      }
    },
    ownerDb(owner,run,validate){
      const session:Session={pins:[],openedOn:supplyToday(new Date(host.now()))}
      return host.ownerDb(owner,async sql=>{
        check(!sessions.has(sql))
        sessions.set(sql,session)
        try{return await run(sql)}finally{sessions.delete(sql);supply.delete(sql)}
      },()=>{
        for(const pin of session.pins)pin.verify()
        validate()
        session.verifyFactory?.()
      })
    },
  })
}
