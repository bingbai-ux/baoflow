import type { DesignRef } from '../contracts/catalog'
import { taxOnSubtotal, type CheckoutIntent } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { handoffId } from '../handoffs/load'
import { customerWorkspace } from '../portal/customer-workspace'
import { validTax } from '../process/offer-format'
import type { createClient } from '../supabase/server'
import { priceRows, reviewCart, sameBuyer, selectLine, stableStamp, type CartLine, type Shop } from './checkout'
import { assigned, draftReceiver, isRecord, requestNumber, reviewFingerprint,
  type CheckedDraft, type Confirmation, type DraftContext, type DraftTransaction } from './draft'
import { checkoutEntry } from './entry'
import type { IssuedReceipt } from './history'
import { validDeadline } from './period'
import { comparePurchase, type BuyerDemandSources, type PurchaseComparison } from './purchase-comparison'
import { readComparisonUsage } from './usage'
import { createBuyerUsageAction, type BuyerUsageCommand } from './usage-owner'

export type CheckoutSession=Pick<Awaited<ReturnType<typeof createClient>>,'auth'|'rpc'>
type PickLine=Readonly<{item:number;quantity:number;planId:string|null}>
// Supplied by the assigned reader, never by a customer upload. The portal
// establishes visibility; it does not establish assignment or artwork rights.
export type CheckoutCase=DraftContext & Readonly<{
  source:'record'
  review:null|Readonly<{purpose:'quote'|'purchase';revision:string;assignment:DraftContext['assignment'];
    designs:readonly DesignRef[]}>
}>
export interface CustomerCheckoutReader {
  current(owner:ClientScope,dealId:string,visibleDeal?:CheckoutCase['deal']):Promise<CheckoutCase|null>
  now():number
  // Private lifetime of the displayed approval. A portal estimate has no
  // purchase confirmation to pin.
  comparisonReview?():Readonly<{invalidated:AbortSignal;untilMs:number}>|undefined
}
export type CheckoutTransaction=Omit<DraftTransaction,'current'|'save'> & {
  current():Promise<CheckoutCase|null>
  readIssued(requestId:string):Promise<{count:number;rows:readonly IssuedReceipt[]}|null>
  save(draft:CheckedDraft,issued:IssuedReceipt):Promise<void>
}
// The issuer must lock the session assignment and current review, sources,
// cancellation and both uniqueness keys through commit. Roll back on throw.
export interface CheckoutIssuer {
  readonly source:'record'
  readonly issueWithDraft:true
  transact<T>(owner:ClientScope,dealId:string,run:(tx:CheckoutTransaction)=>Promise<T>,visibleDeal?:CheckoutCase['deal']):Promise<T>
}

const blocked={state:'blocked',reason:'本人と案件の担当・受付を確認してください'} as const
const quote={state:'quote',reason:'購入用途・利用権と現在の見積条件を確認してください'} as const
type ComparisonView=NonNullable<ReturnType<typeof comparePurchase>>
type Selection=Omit<PurchaseComparison,'item'|'usage'>&{usage:Exclude<PurchaseComparison['usage'],'actual'>}
type Grant={version:string;invalidated:AbortSignal;remaining:()=>number}
type GuardComparison=<T>(run:()=>Promise<T>)=>Promise<T|{state:'held'|'recheck'}>
const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
function requireCase(ok:unknown):asserts ok { if(!ok)throw Error(blocked.reason) }
function priced(shop:Shop,{netJpy,grossJpy}:{netJpy:number;grossJpy:number|null}){
  const rate=shop.invoiceTaxPercent??null
  return validTax(rate)&&grossJpy===netJpy+taxOnSubtotal(netJpy,rate)
}

export async function checkoutBuyer(db:CheckoutSession,dealId:string){
  requireCase(typeof window==='undefined'&&typeof dealId==='string'&&handoffId.test(dealId))
  const {data,error}=await db.auth.getUser()
  requireCase(!error&&data.user?.id)
  const ws=await customerWorkspace(db)
  const cases=ws.deals.filter(d=>d.id===dealId)
  requireCase(ws.actorId===data.user.id&&ws.companyId&&handoffId.test(ws.companyId)&&cases.length===1&&
    cases[0].simple_status==='quoting'&&!cases[0].document&&!cases[0].jobs?.length)
  // portal_my_deals only includes unarchived rows of the session company.
  // Its projection does not expose the staff tables or the buyer assignment.
  const owner:ClientScope=Object.freeze({role:'client',actorId:ws.actorId,clientId:ws.companyId})
  const deal=Object.freeze({id:cases[0].id,client_id:ws.companyId,simple_status:cases[0].simple_status,archived_at:null})
  return {owner,deal}
}

