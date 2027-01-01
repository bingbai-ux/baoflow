import { fitsProduct, sameProduct, type CatalogOffer, type PackingKey } from '../contracts/catalog'
import type { ClientScope, SupplyReader } from '../contracts/work'
import { customerWorkspace, type CustomerStock } from '../portal/customer-workspace'
import { sameBuyer, stableStamp } from './checkout'
import type { CheckoutSession } from './customer-checkout'
import { isRecord, requestNumber, reviewFingerprint } from './draft'
import { activeUsagePermission, changeUsageDeclaration, inspectUsageDeclaration, type UsageCommand, type UsageOriginals, type readUsageStatement } from './usage'

type Key=Parameters<UsageOriginals['permission']>[0]
type Version=Parameters<typeof changeUsageDeclaration>[2]
type Master=Parameters<typeof changeUsageDeclaration>[1]['master']
type Projection=ReturnType<typeof changeUsageDeclaration>

// One login-bound transaction. The selector narrows the search only. The
// issuer locks the current buyer, master and both originals through commit.
// save stages a compare-and-set on the entire expected version. Expose the
// staged row on this transaction and retire the previous signal on commit.
// Call validate synchronously before commit, roll back on throw and reject
// a missing acknowledgement. Never retry the callback.
export interface UsageTransaction extends UsageOriginals {
  readonly owner:ClientScope
  readonly master:Master
  readonly invalidated:AbortSignal
  save(expected:Version,next:Projection):Promise<boolean>
}
export interface UsageIssuer {
  transact(key:Key,run:(tx:UsageTransaction)=>Promise<void>,validate:()=>void):Promise<void>
}

// Bind once on the server. Pass only declarations to the buyer and only
// declaration to the authenticated stock reader. A replaced issuer needs
// a fresh binding even if its previous method is subsequently restored.
export function bindUsagePublication(issuer:UsageIssuer|null){
  if(typeof window!=='undefined'||!issuer)return null
  const selected=issuer.transact
  if(typeof selected!=='function')return null
  const retired=new AbortController()
  const current=()=>{
    if(issuer.transact!==selected)retired.abort()
    return !retired.signal.aborted
  }
  const transact:UsageIssuer['transact']=async(key,run,validate)=>{
    check(current())
    await selected.call(issuer,key,async tx=>{
      check(current())
      await run(tx)
      check(current())
    },()=>{
      check(current())
      validate()
      check(current())
    })
    check(current())
  }
  // Checkout compares the transaction identity again after its last login.
  const unavailable=async()=>{throw Error('使用量の発行元を再確認してください')}
  const declarations:UsageIssuer=Object.freeze({get transact(){return current()?transact:unavailable}})
  return Object.freeze({declarations,async declaration(owner:ClientScope,master:Master){
    const result=await readIssuedUsage(owner,master,declarations)
    if(!result||!current()||result.invalidated.aborted)return null
    return {statement:result.statement,invalidated:AbortSignal.any([retired.signal,result.invalidated])}
  }})
}

function check(ok:unknown):asserts ok {if(!ok)throw Error('本人と使用量の最新版を確認してください')}
async function workspace(db:CheckoutSession){
  const {data,error}=await db.auth.getUser()
  check(!error&&requestNumber(data.user?.id))
  const ws=await customerWorkspace(db)
  check(ws.actorId===data.user.id&&requestNumber(ws.companyId))
  return {owner:Object.freeze({role:'client',actorId:ws.actorId,clientId:ws.companyId}),items:ws.items}
}

// Private server binding. No purchase, quote or cart depends on a statement.
// A lost reply leads only to an authenticated read of the current edition.
export function bindBuyerUsage(db:CheckoutSession,master:Master|null,issuer:UsageIssuer|null){
  const access=usageAccess({db,comparison:false},master,issuer)
  return {read:()=>access(),change:(expected:Version,command:UsageCommand)=>access({expected,command})}
}

