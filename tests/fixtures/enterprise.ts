// Executable acceptance examples, not a checkout handler, grant or order.
// Only synthetic projections from the isolated contracts are accepted.
import { reviewTier, sameProduct, tierFromOption, type CatalogOffer, type DesignRef } from '../../src/lib/contracts/catalog'
import { taxOnSubtotal, type CheckoutIntent, type LineSelection } from '../../src/lib/contracts/operations'
import type { ClientScope } from '../../src/lib/contracts/work'
import { validQuantity } from '../../src/lib/process/offer-format'
import { artworkId } from '../../src/lib/process/artwork'
import { buyer, carton, exerciseNow, paperCup, priceBook } from './standard-cup'

const id=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0')
const ids=(...keys:string[])=>keys.every(k=>typeof k==='string'&&artworkId.test(k))
const day=(value:string)=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&
  new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0
const timestamp=(s:string)=>typeof s==='string'&&day(s.slice(0,10))&&
  /^.{10}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:[0-5]\d)$/.test(s)&&Number.isFinite(Date.parse(s))
const inTerm=(from:string,until:string,at:number)=>timestamp(from)&&timestamp(until)&&
  Number.isFinite(at)&&Date.parse(from)<=at&&at<Date.parse(until)
// Property insertion order can change when the cart is reloaded.
function snapshot(value:unknown){
  return JSON.stringify(value,(_key,v)=>v && typeof v==='object' && !Array.isArray(v)
    ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)
}
function exact(value:object,fields:string){
  return Object.keys(value).sort().join(' ')===fields.split(' ').sort().join(' ')
}
// This fixture represents one authorized master revision. Keep its independent
// copy outside the mutable application, including size, weight and carton count.
const registered=snapshot([paperCup,carton])
const tenant=(n:number):ClientScope=>({...buyer,actorId:id(n)})
type Role='request'|'approve'|'receive'
type Grant={actorId:string;clientId:string;role:Role;version:number;active:boolean;sites:string[];from:string;until:string}
type Allocation={siteId:string;addressId:string;addressVersion:number;quantity:number;dueOn:string}

export function enterpriseSample(){
  const applicant:ClientScope={...buyer},approver=tenant(1),siteA=tenant(2),siteB=tenant(3)
  const from='2027-01-01T00:00:00+09:00',until='2028-01-01T00:00:00+09:00'
  const sites=[{siteId:id(4),label:'拠点A',addressId:id(6),addressVersion:1,clientId:applicant.clientId},
    {siteId:id(5),label:'拠点B',addressId:id(7),addressVersion:1,clientId:applicant.clientId}]
  const grant=(actor:ClientScope,role:Role,assigned=sites):Grant=>({
    actorId:actor.actorId,clientId:actor.clientId,role,sites:assigned.map(s=>s.siteId),active:true,version:1,from,until,
  })
  const grants=[grant(applicant,'request'),grant(approver,'approve'),grant(siteA,'receive',[sites[0]]),
    grant(siteB,'receive',[sites[1]])]
  const priceRevision=id(8)
  const {sku,specRevision}=paperCup
  const offer:CatalogOffer={product:paperCup,packing:carton,price:{...priceBook,priceRevision,
    basis:{kind:'synthetic',reference:'合成の法人向け価格 第1版'},
    tiers:[tierFromOption({quote_id:id(9),spec_revision:specRevision,price_revision:priceRevision,
      quantity:500,quantity_unit:'個',unit_jpy:24,net_jpy:12000,tax_jpy:13200})]}}
  const design:DesignRef={clientId:applicant.clientId,sku,specRevision,id:id(10),revision:id(11),rights:'cleared'}
  const delivery={kind:'store',addressId:id(12),planId:id(13),planRevision:id(14)} as const
  const contract={id:id(15),clientId:applicant.clientId,version:1,from,until,currency:'JPY',unit:'個',coverage:'split-included',
    sku,specRevision,packingRevision:carton.packingRevision,priceRevision,quoteId:id(9),amountJpy:13200,taxRate:10,
    designId:design.id,designRevision:design.revision,minimumUnits:100,siteIds:sites.map(s=>s.siteId),delivery,
    approverId:approver.actorId,overdue:false,remainingAnnual:1000,budgetJpy:50000,creditJpy:30000}
  const line:LineSelection={sku,specRevision,packingRevision:carton.packingRevision,priceRevision,
    quantity:500,unit:'個',design:{...design},delivery:{...delivery}}
  const intent:CheckoutIntent={clientId:applicant.clientId,requestId:id(16),dealId:null,lines:[line]}
  const allocations:Allocation[]=sites.map(({siteId,addressId,addressVersion},n)=>({siteId,addressId,addressVersion,
    quantity:n?300:200,dueOn:n?'2027-01-25':'2027-01-18'}))
  return structuredClone({applicant,approver,siteA,siteB,sites,grants,offer,design,contract,intent,allocations,
    nowMs:Date.parse(exerciseNow),recordedAt:Date.parse('2027-02-03T00:00:00Z'),revision:1})
}
export type EnterpriseCase=ReturnType<typeof enterpriseSample>

