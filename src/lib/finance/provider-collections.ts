import type { CaseCollectionSource, CollectionEvidence } from './case-collections'
import { amount, check, id, stableSnapshot } from './check'
import type { BankMatch, CheckoutNotice, Collection, CollectionRevision, Payment } from './collections'

type Key=Readonly<CollectionEvidence['key']>
type Endpoint=Readonly<{connectionId:string;approvalRevision:number;merchantId:string;companyId:string}>
type Approval=Endpoint & Readonly<{approved:boolean;fromMs:number;untilMs:number}>
type Event=Pick<CheckoutNotice,'eventId'|'fact'>
type VerifiedEvent=Endpoint & Readonly<{invoiceId:string}> & Event
type Original=Readonly<{
  request:Collection;bank:BankMatch|null
  checkout:(Endpoint & {providerId:string;latest:Payment;events:readonly Event[]})|null
}>
type Book=Omit<CollectionEvidence,'collections'|'current'> & Readonly<{
  history:readonly {revision:number;entries:readonly Original[]}[]
}>
type Guard={invalidated:AbortSignal}

// Server dependencies. The request index, retained provider versions and
// ledger are independent of the signed delivery stream. Each reader must
// invalidate its snapshot on change, including revocations and corrections.
export interface ProviderCollectionReader{
  originals(key:Key,asOf:string):Promise<Book|null>
  approval(connectionId:string):Promise<(Guard & {value:Approval})|null>
  inbox(key:Key,connectionId:string):Promise<(Guard & {deliveries:readonly unknown[]})|null>
  // Official verifier for this approved endpoint only. Returns the bound
  // fields decoded from the authenticated content, never an input flag.
  verify(approval:Approval,delivery:unknown):Promise<VerifiedEvent|null>
  nowMs():number
}

const reason='決済先の承認版・通知・原本を照合してください'
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)

// Use only with readCaseCollections, which selects and rechecks the assigned
// administrator, agreement, issuer and invoice. No payment or acknowledgement.
export function bindProviderCollections(reader:ProviderCollectionReader|null):CaseCollectionSource<CollectionEvidence>{
  return {async read(selection,asOf){
    if(typeof window!=='undefined'||!reader)return null
    try{
      const key=Object.freeze({...selection})
      const book=await reader.originals(key,asOf)
      check(book&&same(book.key,key)&&book.invalidated instanceof AbortSignal&&!book.invalidated.aborted,reason)
      const {invalidated,observations,...data}=book
      const snapshot=structuredClone(data)
      const {history,revision,account,requestIds}=snapshot
      check(amount(revision,1)&&history.length===revision,reason)
      const guards=[invalidated],approvals=new Map<string,Approval>()
      const expected=new Map<string,VerifiedEvent>()
      const endpoints=new Map<string,Endpoint>()
      const routes=new Map<string,string>()
      for(const row of history)for(const {request,checkout:c} of row.entries){
        if(request.method==='bank'){check(c===null,reason);continue}
        check(c&&request.method==='checkout'&&id(c.connectionId)&&id(c.merchantId)&&
          c.companyId===key.companyId&&amount(c.approvalRevision,1)&&id(c.providerId)&&
          c.latest.providerId===c.providerId&&c.latest.requestId===request.requestId&&c.events.length,reason)
        const {connectionId,merchantId,companyId,approvalRevision}=c
        const endpoint={connectionId,merchantId,companyId,approvalRevision}
        const previous=endpoints.get(connectionId)
        check((!previous||same(previous,endpoint))&&
          (!routes.has(request.requestId)||routes.get(request.requestId)===connectionId),reason)
        routes.set(request.requestId,connectionId)
        endpoints.set(connectionId,endpoint)
        const ids=new Set<string>()
        for(const {eventId,fact} of c.events){
          check(id(eventId)&&!ids.has(eventId)&&fact.requestId===request.requestId&&fact.providerId===c.providerId,reason)
          ids.add(eventId)
          const record={...endpoint,invoiceId:key.invoiceId,eventId,fact}
          check(!expected.has(eventId)||same(expected.get(eventId),record),reason)
          expected.set(eventId,record)
        }
      }
      const current=()=>{
        const now=reader.nowMs()
        return amount(now)&&guards.every(s=>s instanceof AbortSignal&&!s.aborted)&&
          [...approvals.values()].every(a=>now>=a.fromMs&&now<a.untilMs)
      }
      const notices:CheckoutNotice[]=[]
      const missing=new Set(expected.keys())
      for(const [connectionId,endpoint] of endpoints){
        const grant=await reader.approval(connectionId)
        check(grant,reason)
        const a=Object.freeze(structuredClone(grant.value))
        check(a.approved===true&&a.companyId===key.companyId&&a.connectionId===connectionId&&
          a.merchantId===endpoint.merchantId&&a.approvalRevision===endpoint.approvalRevision&&
          amount(a.fromMs)&&amount(a.untilMs,a.fromMs+1),reason)
        approvals.set(connectionId,a)
        guards.push(grant.invalidated)
        check(current(),reason)
        const batch=await reader.inbox(key,connectionId)
        check(batch&&Array.isArray(batch.deliveries),reason)
        guards.push(batch.invalidated)
        for(const delivery of batch.deliveries){
          check(current(),reason)
          const event=await reader.verify(a,delivery)
          check(event&&event.connectionId===connectionId&&current(),reason)
          const original=expected.get(event.eventId)
          check(original&&same(event,original)&&original.fact.capturedMs>=a.fromMs&&
            original.fact.capturedMs<=reader.nowMs(),reason)
          missing.delete(original.eventId)
          notices.push({eventId:original.eventId,fact:original.fact,verified:true})
        }
      }
      check(!missing.size&&current(),reason)
      // Preserve exact repeats and arrival order for the existing duplicate
      // and late counters. Never inject a later event into an older revision.
      const prior:CollectionRevision[]=history.map(({revision,entries})=>{
        const byId=new Map(entries.map(e=>[e.request.requestId,e]))
        check(byId.size===entries.length,reason)
        return {revision,requests:entries.map(e=>e.request),sources:{
          bank:{match:r=>byId.get(r.requestId)!.bank},
          checkout:{
            lookup:r=>byId.get(r.requestId)!.checkout?.latest??null,
            notifications:r=>{
              const ids=new Set(byId.get(r.requestId)!.checkout!.events.map(e=>e.eventId))
              return notices.filter(n=>ids.has(n.eventId))
            },
          },
        }}
      })
      const head=prior.pop()!
      return {key,revision,requestIds,account,observations,invalidated,current,collections:{...head,prior}}
    }catch{return null}
  }}
}