// The replenishment server supplies its independently authenticated buyer
// and stock master. This read cannot write, select an alternative source or
// grant access to a stock holding. Keep the issuer's revocations after commit.
export async function readIssuedUsage(owner:ClientScope,master:Master|null,issuer:UsageIssuer|null):
  ReturnType<typeof readUsageStatement>{
  try{
    if(typeof window!=='undefined'||!issuer||owner?.role!=='client'||
      !requestNumber(owner.actorId)||!requestNumber(owner.clientId))return null
    let invalidated:AbortSignal|undefined
    const read=usageAccess({owner,retain:signal=>{invalidated=signal}},master,issuer)
    const result=await read()
    if(result.state!=='read'||!result.current||!invalidated||invalidated.aborted)return null
    return {statement:Object.freeze(result.current),invalidated}
  }catch{return null}
}

type RetainRead=(signal:AbortSignal,checkedAt:number,untilMs:number)=>void
type SelectionCheck=Readonly<{itemId?:string;current:()=>boolean}>
type Access={db:CheckoutSession;selectedBuyer?:ClientScope;retain?:RetainRead;selection?:SelectionCheck;comparison:boolean}|
  {owner:ClientScope;retain:RetainRead}
function usageAccess(access:Access,master:Master|null,issuer:UsageIssuer|null){
  const held={state:'held'} as const,recheck={state:'recheck'} as const
  const selected=master&&stableStamp([master.product,master.packing])
  let busy=false,uncertain=false,bound:ClientScope|undefined
  return async (input?:({expected:Version}|{version:string})&{command:UsageCommand})=>{
    if(typeof window!=='undefined'||!issuer||!master?.packing||busy)return held
    if(input&&uncertain)return recheck
    busy=true
    let saving=false
    try{
      const customer='db' in access
      if(input&&!customer)return held
      const change=input&&structuredClone(input)
      const selectedBuyer=customer?access.selectedBuyer:undefined
      const selection=customer?access.selection:undefined
      const itemId=selection?.itemId
      const owner=customer?selectedBuyer??(await workspace(access.db)).owner:Object.freeze({...access.owner})
      check(!bound||sameBuyer(bound,owner))
      bound=owner
      const {sku,specRevision,unit}=master.product
      const key=Object.freeze({actorId:owner.actorId,clientId:owner.clientId,sku,specRevision,unit,
        packingRevision:master.packing.packingRevision})
      let entered=false,validated=false,verify:(()=>Projection)|undefined,result:Projection|undefined
      let version:string|undefined,retained:AbortSignal|undefined,replenishmentOnly=false
      await issuer.transact(key,async tx=>{
        check(!entered)
        entered=true
        const signal=tx.invalidated
        const active=()=>signal instanceof AbortSignal&&!signal.aborted&&tx.invalidated===signal&&
          (!selection||selection.current())&&(customer||sameBuyer(owner,access.owner))&&sameBuyer(owner,tx.owner)&&
          stableStamp([tx.master.product,tx.master.packing])===selected&&
          stableStamp([master.product,master.packing])===selected
        check(active())
        const grant=await tx.permission(key)
        check(grant&&grant.invalidated instanceof AbortSignal&&!grant.invalidated.aborted&&active())
        const permission=structuredClone(grant.record),consent=grant.invalidated,opened=tx.nowMs()
        check(activeUsagePermission(owner,tx.master,permission,opened,'approved'))
        // Check the intended use before reading even an empty declaration.
        // The existing version check and commit guard cover this same grant.
        replenishmentOnly=permission.purchaseComparison!=='quantity-and-storage'
        if(customer&&access.comparison)check(!replenishmentOnly)
        const prior=await tx.declaration(key)
        const nowMs=tx.nowMs()
        check(prior&&prior.invalidated instanceof AbortSignal&&!prior.invalidated.aborted&&active()&&
          nowMs>=opened&&grant.invalidated===consent&&!consent.aborted)
        const context={scope:owner,offer:tx.master,permission,nowMs}
        // A customer sees only a comparison value, never the internal
        // evidence or grant. Compare inside the same locked transaction.
        const fingerprint=(row:Projection)=>reviewFingerprint({
          stamp:stableStamp(['buyer-usage',owner,selected,permission,row.expected,row.current,
            ...(itemId===undefined?[]:[itemId])]),
        })
        const expected=change&&'expected' in change?change.expected:structuredClone(prior.record.expected)
        if(change&&'version' in change)
          check(selectedBuyer&&change.version===await fingerprint(prior.record))
        const next=change?changeUsageDeclaration(context,prior.record,expected,change.command):
          inspectUsageDeclaration(context,prior.record)
        if(selectedBuyer)version=await fingerprint(next)
        let current=prior
        if(change){
          check(active()&&!consent.aborted&&!prior.invalidated.aborted)
          saving=true
          if(!await tx.save(expected,structuredClone(next))){saving=false;throw Error('申告の版を確認してください')}
          const staged=await tx.declaration(key)
          check(staged)
          current=staged
        }
        const edition=current.invalidated
        if(customer){
          const latest=await workspace(access.db)
          check(sameBuyer(owner,latest.owner)&&(itemId===undefined||stockItem(latest.items,itemId).unit===unit))
        }
        verify=()=>{
          const now=tx.nowMs()
          check(active()&&now>=nowMs&&grant.invalidated===consent&&!consent.aborted&&
            stableStamp([grant.record])===stableStamp([permission])&&edition instanceof AbortSignal&&
            current.invalidated===edition&&!edition.aborted)
          const row=inspectUsageDeclaration({...context,nowMs:now},current.record)
          check(stableStamp([row])===stableStamp([next]))
          retained=AbortSignal.any([signal,consent,edition])
          // An empty or withdrawn edition can change during the final
          // purchase review too. Retain its grant and edition while reading.
          if(!change)access.retain?.(retained,now,permission.untilMs)
          return row
        }
      },()=>{
        check(verify&&!validated)
        result=verify()
        validated=true
      })
      check(validated&&result&&retained&&!retained.aborted&&(!selection||selection.current()))
      uncertain=false
      return {state:'read',...result,...(version?{version}:{}),
        ...(itemId&&replenishmentOnly?{replenishmentOnly:true as const}:{})} as const
    }catch{
      if(saving)uncertain=true
      return uncertain?recheck:held
    }finally{busy=false}
  }
}

