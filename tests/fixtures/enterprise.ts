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
const day=(value:string)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&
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
function plain(value:unknown):value is Record<string,unknown>{
  return !!value && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype
}
function exact(value:unknown,fields:string){
  const keys=fields.split(' ')
  return plain(value) && Reflect.ownKeys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k))
}
// JSON arrays only. Objects with a length, holes, or additional properties are
// not an alternate representation for a line, allocation or list of sites.
function list(value:unknown):value is readonly unknown[]{
  if(!Array.isArray(value)||Object.getPrototypeOf(value)!==Array.prototype)return false
  const keys=Object.keys(value)
  return keys.length===value.length && Reflect.ownKeys(value).length===keys.length+1 &&
    keys.every((key,i)=>key===String(i))
}
// Compare primitive types and field names, independently of key order or a
// caller's JSON conversion. The private reference is never returned by a view.
function same(value:unknown,reference:unknown):boolean{
  if(value===reference)return true
  if(Array.isArray(reference))
    return list(value) && value.length===reference.length && reference.every((v,i)=>same(value[i],v))
  if(!plain(value)||!plain(reference))return false
  const keys=Object.keys(reference)
  return Reflect.ownKeys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k)&&same(value[k],reference[k]))
}
// The master rows are distinct. Equal cardinality and one match for each
// master row rejects duplicates while allowing these lists to be reordered.
function sameRows(rows:readonly unknown[],master:readonly unknown[]){
  return list(rows) && rows.length===master.length && master.every(v=>rows.some(r=>same(r,v)))
}
const tenant=(n:number):ClientScope=>({...buyer,actorId:id(n)})
type Role='request'|'approve'|'receive'
type Grant={actorId:string;clientId:string;role:Role;version:number;active:boolean;sites:string[];from:string;until:string}
type Allocation={siteId:string;addressId:string;addressVersion:number;quantity:number;dueOn:string}

// Independent synthetic registrations. Construct once, before any application
// is handed out. The high-value tax check never edits the normal price book.
const normal={contractId:id(15),requestId:id(16),priceRevision:id(8),quoteId:id(9),
  unitJpy:24,netJpy:12000,amountJpy:13200,budgetJpy:50000,creditJpy:30000,reference:'合成の法人向け価格 第1版'}
const taxExample={contractId:id(30),requestId:id(31),priceRevision:id(32),quoteId:id(33),
  unitJpy:200000,netJpy:100000000,amountJpy:110000000,budgetJpy:120000000,creditJpy:120000000,reference:'合成の大口税額照合 第1版'}
function registration(quote:typeof normal){
  const applicant:ClientScope={...buyer},approver=tenant(1),siteA=tenant(2),siteB=tenant(3)
  const from='2027-01-01T00:00:00+09:00',until='2028-01-01T00:00:00+09:00'
  const sites=[{siteId:id(4),label:'拠点A',addressId:id(6),addressVersion:1,clientId:applicant.clientId},
    {siteId:id(5),label:'拠点B',addressId:id(7),addressVersion:1,clientId:applicant.clientId}]
  const grant=(actor:ClientScope,role:Role,assigned=sites):Grant=>({
    actorId:actor.actorId,clientId:actor.clientId,role,sites:assigned.map(s=>s.siteId),active:true,version:1,from,until,
  })
  const grants=[grant(applicant,'request'),grant(approver,'approve'),grant(siteA,'receive',[sites[0]]),
    grant(siteB,'receive',[sites[1]])]
  const {priceRevision,quoteId,unitJpy,netJpy,amountJpy,budgetJpy,creditJpy}=quote
  const {sku,specRevision}=paperCup
  const offer:CatalogOffer={product:paperCup,packing:carton,price:{...priceBook,priceRevision,
    basis:{kind:'synthetic',reference:quote.reference},
    tiers:[tierFromOption({quote_id:quoteId,spec_revision:specRevision,price_revision:priceRevision,
      quantity:500,quantity_unit:'個',unit_jpy:unitJpy,net_jpy:netJpy,tax_jpy:amountJpy})]}}
  const design:DesignRef={clientId:applicant.clientId,sku,specRevision,id:id(10),revision:id(11),rights:'cleared'}
  const delivery={kind:'store',addressId:id(12),planId:id(13),planRevision:id(14)} as const
  const contract={id:quote.contractId,clientId:applicant.clientId,version:1,from,until,currency:'JPY',unit:'個',coverage:'split-included',
    sku,specRevision,packingRevision:carton.packingRevision,priceRevision,quoteId,amountJpy,taxRate:10,
    designId:design.id,designRevision:design.revision,minimumUnits:100,siteIds:sites.map(s=>s.siteId),delivery,
    approverId:approver.actorId,overdue:false,remainingAnnual:1000,budgetJpy,creditJpy}
  const line:LineSelection={sku,specRevision,packingRevision:carton.packingRevision,priceRevision,
    quantity:500,unit:'個',design:{...design},delivery:{...delivery}}
  const intent:CheckoutIntent={clientId:applicant.clientId,requestId:quote.requestId,dealId:null,lines:[line]}
  const allocations:Allocation[]=sites.map(({siteId,addressId,addressVersion},n)=>({siteId,addressId,addressVersion,
    quantity:n?300:200,dueOn:n?'2027-01-25':'2027-01-18'}))
  return structuredClone({applicant,approver,siteA,siteB,sites,grants,offer,design,contract,intent,allocations,
    nowMs:Date.parse(exerciseNow),recordedAt:Date.parse('2027-02-03T00:00:00Z'),revision:1})
}
const standard=registration(normal),taxBoundary=registration(taxExample)
export type EnterpriseCase=ReturnType<typeof registration>
export function enterpriseSample(){return structuredClone(standard)}
export function enterpriseTaxSample(){return structuredClone(taxBoundary)}

