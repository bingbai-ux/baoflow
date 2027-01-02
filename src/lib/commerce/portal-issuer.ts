import { sameProduct } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import { sameBuyer, stableStamp, type Shop } from './checkout'
import type { CustomerReorderAdapter, CustomerReorderTransaction } from './customer-reorder'
import { checkDraft, isRecord, requestNumber, type DraftContext } from './draft'
import type { AgreedLine, HistoryBasis, IssuedReceipt } from './history'

type Sql={query<T>(sql:string,values?:unknown[]):Promise<{rows:T[]}>}
type Origin=Readonly<{sourceId:string;dealId:string;orderId:string;agreementId:string;edition:string}>
type Draft=Parameters<CustomerReorderTransaction['save']>[0]
type Pair=Origin & Readonly<{actorId:string;clientId:string;draft:Draft|null;issued:IssuedReceipt|null}>
type Evidence=Readonly<{
  records:CustomerReorderTransaction['records'];shop:Shop;signed:AgreedLine;basis:HistoryBasis
  assignment:Readonly<{actorId:string;clientId:string;sourceId:string;dealId:string}>
  stamp:string;inspectionEdition:string;invalidated:AbortSignal
  approval?:Readonly<{edition:string;untilMs:number}>
  recheck?:()=>Promise<void>
}>

// Private server dependencies. Set the verified Auth principal on the same
// connection, commit only after run succeeds, and never replay a failed call.
// Hold the assignment, original, current offer and rights for this exact
// inspection through commit. Invalidate on any change, even after restoration.
// Return the actual assignment, public delivery stamp and private inspection
// edition from independent authenticated records. Never echo the lookup key.
export interface PortalIssuerSource{
  ownerDb<T>(owner:ClientScope,run:(sql:Sql)=>Promise<T>):Promise<T>
  target(sql:Sql,owner:ClientScope,sourceId:string):Promise<string|null>
  evidence(sql:Sql,owner:ClientScope,key:Origin,inspection?:()=>Promise<string>):Promise<Evidence|null>
  now():number
}

const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('検収と購入確認の記録を再照合してください')
}

export const portalConfirmationSql='select bao_spec.purchase_confirmation($1,$2,$3,$4,$5,$6) as confirmation'
const fields=['sourceId','dealId','orderId','agreementId','edition','actorId','clientId','draft','issued']

