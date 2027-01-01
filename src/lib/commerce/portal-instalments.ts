import {validQuantity} from '../process/offer-format'
import {stableStamp} from './checkout'
import {readCustomerInstalments,type InvoiceInstalmentRecords} from './instalments'

type Reader=InvoiceInstalmentRecords
type Publication='contract'|'buyerTerms'
type Row<K extends Publication|'link'>=NonNullable<Awaited<ReturnType<Reader[K]>>>['record']
type Current<T>=Readonly<{complete:true;rows:readonly T[];invalidated:AbortSignal}>
type Assignment=Row<'link'> & Readonly<{
  // Retained with this invoice assignment, independently of today's lender
  // response. The invoice issuer and lender need not be the same company.
  issuers:Readonly<Pick<Row<'contract'>,'source'|'lenderId'> & {
    assignedId:string;contract:string;buyerTerms:string
  }>
}>
type Published<K extends Publication>=Row<K> & Readonly<{publisherId:string}>

// Server-only owners. Each returns its complete current set for this buyer,
// including withdrawals. Retire the signal on any change, including undo.
// No provider receives the expected issuer, prior tag or requested edition.
export interface PortalInstalmentSources extends Pick<Reader,'balance'|'current'|'nowMs'> {
  assignment(...args:Parameters<Reader['link']>):Promise<Current<Assignment>|null>
  contract(...args:Parameters<Reader['contract']>):Promise<Current<Published<'contract'>>|null>
  buyerTerms(...args:Parameters<Reader['buyerTerms']>):Promise<Current<Published<'buyerTerms'>>|null>
}

type BalanceRecord=Extract<Awaited<ReturnType<Reader['balance']>>,{state:'read'}>
export interface IssuedInstalmentSources extends Omit<PortalInstalmentSources,'balance'> {
  balance(...args:Parameters<Reader['balance']>):Promise<Readonly<{
    record:BalanceRecord;balanceRevision:number;invalidated:AbortSignal
  }>|null>
}
type Database=Parameters<typeof readCustomerInstalments>[0]

const held={state:'held',canPay:false} as const
const changed={state:'changed',canPay:false} as const
const named=(s:string)=>typeof s==='string'&&!!s&&s===s.trim()

// Only the case and an optional previous comparison tag come from the page.
// Keep the issuer binding inside a single authenticated invoice read.
export function readPortalInstalments(db:Database,dealId:string,source:PortalInstalmentSources|null,displayed?:string){
  return readAssigned(db,dealId,{issued:false,source},displayed)
}

export function readIssuedInstalments(db:Database,dealId:string,records:IssuedInstalmentSources|null,displayed?:string){
  return readAssigned(db,dealId,{issued:true,source:records},displayed)
}

async function readAssigned(db:Database,dealId:string,
  binding:{issued:false;source:PortalInstalmentSources|null}|{issued:true;source:IssuedInstalmentSources|null},displayed?:string){
  const {issued,source}=binding
  if(typeof window!=='undefined'||!source||'offer' in source)return held
  const checks:(()=>boolean)[]=[]
  let issuers:Assignment['issuers']|undefined
  let expectedRevision:number|undefined
  function one<T>(page:Current<T>|null){
    if(!page||page.complete!==true||!Array.isArray(page.rows)||page.rows.length!==1)return null
    const {invalidated}=page
    if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return null
    const record:T=structuredClone(page.rows[0])
    const stamp=stableStamp([record])
    checks.push(()=>page.invalidated===invalidated&&!invalidated.aborted&&page.complete===true&&
      page.rows.length===1&&stableStamp([page.rows[0]])===stamp)
    return {record,invalidated}
  }
  function published<K extends Publication>(kind:K,page:Current<Published<K>>|null){
    const entry=one(page)
    if(!entry||!issuers)return null
    const {source,lenderId,publisherId}=entry.record
    return source===issuers.source&&lenderId===issuers.lenderId&&publisherId===issuers[kind]?entry:null
  }
  try{
    const reader:Reader={
      async link(owner,id){
        const entry=one(await source.assignment(owner,id))
        if(!entry)return null
        const pins=entry.record.issuers
        if(!pins||!['record','synthetic'].includes(pins.source)||
           ![pins.assignedId,pins.lenderId,pins.contract,pins.buyerTerms].every(named)||
           (issuers&&stableStamp([issuers])!==stableStamp([pins])))return null
        if(issued){
          const revision=entry.record.balanceRevision
          if(!validQuantity(revision)||(expectedRevision!==undefined&&revision!==expectedRevision))return null
          expectedRevision=revision
        }
        issuers=pins
        return entry
      },
      async balance(owner,id){
        if(!issuers)return held
        if(!issued){
          const balance=await source.balance(owner,id)
          return balance.state==='read'&&balance.assignedId===issuers.assignedId?balance:held
        }
        // Finance independently selects the current edition. Keep both reads
        // live through the final buyer check, even if the amount never changes.
        const issue=await source.balance(owner,id)
        if(!issue||expectedRevision===undefined||issue.balanceRevision!==expectedRevision||
           issue.record.state!=='read'||issue.record.assignedId!==issuers.assignedId)return held
        const {invalidated,balanceRevision}=issue
        if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return held
        const record=structuredClone(issue.record)
        const stamp=stableStamp([record])
        checks.push(()=>issue.invalidated===invalidated&&!invalidated.aborted&&
          issue.balanceRevision===balanceRevision&&stableStamp([issue.record])===stamp)
        return record
      },
      current:ref=>source.current(ref),
      contract:async lookup=>published('contract',await source.contract(lookup)),
      buyerTerms:async lookup=>published('buyerTerms',await source.buyerTerms(lookup)),
      nowMs:()=>source.nowMs(),
    }
    const result=await readCustomerInstalments(db,dealId,reader,displayed)
    if(result.state==='read'&&!checks.every(valid=>valid()))return displayed===undefined?held:changed
    return result
  }catch{return held}
}
