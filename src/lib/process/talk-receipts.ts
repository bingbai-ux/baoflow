import type {SupabaseClient} from '@supabase/supabase-js'
import type {TalkParty} from '../actions/deal-talk'

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
type RPC=Pick<SupabaseClient,'rpc'>
export type TalkReceipt={
  party:TalkParty; factoryId:string|null; revision:number
  state:'attempting'|'accepted'|'rejected'|'unknown'
  at:string
}
export function readTalkReceipts(data:unknown):TalkReceipt[]|null{
  if(!Array.isArray(data))return null
  const rows:TalkReceipt[]=[],seen=new Set<string>()
  for(const x of data){
    if(!x || !(x.party==='client'&&x.factoryId===null || x.party==='factory'&&typeof x.factoryId==='string'&&uuid.test(x.factoryId))
      || !Number.isSafeInteger(x.revision)||x.revision<1||!['attempting','accepted','rejected','unknown'].includes(x.state)
      || typeof x.at!=='string'||!Number.isFinite(Date.parse(x.at)))return null
    const {party,factoryId,revision,state,at}=x
    const key=factoryId??party
    if(seen.has(key))return null
    seen.add(key)
    rows.push({party,factoryId,revision,state,at})
  }
  return rows
}
export async function talkStatus(db:RPC,deal:string){
  try {
    const read=db.rpc('phase1_talk_status',{p_deal:deal})
    const {data,error}=await (typeof read.abortSignal==='function'?read.abortSignal(AbortSignal.timeout(8000)):read)
    return error?null:readTalkReceipts(data)
  }catch{return null}
}

// Never clear a warning just because router.refresh() was requested.
// A different version needs the full new history and another explicit review.
export function sameReceipt(before:TalkReceipt|undefined,after:TalkReceipt|undefined){
  return before===after||!!(before&&after&&before.party===after.party&&before.factoryId===after.factoryId&&
    before.revision===after.revision&&before.at===after.at&&before.state===after.state)
}