export type BuyerUsageCommand=Readonly<{kind:'read'}|({version:string}&UsageCommand)>

export type StockUsageResolver=(owner:ClientScope,itemId:string)=>Promise<Readonly<{
  scope:ClientScope;itemId:string;offer:CatalogOffer;invalidated:AbortSignal
}>|null>

function stockItem(items:readonly CustomerStock[],itemId:string){
  const matches=items.filter(item=>item.id===itemId)
  check(matches.length===1)
  return matches[0]
}

async function selectStock(owner:ClientScope,item:CustomerStock,resolve:StockUsageResolver){
  const {id:itemId,unit}=item
  const row=await resolve(owner,itemId)
  check(row&&row.offer.packing&&row.offer.product.unit===unit&&row.offer.packing.unit===unit)
  const {invalidated,offer}=row
  const stamp=stableStamp([offer.product,offer.packing])
  const current=()=>invalidated instanceof AbortSignal&&!invalidated.aborted&&row.invalidated===invalidated&&
    row.itemId===itemId&&sameBuyer(owner,row.scope)&&stableStamp([row.offer.product,row.offer.packing])===stamp
  return {offer,current}
}

// No declaration, consent or version is inferred here. The stock resolver
// pins the adopted product and packing. The buyer's warehouse supplies the
// physical balance, never a usage rate, outbound total or forecast.
export async function readStockEstimate(db:CheckoutSession,displayed:ClientScope,itemId:string,resolve:StockUsageResolver){
  check(typeof window==='undefined'&&requestNumber(itemId))
  const {owner,items}=await workspace(db)
  check(sameBuyer(owner,displayed))
  const item=stockItem(items,itemId)
  const {unit,quantity_on_hand:onHand}=item
  check(Number.isSafeInteger(onHand)&&onHand>=0)
  const {offer:{product,packing},current}=await selectStock(owner,item,resolve)
  check(current()&&product.catalogId?.trim()&&packing&&fitsProduct(product,packing)&&
    [product,packing].every(row=>row.basis.kind==='approved'&&row.basis.reference?.trim()))
  const latest=await workspace(db)
  check(sameBuyer(owner,latest.owner))
  const after=stockItem(latest.items,itemId)
  check(after.unit===unit&&after.quantity_on_hand===onHand&&current())
  return {state:'estimate',unit,onHand} as const
}