function permission(c:EnterpriseCase,scope:ClientScope,role:Role,at=c.nowMs){
  const assigned=c.grants.filter(g=>g.actorId===scope.actorId && g.role===role)
  const grant=assigned[0]
  if(scope.role!=='client'||!ids(scope.actorId,scope.clientId)||scope.clientId!==c.contract.clientId||
      assigned.length!==1 || grant.clientId!==scope.clientId||grant.active!==true||!positive(grant.version)||
      !inTerm(grant.from,grant.until,at)||!grant.sites.length||new Set(grant.sites).size!==grant.sites.length||
      grant.sites.some(siteId=>!ids(siteId)||c.sites.filter(s=>s.siteId===siteId&&s.clientId===grant.clientId).length!==1))
    throw Error('法人・担当拠点・委任の期限を確認してください')
  return grant
}

export function reviewEnterprise(c:EnterpriseCase,intent:CheckoutIntent=c.intent){
  const {contract:t,offer,applicant,approver,nowMs,design}=c
  const writer=permission(c,applicant,'request'),reviewer=permission(c,approver,'approve')
  if (writer.actorId===reviewer.actorId||reviewer.actorId!==t.approverId)
    throw Error('申請者と異なる指定の承認者が必要です')
  if (!exact(intent,'clientId requestId dealId lines')||intent.clientId!==t.clientId||!ids(intent.requestId,t.id,t.quoteId,t.designId,t.designRevision)||
      intent.dealId!==null||intent.lines.length!==1||!positive(t.version)||!positive(c.revision)||
      t.currency!=='JPY'||t.coverage!=='split-included'||!inTerm(t.from,t.until,nowMs)||t.overdue!==false)
    throw Error('新しい申請1行と有効な法人契約・掛け払い条件を確認してください')
  if(snapshot([offer.product,offer.packing])!==registered)
    throw Error('申請に使った商品と梱包を登録版と照合してください')
  const l=intent.lines[0],d=l.delivery,a=l.design
  if(!exact(l,'sku specRevision packingRevision priceRevision quantity unit design delivery')||
      !exact(d,'kind addressId planId planRevision')||!a||!exact(a,'id revision sku specRevision clientId rights')||
      !ids(l.specRevision,l.packingRevision,l.priceRevision,d.addressId)||!offer.product.specification.drawing||
      l.unit!==offer.product.unit||l.unit!==t.unit||
      !sameProduct(t,l)||!sameProduct(offer.product,l)||l.unit!=='個'||l.packingRevision!==t.packingRevision||
      l.priceRevision!==t.priceRevision||offer.packing?.packingRevision!==l.packingRevision||
      offer.price?.priceRevision!==l.priceRevision||!timestamp(offer.price.expiresAt)||d.kind!=='store'||!ids(d.planId,d.planRevision)||
      t.delivery.kind!=='store'||d.planId!==t.delivery.planId||d.planRevision!==t.delivery.planRevision||
      d.addressId!==t.delivery.addressId||!sameProduct(a,l)||!sameProduct(design,l)||
      a.id!==t.designId||a.revision!==t.designRevision||a.clientId!==t.clientId||a.rights!=='cleared'||
      design.rights!=='cleared'||design.clientId!==t.clientId||a.id!==design.id||a.revision!==design.revision)
    throw Error('申請の商品・梱包・デザイン・価格・分納条件を再確認してください')
  const price=reviewTier(offer,t.clientId,l.quantity,nowMs,'exercise')
  const packing=offer.packing
  if(price.state!=='review'||price.tier.quoteId!==t.quoteId||price.tier.grossJpy!==t.amountJpy||
      taxOnSubtotal(price.tier.netJpy,t.taxRate)!==t.amountJpy-price.tier.netJpy||
      ![t.amountJpy,t.budgetJpy,t.creditJpy,t.remainingAnnual,t.minimumUnits,packing.unitsPerCarton].every(positive)||
      l.quantity<t.minimumUnits||l.quantity>t.remainingAnnual||t.amountJpy>Math.min(t.budgetJpy,t.creditJpy))
    throw Error('契約価格・年間数量・部門予算・与信枠のいずれかを再確認してください')

  const seen=new Set<string>(),addresses=new Set<string>()
  const sites=c.allocations.map(row=>{
    const matches=c.sites.filter(s=>s.siteId===row.siteId)
    const site=matches[0]
    if(matches.length!==1||!ids(row.siteId,row.addressId)||seen.has(row.siteId)||addresses.has(row.addressId)||
        site.clientId!==t.clientId||site.addressId!==row.addressId||site.addressVersion!==row.addressVersion||
        !positive(row.addressVersion)||!site.label.trim()||!t.siteIds.includes(row.siteId)||
        !writer.sites.includes(row.siteId)||!reviewer.sites.includes(row.siteId)||
        !day(row.dueOn)||!inTerm(t.from,t.until,Date.parse(row.dueOn+'T00:00:00+09:00'))||
        row.dueOn<new Date(nowMs+9*3600000).toISOString().slice(0,10)||
        !validQuantity(row.quantity)||row.quantity%packing.unitsPerCarton!==0)
      throw Error('拠点の所属・住所版・希望日・箱単位を確認してください')
    seen.add(row.siteId)
    addresses.add(row.addressId)
    return {siteId:site.siteId,label:site.label,quantity:row.quantity,cartons:row.quantity/packing.unitsPerCarton,dueOn:row.dueOn}
  })
  if(sites.length!==2||sites.reduce((sum,s)=>sum+s.quantity,0)!==l.quantity)
    throw Error('2拠点への配分が申請数量と一致しません')
  // Internal equality check against a server-side review snapshot only.
  // This is not a signature, an approval token or an address for a recipient.
  const stamp=snapshot([intent,c.revision,t,writer,reviewer,offer,design,c.allocations,sites])
  return {state:'review' as const,stamp,requestId:intent.requestId,clientId:t.clientId,quantity:l.quantity,
    cartons:l.quantity/packing.unitsPerCarton,amountJpy:t.amountJpy,contractVersion:t.version,
    approverId:approver.actorId,sites}
}