function assignedRecord(ctx:CheckoutCase|null,owner:ClientScope,dealId:string):asserts ctx is CheckoutCase{
  requireCase(ctx?.source==='record'&&assigned(ctx)&&ctx.deal.id===dealId&&sameBuyer(owner,ctx.scope))
}

// Rebuild only from the current catalog and a separate purchase review.
// A new file, a quote-only decision or missing approval cannot yield a cart.
export function approvedCheckout(ctx:CheckoutCase,nowMs:number){
  const {review,choices,scope}=ctx
  for(const {offer,scope:viewer} of choices){
    requireCase(sameBuyer(scope,viewer)&&![offer.product,offer.packing,offer.price].some(v=>v?.basis.kind==='synthetic'))
  }
  if(!review||review.purpose!=='purchase'||!review.revision?.trim()||!choices.length)return null
  requireCase(same(review.assignment,ctx.assignment)&&Number.isSafeInteger(nowMs))
  const root=choices[0]
  if(!Number.isSafeInteger(root.nowMs)||!choices.every(s=>s.nowMs===root.nowMs&&s.nowMs<=nowMs&&
    s.offer.product.basis.kind==='approved'&&s.offer.price&&validDeadline(s.offer.price.expiresAt)&&
    Date.parse(s.offer.price.expiresAt)>nowMs&&s.design&&
    review.designs.filter(d=>same(d,s.design)).length===1))return null
  const fresh=choices.map(s=>({...s,nowMs,financing:null}))
  const entry=checkoutEntry({mode:'approved',viewer:scope,shop:fresh[0],choices:fresh})
  if(!entry)return null
  const stamp=stableStamp([ctx.assignment,review,fresh.map(s=>({...s,nowMs:null}))])
  return {shop:entry.shop,choices:fresh,stamp}
}

