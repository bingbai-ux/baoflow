import type { ClientScope } from '../contracts/work'
import { stableStamp } from './checkout'
import { initialReceiptStore, type InitialPublicationAuthority } from './checkout-issuer'
import type { CheckoutPublications } from './checkout-originals'
import { createCheckoutPublications, type InitialCheckoutSources } from './checkout-publications'

type Sql=Parameters<InitialPublicationAuthority['proof']>[0]
type Records=Omit<InitialCheckoutSources,'ownerDb'|'now'|'custody'|'recovery'>
type Host=Pick<CheckoutPublications,'ownerDb'|'now'> & {
  ownerEdition(sql:Sql,owner:ClientScope):Promise<string>
}
type Read<T>=(sql:Sql,owner:ClientScope,id:string)=>Promise<T|null>
type Pin={verify():void;refresh():Promise<void>}

function check(ok:unknown):asserts ok{if(!ok)throw Error('購入確認の原本と本人・会社の版を再確認してください')}

// Capture the full publications before projection. A fresh read detects a
// replaced record, even if its published revision has not advanced. Keep
// both withdrawal signals live until the connection's final commit check.
export function pinInitialCheckout(records:Records,authority:InitialPublicationAuthority,host:Host){
  const sessions=new WeakMap<Sql,Pin[]>()
  function watch<T extends {invalidated:AbortSignal}>(read:Read<T>):Read<T>{
    return async(sql,owner,id)=>{
      const pins=sessions.get(sql)
      check(pins)
      const first=await read(sql,owner,id)
      if(!first)return null
      const version=stableStamp([first])
      const retain=(row:T)=>{
        const signal=row.invalidated
        const verify=()=>check(signal instanceof AbortSignal&&!signal.aborted&&
          row.invalidated===signal&&stableStamp([row])===version)
        verify()
        return verify
      }
      const original=retain(first)
      let latest=original
      pins.push({
        verify(){original();latest()},
        async refresh(){
          original()
          const current=await read(sql,owner,id)
          check(current)
          latest=retain(current)
        },
      })
      return first
    }
  }
  const store=initialReceiptStore({
    issuance:watch(authority.issuance.bind(authority)),proof:watch(authority.proof.bind(authority)),
    original:authority.original.bind(authority),permit:authority.permit.bind(authority),
  },host.now)
  return createCheckoutPublications({
    now:host.now,
    purchase:watch(records.purchase.bind(records)),adoption:watch(records.adoption.bind(records)),
    pricing:watch(records.pricing.bind(records)),rights:watch(records.rights.bind(records)),
    delivery:watch(records.delivery.bind(records)),factory:records.factory&&watch(records.factory.bind(records)),
    // Receipt lookup uses only the original ticket and independent read
    // permission, including after loss of the current purchase permission.
    recovery:store.recovery,
    async custody(sql,owner,id){
      const slot=await store.custody(sql,owner,id)
      check(slot)
      const ownerEdition=await host.ownerEdition(sql,owner)
      const refresh=async()=>{
        const pins=sessions.get(sql)
        check(pins?.length)
        for(const pin of pins)await pin.refresh()
        check(await host.ownerEdition(sql,owner)===ownerEdition)
      }
      return {...slot,ownerEdition,
        async save(next){await slot.save(next);await refresh()},
        async cancel(expected){await slot.cancel(expected);await refresh()},
      }
    },
    ownerDb(owner,run,validate){
      const pins:Pin[]=[]
      return host.ownerDb(owner,async sql=>{
        check(!sessions.has(sql))
        sessions.set(sql,pins)
        try{return await run(sql)}finally{sessions.delete(sql)}
      },()=>{
        for(const pin of pins)pin.verify()
        validate()
      })
    },
  })
}
