'use server'

import { createClient } from '../supabase/server'
import { createOwnerPortalAction } from './portal-originals'
import { bindPortalReorder, type PortalReorderCommand } from './portal-reorder'

// This customer action accepts no adapter or checkout command.
export async function readPortalPurchase(dealId:string,displayedActor:string){
  try{
    return await bindPortalReorder(await createClient(),dealId,displayedActor).history()
  }catch{return {state:'held'} as const}
}

// No approved issuer is configured on the normal portal. Its existing
// document read remains available, with no fallback to a synthetic issuer.
const reorder=createOwnerPortalAction(createClient,null)
export async function reviewPortalPurchase(dealId:string,displayedActor:string,command:PortalReorderCommand,displayedCompany:string){
  if(typeof displayedCompany!=='string'||!displayedCompany.trim())return {state:'held'} as const
  return reorder(dealId,displayedActor,command,displayedCompany)
}