// An inventory row selects a product, never a consumption amount. Its
// assignment must remain current through the statement owner's commit.
export function bindStockUsageAction(session:()=>Promise<CheckoutSession>,displayed:ClientScope,itemId:string,
  resolve:StockUsageResolver|null,issuer:UsageIssuer|null){
  if(typeof window!=='undefined'||!issuer||typeof resolve!=='function'||typeof issuer.transact!=='function')return null
  const expected=Object.freeze({...displayed}),transact=issuer.transact
  return buyerUsageAction(session,issuer,'stock',async(owner,items)=>{
    check(sameBuyer(owner,expected)&&requestNumber(itemId)&&issuer.transact===transact)
    const {offer,current}=await selectStock(owner,stockItem(items,itemId),resolve)
    return {offer,selection:{itemId,current:()=>issuer.transact===transact&&current()}}
  })
}

// Private composition for a selected catalog edition. The browser cannot
// select a buyer or supply its own product, permission or storage adapter.
export function createBuyerUsageAction(session:()=>Promise<CheckoutSession>,selection:PackingKey,
  catalog:SupplyReader|null,issuer:UsageIssuer|null,retain?:RetainRead,connected?:()=>boolean){
  const {sku,specRevision,packingRevision}=selection
  // Keep the original checkout issuer through validate and the reply. A
  // provider replacement cannot accept the previous provider's command.
  const transact=issuer?.transact
  const current=()=>issuer?.transact===transact&&(!connected||connected())
  return buyerUsageAction(session,issuer,'purchase',catalog?(async owner=>{
    const offer=await catalog.offer(owner,{sku,specRevision})
    check(offer?.packing&&sameProduct(offer.product,{sku,specRevision})&&offer.packing.packingRevision===packingRevision)
    return {offer,selection:{current}}
  }):null,retain)
}

function buyerUsageAction(session:()=>Promise<CheckoutSession>,issuer:UsageIssuer|null,route:'stock'|'purchase',
  select:((owner:ClientScope,items:readonly CustomerStock[])=>Promise<{offer:CatalogOffer;selection:SelectionCheck}>)|null,
  retain?:RetainRead){
  const held={state:'held'} as const
  return async (input:BuyerUsageCommand)=>{
    try{
      if(typeof window!=='undefined'||!select||!issuer)return held
      const command=structuredClone(input)
      if(command.kind==='read')check(isRecord(command,['kind']))
      else check((command.kind==='share'?isRecord(command,['kind','version','agreed','usage']):
        command.kind==='withdraw'&&isRecord(command,['kind','version']))&&
        typeof command.version==='string'&&/^[a-f0-9]{64}$/.test(command.version))
      const db=await session(),{owner,items}=await workspace(db)
      const {offer,selection}=await select(owner,items)
      check(selection.current())
      const master=structuredClone({product:offer.product,packing:offer.packing})
      // Both buyer forms promise both uses when saving. The owner may still
      // inspect and withdraw a replenishment-only declaration from stock.
      const comparison=command.kind==='share'||(route==='purchase'&&command.kind==='read')
      const access=usageAccess({db,selectedBuyer:owner,retain,selection,comparison},master,issuer)
      const result=await access(command.kind==='read'?undefined:{version:command.version,
        command:command.kind==='withdraw'?{kind:'withdraw'}:{kind:'share',agreed:command.agreed,usage:command.usage}})
      if(result.state!=='read')return result
      check(result.version)
      const {current,version}=result
      const view={state:'read',unit:master.product.unit,version,
        ...(result.replenishmentOnly?{replenishmentOnly:true as const}:{})} as const
      if(!current)return {...view,usage:null}
      // Restore the entered decimal and period exactly. A rounded day/month
      // display must never become a new declaration.
      const places=String(current.scale).length-1
      const digits=String(current.quantity).padStart(places+1,'0')
      const text=places?digits.slice(0,-places)+'.'+digits.slice(-places):digits
      return {...view,usage:{text,period:current.period}}
    }catch{return held}
  }
}
