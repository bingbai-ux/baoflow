import { bindProviderCollections, type ProviderCollectionReader } from './provider-collections'
import { amount, check, isoDay, stableSnapshot } from './check'
import type { CaseCollectionSource, CollectionEvidence } from './case-collections'
import type { CaseFundingResolver } from './customer-receipts'
import type { BankMatch } from './collections'

type Book=NonNullable<Awaited<ReturnType<ProviderCollectionReader['originals']>>>
type Request=Book['history'][number]['entries'][number]
type Key=Readonly<Book['key']>
type Bound=Readonly<{key:Key;asOf:string;revision:number;invalidated:AbortSignal}>
type Payments=Bound & Pick<Book,'observations'|'requestIds'> & Readonly<{
  history:readonly {revision:number;entries:readonly Omit<Request,'bank'>[]}[]
}>
type Statements=Bound & Readonly<{
  account:CollectionEvidence['account']
  history:readonly {revision:number;entries:readonly {requestId:string;match:BankMatch|null}[]}[]
}>

// Called only after the server has resolved the assigned administrator,
// approved terms, invoice and payment reports. Neither reader is a client
// parameter. Null means unavailable. A bank row with an explicit null match
// can represent a checkout awaiting payout. Never synthesize such a row.
export type CollectionOwners=Readonly<{
  provider:Omit<ProviderCollectionReader,'originals'> & {
    payments(key:Key,day:string):Promise<Payments|null>
  }
  bank:{statements(key:Key,day:string):Promise<Statements|null>}
  funding?:CaseFundingResolver|null
}>
const issue='同じ請求の決済元と銀行・会計の原本を確認してください'
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)

export function issuedCaseCollections(owners:CollectionOwners|null):CaseCollectionSource{
  return {async read(selection,day){
    if(typeof window!=='undefined'||!owners||!isoDay(day))return null
    try{
      const key=Object.freeze({...selection})
      const {provider,bank,funding}=owners
      check(provider&&bank&&!Object.is(provider,bank),issue)
      const {payments,approval,inbox,verify,nowMs}=provider
      const {statements}=bank
      const current=()=>owners.provider===provider&&owners.bank===bank&&provider.payments===payments&&
        provider.approval===approval&&provider.inbox===inbox&&provider.verify===verify&&
        provider.nowMs===nowMs&&bank.statements===statements
      check(current(),issue)
      const original=await payments.call(provider,key,day)
      check(original&&current()&&same(original.key,key)&&original.asOf===day&&amount(original.revision,1),issue)
      const {invalidated,observations,revision,requestIds}=original
      check(invalidated instanceof AbortSignal&&!invalidated.aborted,issue)
      const requests=structuredClone(requestIds)
      const rows=structuredClone(original.history)
      check(rows.length===revision,issue)
      const booked=await statements.call(bank,key,day)
      check(booked&&current()&&!invalidated.aborted&&same(booked.key,key)&&booked.asOf===day&&
        booked.revision===revision&&booked.invalidated instanceof AbortSignal&&!booked.invalidated.aborted&&
        booked.history.length===revision,issue)
      const both=AbortSignal.any([invalidated,booked.invalidated])
      const history=rows.map((row,i)=>{
        const statement=booked.history[i]
        check(row.revision===i+1&&statement.revision===row.revision&&row.entries.length===statement.entries.length,issue)
        const matches=new Map(statement.entries.map(e=>[e.requestId,e.match]))
        check(matches.size===statement.entries.length,issue)
        const entries=row.entries.map(({request,checkout})=>{
          const match=matches.get(request.requestId)
          check(match!==undefined&&matches.delete(request.requestId),issue)
          // Select only checkout fields from the provider and only booked
          // matches from the bank. The existing invoice reader checks actual
          // report IDs, net amounts, office, journal and cancellation history.
          return {request,checkout,bank:structuredClone(match)}
        })
        return {revision:row.revision,entries}
      })
      const account=structuredClone(booked.account)
      const active=()=>current()&&!both.aborted
      const source=bindProviderCollections({
        async originals(){return {key,revision,observations,requestIds:requests,history,account,invalidated:both}},
        approval:id=>active()?approval.call(provider,id):Promise.resolve(null),
        inbox:(scope,id)=>active()?inbox.call(provider,scope,id):Promise.resolve(null),
        verify:(scope,delivery)=>active()?verify.call(provider,scope,delivery):Promise.resolve(null),
        nowMs:()=>active()?nowMs.call(provider):Number.NaN,
      })
      const result=await source.read(key,day)
      if(!result||!active())return null
      if(!funding)return result
      return {...result,funding:{resolve:funding,current:()=>active()&&owners.funding===funding}}
    }catch{return null}
  }}
}