type Review=ReturnType<typeof reviewEnterprise>
type Approved=Omit<Review,'state'>&{state:'approved';revision:number;approvedAt:number}
// Each case is one isolated scenario. Replaying the same request cannot update
// the original time or change allocation under an already decided revision.
const decisions=new WeakMap<EnterpriseCase,Map<string,{result:Approved;copy:string}>>()
export function approveEnterprise(c:EnterpriseCase,review:Review,scope:ClientScope){
  const actor=permission(c,scope,'approve')
  const fresh=reviewEnterprise(c)
  if (actor.actorId!==fresh.approverId||actor.actorId===c.applicant.actorId||
      snapshot(review)!==snapshot(fresh))throw Error('承認担当と申請内容を照合し、新しい版で決裁してください')
  const ledger=decisions.get(c)??new Map<string,{result:Approved;copy:string}>()
  const prior=ledger.get(fresh.requestId)
  if(prior){
    if(snapshot(prior.result)!==prior.copy||prior.result.revision>c.revision||
        (prior.result.revision===c.revision&&prior.result.stamp!==fresh.stamp))
      throw Error('既に決裁済みです。訂正には新しい版が必要です')
    if(prior.result.revision===c.revision)return prior.result
  }
  const approved:Approved={...fresh,state:'approved',revision:c.revision,approvedAt:c.nowMs}
  ledger.set(approved.requestId,{result:approved,copy:snapshot(approved)})
  decisions.set(c,ledger)
  return approved
}