function verifyTerms(c:EnterpriseCase){
  const {contract:t,offer,design}=c
  const master=[standard,taxBoundary].find(m=>m.contract.id===t?.id)
  if(!master || !same(offer?.product,master.offer.product) || !same(offer?.packing,master.offer.packing))
    throw Error('法人申請に使った契約・商品と梱包を登録版と照合してください')
  if(!exact(offer,'product packing price')||!same(offer.price,master.offer.price)||!same(design,master.design))
    throw Error('法人申請の契約価格・見積・デザインを登録版と照合してください')
  const {remainingAnnual,budgetJpy,creditJpy}=t
  const registered=master.contract
  // A fresh balance can be lower than its ceiling. Never substitute new
  // contractual terms, higher limits or a new delivery plan at the same ID.
  if(![remainingAnnual,budgetJpy,creditJpy].every(positive) ||
     remainingAnnual>registered.remainingAnnual || budgetJpy>registered.budgetJpy || creditJpy>registered.creditJpy ||
     !same(t,{...registered,remainingAnnual,budgetJpy,creditJpy}))
    throw Error('法人契約価格・利用枠・分納先の登録版を確認してください')
}

const participants=['applicant','approver','siteA','siteB'] as const
function permission(c:EnterpriseCase,scope:ClientScope,role:Role,at=c.nowMs){
  if(!participants.every(k=>same(c[k],standard[k])) ||
     !sameRows(c.sites,standard.sites) || !sameRows(c.grants,standard.grants))
    throw Error('法人の担当拠点・配送先・委任の登録版を照合してください')
  const assigned=c.grants.filter(g=>g.actorId===scope?.actorId && g.role===role)
  const grant=assigned[0]
  if(scope?.role!=='client'||!ids(scope.actorId,scope.clientId)||scope.clientId!==c.contract.clientId||
      assigned.length!==1 || grant.clientId!==scope.clientId||grant.active!==true||!positive(grant.version)||
      !inTerm(grant.from,grant.until,at)||!grant.sites.length||new Set(grant.sites).size!==grant.sites.length||
      grant.sites.some(siteId=>!ids(siteId)||c.sites.filter(s=>s.siteId===siteId&&s.clientId===grant.clientId).length!==1))
    throw Error('法人・担当拠点・委任の期限を確認してください')
  return grant
}

