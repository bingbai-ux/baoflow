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

const held={state:'held',canPay:false} as const
const changed={state:'changed',canPay:false} as const
const named=(s:string)=>typeof s==='string'&&!!s&&s===s.trim()

// Only the case and an optional previous comparison tag come from the page.
// Keep the issuer binding inside a single authenticated invoice read.
export async function readPortalInstalments(db:Parameters<typeof readCustomerInstalments>[0],dealId:string,
  source:PortalInstalmentSources|null,displayed?:string){
  if(typeof window!=='undefined'||!source||'offer' in source)return held
  const checks:(()=>boolean)[]=[]
  let issuers:Assignment['issuers']|undefined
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
        issuers=pins
        return entry
      },
      async balance(owner,id){
        const balance=await source.balance(owner,id)
        return issuers&&balance.state==='read'&&balance.assignedId===issuers.assignedId?balance:held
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