// No access by request number alone. #9 resolves and locks the pair by
// delivered origin, including any prior cancellation, on every transaction.
export function createPortalIssuer(source:PortalIssuerSource):CustomerReorderAdapter{
  return {async transact(viewer,sourceId,run){
    check(typeof window==='undefined' && viewer.role==='client' &&
      [sourceId,viewer.actorId,viewer.clientId].every(requestNumber))
    const owner=Object.freeze({...viewer})
    const {actorId,clientId}=owner
    return source.ownerDb(owner,async sql=>{
      const dealId=await source.target(sql,owner,sourceId)
      check(requestNumber(dealId) && dealId!==sourceId)
      const assignment={actorId,clientId,sourceId,dealId}
      async function call(expected:Origin|null,action:'read'|'save'|'cancel'='read',
        draft:Draft|null=null,issued:IssuedReceipt|null=null){
        const {rows}=await sql.query<{confirmation:Pair}>(portalConfirmationSql,[sourceId,dealId,action,expected?.edition??null,draft,issued])
        const row=rows[0]?.confirmation
        check(rows.length===1 && isRecord(row,fields) && row.actorId===actorId && row.clientId===clientId &&
          row.sourceId===sourceId && row.dealId===dealId && requestNumber(row.orderId) && requestNumber(row.agreementId) &&
          typeof row.edition==='string' && /^[a-f0-9]{64}$/.test(row.edition))
        if(expected)check(row.edition===expected.edition && row.orderId===expected.orderId &&
          row.agreementId===expected.agreementId)
        const d=row.draft,i=row.issued
        check(d===null && i===null || d && i && d.actorId===actorId && i.actorId===actorId &&
          d.clientId===clientId && i.clientId===clientId && d.dealId===dealId && i.dealId===dealId &&
          i.sourceId===sourceId && requestNumber(i.requestId) && d.requestId===i.requestId &&
          (i.status==='accepted'||i.status==='cancelled'))
        return row
      }
      const first=await call(null)
      const {orderId,agreementId,edition}=first
      const key=Object.freeze({sourceId,dealId,orderId,agreementId,edition})
      const facts=await source.evidence(sql,owner,key,async()=>(await call(key)).edition)
      check(facts)
      const {records,shop,signed,basis,stamp,invalidated}=facts
      check(invalidated instanceof AbortSignal && !invalidated.aborted && typeof stamp==='string' && stamp &&
        sameBuyer(owner,shop.scope) && records.deal.id===sourceId && records.agreement.id===agreementId &&
        records.purchase.id===orderId && shop.offer.product.basis.kind==='approved' &&
        shop.offer.product.specification.template==='cup' && shop.offer.price && !('factoryReviewId' in shop.offer.price) &&
        shop.design?.rights==='cleared' && !shop.plans.length && !shop.storage && shop.financing===null)
      const initial=stableStamp([records,shop,signed,basis])
      const approval=facts.approval && {...facts.approval}
      const active=()=>{
        check(facts.invalidated===invalidated && !invalidated.aborted && facts.stamp===stamp &&
          facts.inspectionEdition===edition && same(facts.assignment,assignment))
        if(approval){
          const now=source.now()
          check(same(approval,facts.approval) && /^[a-f0-9]{64}$/.test(approval.edition) &&
            Number.isSafeInteger(now) && now>=shop.nowMs && Number.isSafeInteger(approval.untilMs) && now<approval.untilMs)
        }
      }
      active()
      const current=():DraftContext=>{
        active()
        // #9 holds the open quoting case. The independent assignment above
        // binds this exact target to the current buyer and delivered origin.
        return {scope:owner,assignment:{actorId,clientId,dealId},choices:[shop],
          deal:{id:dealId,client_id:clientId,simple_status:'quoting',archived_at:null}}
      }
      const read=async()=>{
        active()
        const result=await call(key)
        active()
        return result
      }
      const result=await run({
        source:'record',issueWithDraft:true,records,inspectionEdition:edition,
        approvalEdition:approval?.edition,
        factoryNow:()=>source.now(),
        async lockDelivery(){
          const locked=await read()
          return {owner,sourceId,orderId,stamp,inspectionEdition:locked.edition}
        },
        current:async()=>current(),
        basis:async(scope,id)=>sameBuyer(scope,owner)&&id===sourceId?basis:null,
        agreedLine:async(scope,ref)=>sameBuyer(scope,owner)&&same(ref,signed.ref)?signed:null,
        offer:async(scope,item)=>sameBuyer(scope,owner)&&sameProduct(shop.offer.product,item)?shop.offer:null,
        async byRequest(id){
          const {draft}=await read()
          return draft?.requestId===id?draft:null
        },
        async bySelection(id,selection){
          check(id===dealId)
          const {draft}=await read()
          return draft?.selectionKey===selection?draft:null
        },
        async readIssued(scope,id){
          check(sameBuyer(scope,owner) && id===sourceId)
          const {issued}=await read()
          return issued?{count:1,rows:[issued]}:{count:0,rows:[]}
        },
        async save(draft,issued){
          const {historyReview,...expected}=structuredClone(draft)
          const receipt=structuredClone(issued)
          const {requestId,lines,fingerprint}=expected
          check(first.issued===null && receipt.status==='accepted' && requestNumber(historyReview) &&
            receipt.requestId===requestId && lines.length===1 && lines[0].delivery.kind==='bulk' &&
            same({...lines[0],quantity:signed.line.quantity},signed.line))
          // A matching selection key alone doesn't prove that this quantity
          // has a published price. Rebuild the one transfer line before SQL.
          const nowMs=source.now()
          check(Number.isSafeInteger(nowMs) && nowMs>=shop.nowMs)
          const checked=await checkDraft({...current(),choices:[{...shop,nowMs}]},
            {requestId,clientId,dealId:null,lines},{payment:'transfer',fingerprint})
          active()
          check(checked.state==='checked' && same(checked,expected) &&
            initial===stableStamp([facts.records,facts.shop,facts.signed,facts.basis]))
          const approved={...checked,historyReview}
          const stored=await call(key,'save',approved,receipt)
          check(same(stored.draft,approved) && same(stored.issued,receipt))
        },
        async cancelIssued(expected){
          active()
          check(expected.status==='accepted' && same(first.issued,expected))
          const stored=await call(key,'cancel',null,expected)
          check(same(first.draft,stored.draft) && same(stored.issued,{...expected,status:'cancelled'}))
          return true
        },
      })
      await facts.recheck?.()
      active()
      check(initial===stableStamp([facts.records,facts.shop,facts.signed,facts.basis]))
      return result
    })
  }}
}