// One server session per displayed checkout. No catalog, private confirmation
// data or role comes from the browser. No call submits an order or payment.
export function bindCustomerCheckout(client:()=>CheckoutSession,dealId:string,reader:CustomerCheckoutReader|null,
  issuer?:CheckoutIssuer|null,demand?:BuyerDemandSources,guardComparison:GuardComparison=run=>run()){
  let owner:ClientScope|undefined,stamp:string|undefined,clock=-Infinity
  let closeComparison:(()=>void)|undefined
  let prepared:{lines:CheckoutIntent['lines'];confirmation:Confirmation}|undefined
  let busy=false,lookupOnly=false
  const transact=issuer?.transact
  const paired=()=>issuer?.source==='record'&&issuer.issueWithDraft===true&&typeof transact==='function'&&issuer.transact===transact
  async function identify(){
    const current=await checkoutBuyer(client(),dealId)
    requireCase(!owner||sameBuyer(owner,current.owner))
    owner=current.owner
    return current
  }
  function time(now:number){
    requireCase(Number.isSafeInteger(now)&&now>=clock)
    return clock=now
  }
  async function read(){
    const {owner:who,deal}=await identify()
    if(!reader)return null
    const ctx=await reader.current(who,dealId,deal)
    assignedRecord(ctx,who,dealId)
    await identify()
    return approvedCheckout(ctx,time(reader.now()))
  }

  // Both receipt and draft must be present on the same locked read. For an
  // ordinary checkout source and target are the same case, never a reorder.
  function receiver(writing:boolean){
    return draftReceiver(async run=>{
      const {owner:who,deal}=await identify()
      requireCase(paired()&&issuer)
      return issuer.transact(who,dealId,async tx=>{
        const current=async()=>{
          await identify()
          const ctx=await tx.current()
          assignedRecord(ctx,who,dealId)
          requireCase(paired())
          if(!writing)return ctx
          if(!tx.factoryNow)return null
          const entry=approvedCheckout(ctx,time(tx.factoryNow()))
          // draftReceiver rolls back a known withdrawal even after staging.
          // Only an uncertain storage reply should force receipt recovery.
          if(!entry||entry.stamp!==stamp)return null
          return {...ctx,choices:entry.choices}
        }
        const byRequest=async(requestId:string)=>{
          const row=await tx.byRequest(requestId)
          const issued=await tx.readIssued(requestId)
          if(!writing)await identify()
          requireCase(paired())
          requireCase(issued&&Array.isArray(issued.rows)&&issued.count===issued.rows.length)
          if(!row){requireCase(issued.count===0);return null}
          const ref=issued.rows[0]
          requireCase(issued.count===1&&ref.status==='accepted'&&ref.sourceId===dealId&&ref.dealId===dealId&&
            ref.actorId===who.actorId&&ref.clientId===who.clientId&&ref.requestId===requestId&&
            /^[a-f0-9]{64}$/.test(row.fingerprint)&&ref.proof===row.fingerprint&&row.target===dealId&&
            row.dealId===dealId&&row.requestId===requestId&&
            row.actorId===who.actorId&&row.clientId===who.clientId&&!('historyReview' in row))
          return row
        }
        // Keep draftReceiver's final clock and factory snapshot as the last
        // operation before commit. Do not add an asynchronous read after it.
        return run({current,byRequest,bySelection:(id,key)=>tx.bySelection(id,key),
          factoryNow:tx.factoryNow?.bind(tx),factoryVersions:tx.factoryVersions?.bind(tx),
          save:async draft=>{
            requireCase(writing&&paired()&&draft.target===dealId)
            await tx.save(draft,{actorId:who.actorId,clientId:who.clientId,sourceId:dealId,dealId,
              status:'accepted',requestId:draft.requestId,proof:draft.fingerprint})
            const row=await byRequest(draft.requestId)
            requireCase(row&&row.fingerprint===draft.fingerprint&&row.selectionKey===draft.selectionKey)
          }})
      },deal)
    })
  }

  const history=demand?.actual,records=demand?.declarations,originals=demand?.originals
  const transactUsage=records?.transact
  const {permission,declaration,nowMs}=originals??{}
  const sameIssuer=()=>records===demand?.declarations&&originals===demand?.originals&&
    (originals===undefined?records?.transact===transactUsage:records===undefined&&
      originals.permission===permission&&originals.declaration===declaration&&originals.nowMs===nowMs)
  function usageAction(shop:Shop,retain?:Parameters<typeof createBuyerUsageAction>[4]){
    requireCase(shop.offer.packing&&records&&sameIssuer())
    const {sku,specRevision,packingRevision}=shop.offer.packing
    return createBuyerUsageAction(async()=>client(),{sku,specRevision,packingRevision},{
      async offer(scope){return sameBuyer(scope,shop.scope)&&sameIssuer()?shop.offer:null},
    },records,retain,sameIssuer)
  }
  async function selected(item:number){
    requireCase(Number.isSafeInteger(item)&&item>=0)
    // Usage only affects the estimate. Retain the buyer's explicit selection
    // only across a successful read of the same approved checkout.
    const selection=prepared
    prepared=undefined
    const entry=await read()
    if(!entry||entry.stamp!==stamp)return null
    prepared=selection
    return entry.choices[item]
  }
  const preparedFor=(fingerprint:string)=>!busy&&!lookupOnly&&prepared?.confirmation.fingerprint===fingerprint
  async function readStatement(item:number,shop:Shop,retain?:(grant:Grant)=>void){
    requireCase(sameIssuer())
    let active:((now:number)=>boolean)|undefined
    let saved
    if(originals){
      const original=await readComparisonUsage(shop.scope,shop.offer,originals)
      requireCase(original)
      active=original.current
      saved=original.view
      if(retain&&saved.usage){
        const until=Math.min(original.untilMs,Date.parse(shop.offer.price!.expiresAt))
        retain({version:saved.version,invalidated:original.invalidated,remaining(){
          const now=time(reader!.now())
          return sameIssuer()&&original.current(now)?until-now:0
        }})
      }
    }else{
      const read=usageAction(shop,(signal,checkedAt,until)=>{
        active=now=>!signal.aborted&&checkedAt<=now&&now<until
      })
      saved=await read({kind:'read'})
    }
    // The buyer can lose the reviewed quotation or change packing while
    // the independent declaration is loading. Reopen the same displayed
    // item and keep the declaration valid through that final review.
    requireCase(saved.state==='read'&&reader&&await selected(item))
    const now=time(reader.now())
    requireCase(sameIssuer()&&active?.(now)&&now<Date.parse(shop.offer.price!.expiresAt))
    return saved
  }
  // The read-only route never accepts a buyer command. Both routes
  // recheck the displayed quote and use the same consent-bound version.
  async function statement(item:number,command:BuyerUsageCommand,retain?:(grant:Grant)=>void){
    const held={state:'held'} as const
    if(!stamp||busy||lookupOnly||!sameIssuer())return held
    busy=true
    try{
      const input=structuredClone(command)
      const shop=await selected(item)
      if(!shop)return held
      if(input.kind==='read'){
        requireCase(isRecord(input,['kind']))
        return await readStatement(item,shop,retain)
      }
      return await usageAction(shop)(input)
    }catch{return held}finally{busy=false}
  }
  const checkout={
    // The owner must not issue a request number while a recheck is in flight.
    preparedFor,
    retireComparison(){closeComparison?.()},
    async compare(input:PurchaseComparison){
      if(!stamp||busy||lookupOnly)return blocked
      busy=true
      try{
        const request=structuredClone(input)
        const shop=await selected(request.item)
        if(!shop)return quote
        // Explicitly reselect the buyer's own original input, never a rounded
        // display value or an implicit default from replenishment consent.
        const {usage}=request
        if(usage&&typeof usage==='object'&&'savedVersion' in usage){
          requireCase(isRecord(usage,['savedVersion'])&&typeof usage.savedVersion==='string'&&
            /^[a-f0-9]{64}$/.test(usage.savedVersion))
          const saved=await readStatement(request.item,shop)
          requireCase(saved.usage&&saved.version===usage.savedVersion)
          // The stamp fixes prices and storage terms, but the storage window
          // must still cover the time of the last review after loading usage.
          return comparePurchase({...shop,nowMs:clock},{...request,usage:saved.usage},null)??quote
        }
        if(usage==='actual'&&history&&history===demand?.actual){
          const actual=await history(shop.scope,structuredClone(shop.offer))
          const current=await selected(request.item)
          requireCase(current&&demand?.actual===history)
          return comparePurchase(current,request,actual)??quote
        }
        return comparePurchase(shop,request,null)??quote
      }catch{return blocked}finally{busy=false}
    },
    ...(records&&originals===undefined?{statement:(item:number,command:BuyerUsageCommand)=>statement(item,command)}:{}),
    ...(records||originals?{async readStatement(item:number){
      if(arguments.length!==1)return {state:'held'} as const
      return statement(item,{kind:'read'})
    }}:{}),
    async inspect(){
      if(busy||lookupOnly)return blocked
      closeComparison?.()
      busy=true
      prepared=undefined
      stamp=undefined
      try{
        const entry=await read()
        if(!entry)return quote
        const items=entry.choices.map((shop,item)=>({
          item,name:shop.offer.product.name,unit:shop.offer.product.unit,designRevision:shop.design!.revision,
          expiresAt:shop.offer.price!.expiresAt,
          quantities:priceRows(shop).filter(row=>row.state==='review'&&priced(shop,row.tier)).map(row=>row.quantity),
          plans:shop.plans.filter(p=>p.storage&&shop.storage).map(({planId,months,dispatch})=>({planId,months,dispatch})),
        }))
        if(items.some(i=>!i.quantities.length))return quote
        stamp=entry.stamp
        return {state:'approved',items,canAccept:paired()} as const
      }catch{return blocked}finally{busy=false}
    },
    async prepare(picks:readonly PickLine[],payment:'transfer'|'card'){
      if(!stamp||busy||lookupOnly)return blocked
      busy=true
      prepared=undefined
      try{
        requireCase(Array.isArray(picks)&&picks.length&&(payment==='transfer'||payment==='card'))
        const selected=structuredClone(picks)
        const entry=await read()
        if(!entry||entry.stamp!==stamp)return quote
        const lines:CartLine[]=[]
        for(const pick of selected){
          requireCase(isRecord(pick,['item','quantity','planId'])&&typeof pick.item==='number'&&Number.isSafeInteger(pick.item)&&
            typeof pick.quantity==='number'&&entry.choices[pick.item]&&(pick.planId===null||typeof pick.planId==='string'))
          const shop=entry.choices[pick.item]
          if(pick.planId!==null&&(!shop.storage||!shop.plans.find(p=>p.planId===pick.planId)?.storage))return quote
          const line=selectLine(shop,pick.quantity,pick.planId)
          if(line.state==='quote')return line
          if(!priced(shop,line))return quote
          lines.push(line)
        }
        const summary=reviewCart(entry.shop,lines,payment,entry.choices)
        if(summary.state==='quote')return summary
        if(summary.reason||summary.total===null||summary.comparison?.difference!==0)return quote
        const fingerprint=await reviewFingerprint(summary)
        prepared={lines:summary.selections,confirmation:{payment,fingerprint}}
        return {state:'prepared',fingerprint,payment,goods:summary.goods,services:summary.services,
          totalJpy:summary.total,canAccept:paired()} as const
      }catch{return blocked}finally{busy=false}
    },
    async accept(requestId:string,fingerprint:string){
      if(!prepared||!preparedFor(fingerprint)||!owner||!paired()||!requestNumber(requestId))return blocked
      lookupOnly=true
      closeComparison?.()
      const {lines,confirmation}=prepared
      prepared=undefined
      try{
        return await receiver(true).accept({requestId,dealId,clientId:owner.clientId,lines},confirmation)
      }catch{throw Error('受付結果を確認できません。再送せず控えを確認してください')}
    },
    async status(requestId:string){
      if(!requestNumber(requestId)||!paired())return null
      try{return await receiver(false).status(requestId)}catch{return null}
    },
  }

  // One server-side display per inspected checkout. Only the display sink
  // receives estimates, so a superseded promise cannot republish a result.
  function openComparison(item:number,show:(value:ComparisonView|null)=>void){
    requireCase(typeof window==='undefined'&&stamp&&!lookupOnly&&Number.isSafeInteger(item)&&item>=0&&typeof show==='function')
    closeComparison?.()
    let turn=0,closed=false,chosen:Grant|undefined
    let release:(()=>void)|undefined
    const held={state:'held'} as const
    function clear(){
      turn++
      release?.()
      release=undefined
      try{show(null);return true}catch{
        // A detached display must never prevent acceptance of the buyer's
        // independently prepared selection.
        closed=true
        chosen=undefined
        closeComparison=undefined
        return false
      }
    }
    function close(){
      if(closed)return
      closed=true
      chosen=undefined
      closeComparison=undefined
      clear()
    }
    closeComparison=close
    return {
      close,
      async readStatement(){
        if(closed||arguments.length||!clear())return held
        chosen=undefined
        const request=turn
        let grant:Grant|undefined
        try{
          const result=await guardComparison(()=>statement(item,{kind:'read'},value=>{grant=value}))
          if(request!==turn||result.state!=='read'||(result.usage&&(!grant||grant.remaining()<=0)))return held
          chosen=grant
          return result
        }catch{return held}
      },
      async compare(selection:Selection){
        if(closed||!clear())return held
        const request=turn
        try{
          const input=structuredClone(selection)
          requireCase(isRecord(input,['planId','payment','months','usage']))
          const {usage}=input
          const saved=usage&&typeof usage==='object'&&'savedVersion' in usage
          const grant=saved?chosen:undefined
          if(saved)requireCase(grant&&grant.version===usage.savedVersion&&grant.remaining()>0)
          else requireCase(usage===null||typeof usage==='object')
          const result=await guardComparison(()=>checkout.compare({...input,item}))
          if(request!==turn||result.state!=='comparison')return held
          if(grant){
            const review=reader?.comparisonReview?.()
            const signal=review?AbortSignal.any([grant.invalidated,review.invalidated]):grant.invalidated
            const remaining=Math.min(grant.remaining(),review?review.untilMs-time(reader!.now()):Infinity)
            if(remaining<=0||signal.aborted)return held
            const invalidate=()=>{if(turn===request)clear()}
            const expiry=setTimeout(invalidate,Math.min(remaining,2_147_483_647))
            expiry.unref?.()
            signal.addEventListener('abort',invalidate,{once:true})
            release=()=>{
              clearTimeout(expiry)
              signal.removeEventListener('abort',invalidate)
            }
          }
          show(result)
          return {state:'shown'} as const
        }catch{return held}
      },
    }
  }
  return {...checkout,...(originals&&records===undefined?{openComparison}:{})}
}
