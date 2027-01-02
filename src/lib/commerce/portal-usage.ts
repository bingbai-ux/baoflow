import type { ClientScope } from '../contracts/work'
import { sameBuyer } from './checkout'
import type { CheckoutSession } from './customer-checkout'
import { isRecord, requestNumber } from './draft'
import { bindStockUsageAction, readStockEstimate } from './usage-owner'
import type { BuyerUsageCommand, UsageIssuer, StockUsageResolver } from './usage-owner'

export type PortalUsageSource=(owner:ClientScope,itemId:string)=>Promise<Readonly<{
  resolve:StockUsageResolver;declarations:UsageIssuer
}>|null>

const held={state:'held'} as const

// Bind to one buyer's open inventory view. The issuer owns the locked
// edition and any unresolved transaction across requests or restarts.
// This handle never retries a write or saves a copy of a declaration.
export function createPortalUsageAction(session:()=>Promise<CheckoutSession>,source:PortalUsageSource|null,
  trial?:StockUsageResolver|null){
  let pending:{owner:ClientScope;itemId:string}|undefined
  let busy=false
  return async function usage(displayed:ClientScope,itemId:string,command:BuyerUsageCommand){
    if(typeof window!=='undefined'||busy||arguments.length!==3)return held
    busy=true
    try{
      if(!isRecord(displayed,['role','actorId','clientId'])||displayed.role!=='client'||
        !requestNumber(displayed.actorId)||!requestNumber(displayed.clientId)||!requestNumber(itemId)||
        command.kind==='share'&&(command.agreed!==true||!isRecord(command.usage,['period','text'])))return held
      const expected=Object.freeze({...displayed})
      const reading=command.kind==='read'
      // An estimate is an explicitly separate server binding, never the
      // result of a failed declaration read, withdrawal or uncertain write.
      if(source===null){
        if(typeof trial!=='function'||!reading||!isRecord(command,['kind']))return held
        return await readStockEstimate(await session(),expected,itemId,trial)
      }
      if(typeof source!=='function'||trial!=null)return held
      let invoke:UsageIssuer['transact']|undefined
      let current=()=>true
      const transact:UsageIssuer['transact']=(...args)=>{
        if(!invoke||!current())throw Error('使用量の発行元を再確認してください')
        return invoke(...args)
      }
      // Resolve only after the existing stock reader has authenticated the
      // login, company and unique item. Pin both readers, including their
      // identity during the issuer's final consent and version comparison.
      const action=bindStockUsageAction(session,expected,itemId,async(owner,id)=>{
        if(pending&&(!reading||!sameBuyer(owner,pending.owner)||id!==pending.itemId))return null
        const issued=await source(owner,id)
        if(!issued)return null
        const {resolve,declarations}=issued
        const selected=declarations?.transact
        if(typeof resolve!=='function'||typeof selected!=='function')return null
        current=()=>issued.resolve===resolve&&issued.declarations===declarations&&declarations.transact===selected
        invoke=selected.bind(declarations)
        return resolve.call(issued,owner,id)
      },{get transact(){
        if(!current())throw Error('使用量の発行元を再確認してください')
        return transact
      }})
      if(!action)return held
      const result=await action(command)
      if(result.state==='recheck')pending={owner:expected,itemId}
      else if(reading&&result.state==='read')pending=undefined
      return result
    }catch{return held}finally{busy=false}
  }
}