type Movement=Readonly<{
  id:string;kind:'dispatch'|'receive'|'return';clientId:string;requestId:string;revision:number
  siteId:string;quantity:number;unit:'個';source:string|null;on:string
}>
export function enterpriseEvents():Movement[]{
  const c=enterpriseSample()
  function entry(n:number,kind:Movement['kind'],site:number,quantity:number,source:number|null,on:string):Movement {
    return {id:id(n),kind,clientId:c.intent.clientId,requestId:c.intent.requestId,revision:c.revision,siteId:c.sites[site].siteId,
      quantity,unit:'個',source:source===null?null:id(source),on}
  }
  return [
    entry(20,'dispatch',0,200,null,'2027-01-16'),entry(21,'receive',0,200,20,'2027-01-18'),
    entry(22,'dispatch',1,300,null,'2027-01-22'),entry(23,'receive',1,200,22,'2027-01-25'),
    entry(24,'receive',1,100,22,'2027-01-26'),entry(25,'return',1,100,24,'2027-02-02'),
  ]
}

// Read already recorded movements only. Approval cannot create shipments.
// Use original split amounts after contracting; price changes never rewrite history.
export function enterpriseProgress(c:EnterpriseCase,approved:Approved,events:readonly Movement[],scope:ClientScope=c.approver){
  const record=decisions.get(c)?.get(approved.requestId)
  if(record?.result!==approved||record.copy!==snapshot(approved)||approved.clientId!==scope.clientId)
    throw Error('承認記録を照合してください')
  const at=Math.max(c.recordedAt,c.nowMs)
  const authority=permission(c,scope,scope.actorId===approved.approverId?'approve':'receive',at)
  const through=new Date(at+9*3600000).toISOString().slice(0,10)
  const rows=approved.sites.map(site=>({...site,shipped:0,accepted:0,returned:0}))
  const seen=new Map<string,Movement>(),used=new Map<string,number>()
  for(const event of events){
    const old=seen.get(event.id)
    if(old && snapshot(old)===snapshot(event))continue
    const row=rows.find(r=>r.siteId===event.siteId)
    if(old||!row||!ids(event.id)||!positive(event.quantity)||!day(event.on)||event.unit!=='個'||
       event.clientId!==approved.clientId||event.requestId!==approved.requestId||event.revision!==approved.revision||
       event.on>through||event.on<new Date(approved.approvedAt+9*3600000).toISOString().slice(0,10))
      throw Error('処理番号・法人・申請版・対象拠点を照合してください')
    if(event.kind==='dispatch'){
      if(event.source!==null||event.quantity%(row.quantity/row.cartons)!==0||event.quantity+row.shipped>row.quantity)
        throw Error('出庫数が箱単位・拠点の配分と一致しません')
      row.shipped+=event.quantity
    }else{
      const source=event.source && seen.get(event.source)
      if(!source||source.siteId!==row.siteId||event.on<source.on||
         !((event.kind==='receive'&&source.kind==='dispatch')||(event.kind==='return'&&source.kind==='receive')))
        throw Error('対象の便と検収記録を照合してください')
      const total=(used.get(source.id)??0)+event.quantity
      if(total>source.quantity)throw Error('検収数・返品数が元の記録を超えています')
      used.set(source.id,total)
      if(event.kind==='receive')row.accepted+=event.quantity
      else row.returned+=event.quantity
    }
    seen.set(event.id,event)
  }
  const sites=rows.filter(r=>authority.sites.includes(r.siteId)).map(r=>({...r,pending:r.quantity-r.accepted}))
  if(!sites.length)throw Error('担当拠点の配送がありません')
  const total=(key:'quantity'|'shipped'|'accepted'|'returned'|'pending')=>sites.reduce((sum,row)=>sum+row[key],0)
  return {sites,quantity:total('quantity'),shipped:total('shipped'),accepted:total('accepted'),
    returned:total('returned'),pending:total('pending'),retained:total('accepted')-total('returned')}
}