export function reviewEnterprise(c:EnterpriseCase,intent:CheckoutIntent=c.intent){
  const {contract:t,offer,applicant,approver,nowMs,design}=c
  verifyTerms(c)
  const writer=permission(c,applicant,'request'),reviewer=permission(c,approver,'approve')
  if (writer.actorId===reviewer.actorId||reviewer.actorId!==t.approverId)
    throw Error('申請者と異なる指定の承認者が必要です')
  if (!exact(intent,'clientId requestId dealId lines')||intent.clientId!==t.clientId||!ids(intent.requestId,t.id,t.quoteId,t.designId,t.designRevision)||
      intent.dealId!==null||!list(intent.lines)||intent.lines.length!==1||!positive(t.version)||!positive(c.revision)||
      t.currency!=='JPY'||t.coverage!=='split-included'||!inTerm(t.from,t.until,nowMs)||t.overdue!==false)
    throw Error('新しい申請1行と有効な法人契約・掛け払い条件を確認してください')
  const l=intent.lines[0]
  if(!exact(l,'sku specRevision packingRevision priceRevision quantity unit design delivery')||!validQuantity(l.quantity))
    throw Error('申請の明細と数量を確認してください')
  const d=l.delivery,a=l.design
  if(!exact(d,'kind addressId planId planRevision')||!a||!exact(a,'id revision sku specRevision clientId rights')||!same(a,design)||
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
  // Both registered exercise quotes use whole-yen units. This checks their
  // consistency without replacing a quoted total with a rounded display price.
  if(price.state!=='review'||price.tier.quoteId!==t.quoteId||price.tier.grossJpy!==t.amountJpy||
      !positive(price.tier.unitJpy)||price.tier.unitJpy*l.quantity!==price.tier.netJpy||
      taxOnSubtotal(price.tier.netJpy,t.taxRate)!==t.amountJpy-price.tier.netJpy||
      ![t.amountJpy,t.budgetJpy,t.creditJpy,t.remainingAnnual,t.minimumUnits,packing.unitsPerCarton].every(positive)||
      l.quantity<t.minimumUnits||l.quantity>t.remainingAnnual||t.amountJpy>Math.min(t.budgetJpy,t.creditJpy))
    throw Error('契約価格・年間数量・部門予算・与信枠のいずれかを再確認してください')

  if(!list(c.allocations)||c.allocations.length!==t.siteIds.length)
    throw Error('拠点ごとの配分を確認してください')
  const seen=new Set<string>(),addresses=new Set<string>()
  const sites=c.allocations.map(row=>{
    if(!exact(row,'siteId addressId addressVersion quantity dueOn'))
      throw Error('拠点の配分に確認できない項目があります')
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
  // Site IDs, not array positions, identify deliveries. Only reorder after
  // checking every address, quantity, due date and uniqueness above.
  const bySite=(a:{siteId:string},b:{siteId:string})=>t.siteIds.indexOf(a.siteId)-t.siteIds.indexOf(b.siteId)
  sites.sort(bySite)
  // Internal equality check against a server-side review snapshot only.
  // This is not a signature, an approval token or an address for a recipient.
  const stamp=snapshot([intent,c.revision,t,writer,reviewer,offer,design,c.allocations.slice().sort(bySite),sites])
  return {state:'review' as const,stamp,requestId:intent.requestId,clientId:t.clientId,quantity:l.quantity,
    cartons:l.quantity/packing.unitsPerCarton,amountJpy:t.amountJpy,contractVersion:t.version,
    approverId:approver.actorId,sites}
}

type Review=ReturnType<typeof reviewEnterprise>
type Approved=Omit<Review,'state'>&{state:'approved';revision:number;approvedAt:number}
// Each case is one isolated scenario. Replaying the same request cannot update
// the original time or change allocation under an already decided revision.
const decisions=new WeakMap<EnterpriseCase,Map<string,{result:Approved;copy:Approved}>>()
export function approveEnterprise(c:EnterpriseCase,review:Review,scope:ClientScope){
  const actor=permission(c,scope,'approve')
  const fresh=reviewEnterprise(c)
  if (actor.actorId!==fresh.approverId||actor.actorId===c.applicant.actorId||
      !same(review,fresh))throw Error('承認担当と申請内容を照合し、新しい版で決裁してください')
  const ledger=decisions.get(c)??new Map<string,{result:Approved;copy:Approved}>()
  const prior=ledger.get(fresh.requestId)
  if(prior){
    if(!same(prior.result,prior.copy)||prior.result.revision>c.revision||
        (prior.result.revision===c.revision&&prior.result.stamp!==fresh.stamp))
      throw Error('既に決裁済みです。訂正には新しい版が必要です')
    if(prior.result.revision===c.revision)return prior.result
  }
  const approved:Approved={...fresh,state:'approved',revision:c.revision,approvedAt:c.nowMs}
  ledger.set(approved.requestId,{result:approved,copy:structuredClone(approved)})
  decisions.set(c,ledger)
  return approved
}

function requireDecision(c:EnterpriseCase,approved:Approved){
  const record=decisions.get(c)?.get(approved.requestId)
  if(record?.result!==approved||!same(approved,record.copy))
    throw Error('承認記録を照合してください')
}

// Reading a past receipt is not permission to submit again. Today's delegation
// still applies, but a later quote expiry must not hide the stored result.
export function requireReceiptAccess(c:EnterpriseCase,approved:Approved,scope:ClientScope){
  requireDecision(c,approved)
  const actor=permission(c,scope,'approve')
  if(actor.actorId!==approved.approverId || actor.clientId!==approved.clientId ||
     c.contract.approverId!==actor.actorId || c.intent.clientId!==approved.clientId ||
     c.intent.requestId!==approved.requestId || c.revision!==approved.revision ||
     !Number.isSafeInteger(c.nowMs) || c.nowMs<approved.approvedAt)
    throw Error('決裁本人と元の申請版を照合してください')
}

// For the isolated limits exercise only. Reopen the original decision and
// independently recheck today's application before holding or confirming.
export function enterpriseConsent(c:EnterpriseCase,approved:Approved){
  requireDecision(c,approved)
  const current=reviewEnterprise(c)
  const {approvedAt}=approved,expiresAt=c.offer.price?.expiresAt
  if(!expiresAt||approvedAt>c.nowMs||
     !same(approved,{...current,state:'approved',approvedAt,revision:c.revision}))
    throw Error('元の決裁と現行の契約・申請を照合してください')
  // The review stamp already binds the exact lines, contract, quote,
  // approver, applicant, grants and site allocations. This is not a token.
  return structuredClone({...approved,applicantId:c.applicant.actorId,expiresAt})
}

type Movement=Readonly<{
  id:string;kind:'dispatch'|'receive'|'return';clientId:string;requestId:string;revision:number
  siteId:string;quantity:number;unit:'個';source:string|null;on:string
}>
function recordedEvents(c:EnterpriseCase):Movement[]{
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

// These records belong to one pre-existing synthetic application only.
const historyReview=reviewEnterprise(standard)
const historyEvents=recordedEvents(standard)
export function enterpriseEvents(){return structuredClone(historyEvents)}

// Check the whole historical example before the preview records a decision.
// It must not approve first and then find out that the supplied history fails.
export function enterpriseHistory(c:EnterpriseCase,review:Review){
  if(!same(review,historyReview)||!same(review,reviewEnterprise(c)))
    throw Error('元の申請と分納履歴の版・契約・配分を照合してください')
  const events=enterpriseEvents()
  readProgress(c,{...review,revision:c.revision,approvedAt:c.nowMs},events,c.approver)
  return events
}

// Read already recorded movements only. Approval cannot create shipments.
// Use original split amounts after contracting; price changes never rewrite history.
export function enterpriseProgress(c:EnterpriseCase,approved:Approved,events:readonly Movement[],scope:ClientScope=c.approver){
  requireDecision(c,approved)
  if(approved.clientId!==scope.clientId)throw Error('承認記録を照合してください')
  return readProgress(c,approved,events,scope)
}

function readProgress(c:EnterpriseCase,approved:Omit<Approved,'state'>,events:readonly Movement[],scope:ClientScope){
  const at=Math.max(c.recordedAt,c.nowMs)
  const authority=permission(c,scope,scope.actorId===approved.approverId?'approve':'receive',at)
  const through=new Date(at+9*3600000).toISOString().slice(0,10)
  const rows=approved.sites.map(site=>({...site,shipped:0,accepted:0,returned:0}))
  const seen=new Map<string,Movement>(),used=new Map<string,number>()
  if(!list(events)|| (events.length>0&&approved.stamp!==historyReview.stamp))
    throw Error('出庫と検収の明細・元の申請を照合してください')
  for(const event of events){
    if(!exact(event,'id kind clientId requestId revision siteId quantity unit source on'))
      throw Error('出庫と検収の明細を照合してください')
    const old=seen.get(event.id)
    if(old && same(event,old))continue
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
    if(!historyEvents.some(original=>same(event,original)))throw Error('元の出庫・検収・返品記録を照合してください')
    seen.set(event.id,event)
  }
  const sites=rows.filter(r=>authority.sites.includes(r.siteId)).map(r=>({...r,pending:r.quantity-r.accepted}))
  if(!sites.length)throw Error('担当拠点の配送がありません')
  const total=(key:'quantity'|'shipped'|'accepted'|'returned'|'pending')=>sites.reduce((sum,row)=>sum+row[key],0)
  return {sites,quantity:total('quantity'),shipped:total('shipped'),accepted:total('accepted'),
    returned:total('returned'),pending:total('pending'),retained:total('accepted')-total('returned')}
}
