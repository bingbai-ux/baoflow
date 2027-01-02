import { fitsProduct, type CatalogOffer } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import { amount, check, id, isoDay, stableSnapshot } from './check'
import type { UsageStatement } from './usage'

type Item=Pick<UsageStatement,'clientId'|'sku'|'specRevision'|'packingRevision'|'unit'>
type Key=Item & Pick<ClientScope,'actorId'>
type Period=Readonly<{from:string;through:string}>
type Edition=Period & Pick<UsageStatement,'consentId'|'consentRevision'|'evidenceId'|'revision'> &
  Readonly<{sitesRevision:number}>
type Read<T>=(key:Key)=>Promise<Readonly<{key:Key;record:T;invalidated:AbortSignal}>|null>
type SiteSales=Item & Period & Readonly<{
  siteId:string;complete:boolean
  lines:readonly Readonly<{evidenceId:string;kind:'sale';on:string;quantity:number}>[]
}>

// The three server owners return their own scope and current edition. Revoke
// the corresponding signal on a change, including a corrected or void sale.
// A stock holding, shipment or replenishment grant cannot authorise this read.
export interface ActualUsageSource {
  permission:Read<Edition & Readonly<{
    scope:'all-sites';purpose:'quantity-comparison';active:boolean;fromMs:number;untilMs:number
  }>>
  sites:Read<Period & Readonly<{revision:number;complete:boolean;ids:readonly string[]}>>
  sales:Read<Edition & Readonly<{source:'pos';rows:readonly SiteSales[]}>>
}

function selected(owner:ClientScope,{product,packing,price}:CatalogOffer):Key|null{
  if(owner?.role!=='client'||!id(owner.actorId)||!id(owner.clientId)||product?.standard!==true||
    !packing||!fitsProduct(product,packing)||product.basis?.kind!=='approved'||packing.basis?.kind!=='approved'||
    ![product.catalogId,product.sku,product.specRevision,packing.packingRevision,
      product.basis.reference,packing.basis.reference].every(id)||
    price && (price.clientId!==owner.clientId||price.sku!==product.sku||price.unit!==product.unit||
      price.specRevision!==product.specRevision||price.packingRevision!==packing.packingRevision))return null
  return {actorId:owner.actorId,clientId:owner.clientId,sku:product.sku,specRevision:product.specRevision,
    packingRevision:packing.packingRevision,unit:product.unit}
}

// Calendar days across all sites, not site-days. An explicitly complete empty
// register means zero. Missing coverage never supplies an initial estimate.
export async function readActualUsage(owner:ClientScope,offer:CatalogOffer,source:ActualUsageSource|null){
  if(typeof window!=='undefined'||!source)return null
  try{
    const key=selected(owner,offer)
    if(!key)return null
    const stamp=stableSnapshot(key),signals:AbortSignal[]=[]
    const catalog=stableSnapshot([offer.product,offer.packing])
    const {permission,sites,sales}=source
    const read=async<T>(reader:Read<T>)=>{
      const issued=await reader.call(source,{...key})
      check(issued && issued.invalidated instanceof AbortSignal && !issued.invalidated.aborted &&
        stableSnapshot(issued.key)===stamp && issued.record!=null,'使用量の対象と発行版を確認してください')
      signals.push(issued.invalidated)
      return structuredClone(issued.record)
    }
    const grant=await read(permission)
    const {from,through,consentId,consentRevision,evidenceId,revision,sitesRevision,fromMs,untilMs}=grant
    const samePeriod=(p:Period)=>p.from===from&&p.through===through
    const valid=()=>{
      try{
        const now=Date.now()
        return fromMs<=now&&now<untilMs&&!signals.some(s=>s.aborted)&&
          source.permission===permission&&source.sites===sites&&source.sales===sales&&
          stableSnapshot(selected(owner,offer))===stamp&&stableSnapshot([offer.product,offer.packing])===catalog
      }catch{return false}
    }
    if(grant.active!==true||grant.scope!=='all-sites'||grant.purpose!=='quantity-comparison'||
      !id(consentId)||!id(evidenceId)||![consentRevision,revision,sitesRevision].every(n=>amount(n,1))||
      !isoDay(from)||!isoDay(through)||from>through||!amount(fromMs)||!amount(untilMs)||
      Date.parse(through+'T00:00:00+09:00')+86400000>Date.now()||!valid())return null
    const roster=await read(sites)
    if(!samePeriod(roster)||roster.revision!==sitesRevision||roster.complete!==true||
      !Array.isArray(roster.ids)||!roster.ids.length||!roster.ids.every(id)||!valid())return null
    const remaining=new Set(roster.ids)
    if(remaining.size!==roster.ids.length)return null
    const pos=await read(sales)
    if(pos.source!=='pos'||!samePeriod(pos)||pos.sitesRevision!==sitesRevision||
      pos.consentId!==consentId||pos.consentRevision!==consentRevision||
      pos.evidenceId!==evidenceId||pos.revision!==revision||!Array.isArray(pos.rows))return null
    const seen=new Set<string>()
    let quantity=0
    for(const site of pos.rows){
      if(!remaining.delete(site.siteId)||site.complete!==true||!samePeriod(site)||!Array.isArray(site.lines)||
        site.clientId!==key.clientId||site.sku!==key.sku||site.specRevision!==key.specRevision||
        site.packingRevision!==key.packingRevision||site.unit!==key.unit)return null
      for(const line of site.lines){
        if(line.kind!=='sale'||!id(line.evidenceId)||seen.has(line.evidenceId)||!amount(line.quantity,1)||
          !isoDay(line.on)||line.on<from||line.on>through)return null
        seen.add(line.evidenceId)
        quantity+=line.quantity
      }
    }
    if(remaining.size||!amount(quantity)||!valid())return null
    const invalidated=AbortSignal.any(signals)
    const days=(Date.parse(through)-Date.parse(from))/86400000+1
    return {quantity,days,from,through,invalidated,active:()=>!invalidated.aborted&&valid()}
  }catch{return null}
}
