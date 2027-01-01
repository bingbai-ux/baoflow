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

/** @returns {{from:string,forOrder:(id:string)=>import('../src/lib/finance/supply-records.ts').PurchaseSupplyRecords|null}} */
export function stockExercise(actorId,dealId,orderId){
  const file=stockPath(),body=localSample(file)
  const rows=JSON.parse(body).filter(({purchase:p})=>p.salesId===actorId&&p.dealId===dealId)
  const selection=rows.filter(({purchase:p})=>p.orderId===orderId)
  if(selection.length!==1)throw Error('Expected the signed-in exercise order')
  const {from}=selection[0].purchase,guard=new AbortController()
  // The selected PO tells the page which result to show. The assigned
  // agreement, not the selection, determines the complete set to read.
  return {from,forOrder(id){
    const found=rows.filter(({purchase:p})=>p.orderId===id)
    if(found.length!==1||found[0].purchase.from!==from)return null
    const [{purchase,records}]=found
    return issuedPurchaseSupply({salesId:actorId,dealId,orderId:id,from},async name=>{
      if(localSample(file)!==body)guard.abort()
      if(guard.signal.aborted)return null
      return {rows:[{purchase,records:{[name]:records[name]}}],invalidated:guard.signal}
    }).records
  }}
}
