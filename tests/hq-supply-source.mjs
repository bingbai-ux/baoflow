// Private data for the opt-in supply screen. The browser chooses an order,
// never the actor, permissions, stock count, warehouse or consumption.
import {lstatSync,readFileSync} from 'node:fs'
import {issuedPurchaseSupply} from '../src/lib/finance/supply-records.ts'
import {issuerPath} from './hq-portal-issuer.mjs'

export const stockPath=()=>issuerPath()+'-supply'
function localSample(file){
  const stat=lstatSync(file)
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077)||stat.size>100000)
    throw Error('Private stock sample required')
  return readFileSync(file,'utf8')
}

/** @returns {{from:string,records:import('../src/lib/finance/supply-records.ts').PurchaseSupplyRecords}} */
export function stockExercise(actorId,dealId,orderId){
  const file=stockPath(),body=localSample(file)
  const rows=JSON.parse(body).filter(({purchase:p})=>
    p.salesId===actorId&&p.dealId===dealId&&p.orderId===orderId)
  if(rows.length!==1)throw Error('Expected the signed-in exercise order')
  const [{purchase,records}]=rows,guard=new AbortController()
  // Retain the original issued header. Only the named field crosses the
  // owner boundary, so the usage read stays behind the consent check.
  return issuedPurchaseSupply({salesId:actorId,dealId,orderId,from:purchase.from},async name=>{
    if(localSample(file)!==body)guard.abort()
    if(guard.signal.aborted)return null
    return {rows:[{purchase,records:{[name]:records[name]}}],invalidated:guard.signal}
  })
}
