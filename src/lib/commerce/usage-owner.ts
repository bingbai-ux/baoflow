import type { ClientScope } from '../contracts/work'
import { customerWorkspace } from '../portal/customer-workspace'
import { sameBuyer, stableStamp } from './checkout'
import type { CheckoutSession } from './customer-checkout'
import { requestNumber } from './draft'
import { activeUsagePermission, changeUsageDeclaration, inspectUsageDeclaration, type UsageCommand, type UsageOriginals } from './usage'

type Key=Parameters<UsageOriginals['permission']>[0]
type Version=Parameters<typeof changeUsageDeclaration>[2]
type Master=Parameters<typeof changeUsageDeclaration>[1]['master']
type Projection=ReturnType<typeof changeUsageDeclaration>

// One login-bound transaction. The selector narrows the search only. The
// issuer locks the current buyer, master and both originals through commit.
// save stages a compare-and-set on the entire expected version. Expose the
// staged row on this transaction and retire the previous signal on commit.
// Call validate synchronously before commit, roll back on throw and reject
// a missing acknowledgement. Never retry the callback.
export interface UsageTransaction extends UsageOriginals {
  readonly owner:ClientScope
  readonly master:Master
  readonly invalidated:AbortSignal
  save(expected:Version,next:Projection):Promise<boolean>
}
export interface UsageIssuer {
  transact(key:Key,run:(tx:UsageTransaction)=>Promise<void>,validate:()=>void):Promise<void>
}

function check(ok:unknown):asserts ok {if(!ok)throw Error('本人と使用量の最新版を確認してください')}
async function buyer(db:CheckoutSession):Promise<ClientScope>{
  const {data,error}=await db.auth.getUser()
  check(!error&&requestNumber(data.user?.id))
  const ws=await customerWorkspace(db)
  check(ws.actorId===data.user.id&&requestNumber(ws.companyId))
  return Object.freeze({role:'client',actorId:ws.actorId,clientId:ws.companyId})
}

// Private server binding. No purchase, quote or cart depends on a statement.
// A lost reply leads only to an authenticated read of the current edition.
export function bindBuyerUsage(db:CheckoutSession,master:Master|null,issuer:UsageIssuer|null){
  const held={state:'held'} as const,recheck={state:'recheck'} as const
  const selected=master&&stableStamp([master.product,master.packing])
  let busy=false,uncertain=false,bound:ClientScope|undefined
  async function access(input?:{expected:Version;command:UsageCommand}){
    if(typeof window!=='undefined'||!issuer||!master?.packing||busy)return held
    if(input&&uncertain)return recheck
    busy=true
    let saving=false
    try{
      const change=input&&structuredClone(input)
      const owner=await buyer(db)
      check(!bound||sameBuyer(bound,owner))
      bound=owner
      const {sku,specRevision,unit}=master.product
      const key=Object.freeze({actorId:owner.actorId,clientId:owner.clientId,sku,specRevision,unit,
        packingRevision:master.packing.packingRevision})
      let entered=false,validated=false,verify:(()=>Projection)|undefined,result:Projection|undefined
      await issuer.transact(key,async tx=>{
        check(!entered)
        entered=true
        const signal=tx.invalidated
        const active=()=>signal instanceof AbortSignal&&!signal.aborted&&tx.invalidated===signal&&
          sameBuyer(owner,tx.owner)&&stableStamp([tx.master.product,tx.master.packing])===selected&&
          stableStamp([master.product,master.packing])===selected
        check(active())
        const grant=await tx.permission(key)
        check(grant&&grant.invalidated instanceof AbortSignal&&!grant.invalidated.aborted&&active())
        const permission=structuredClone(grant.record),consent=grant.invalidated,opened=tx.nowMs()
        check(activeUsagePermission(owner,tx.master,permission,opened,'approved'))
        const prior=await tx.declaration(key)
        const nowMs=tx.nowMs()
        check(prior&&prior.invalidated instanceof AbortSignal&&!prior.invalidated.aborted&&active()&&
          nowMs>=opened&&grant.invalidated===consent&&!consent.aborted)
        const context={scope:owner,offer:tx.master,permission,nowMs}
        const next=change?changeUsageDeclaration(context,prior.record,change.expected,change.command):
          inspectUsageDeclaration(context,prior.record)
        let current=prior
        if(change){
          saving=true
          if(!await tx.save(change.expected,structuredClone(next))){saving=false;throw Error('申告の版を確認してください')}
          const staged=await tx.declaration(key)
          check(staged)
          current=staged
        }
        const version=current.invalidated
        check(sameBuyer(owner,await buyer(db)))
        verify=()=>{
          const now=tx.nowMs()
          check(active()&&now>=nowMs&&grant.invalidated===consent&&!consent.aborted&&
            stableStamp([grant.record])===stableStamp([permission])&&version instanceof AbortSignal&&
            current.invalidated===version&&!version.aborted)
          const row=inspectUsageDeclaration({...context,nowMs:now},current.record)
          check(stableStamp([row])===stableStamp([next]))
          return row
        }
      },()=>{
        check(verify&&!validated)
        result=verify()
        validated=true
      })
      check(validated&&result)
      uncertain=false
      return {state:'read',...result} as const
    }catch{
      if(saving)uncertain=true
      return uncertain?recheck:held
    }finally{busy=false}
  }
  return {read:()=>access(),change:(expected:Version,command:UsageCommand)=>access({expected,command})}
}
