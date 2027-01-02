'use server'

import { createClient } from '../supabase/server'
import { createOwnerPortalIssuer, type PortalOwnerSource } from './portal-originals'
import { bindPortalReorder, createPortalReorderAction, type PortalReorderCommand } from './portal-reorder'

// Only the server can supply this connection. It does not grant eligibility.
const checkoutSource:PortalOwnerSource|null=null
const issuer=checkoutSource?createOwnerPortalIssuer(createClient,checkoutSource):null
const reorder=createPortalReorderAction(createClient,issuer)

// This customer action accepts no adapter or checkout command.
export async function readPortalPurchase(dealId:string,displayedActor:string,displayedCompany:string){
  if(typeof displayedCompany!=='string'||!displayedCompany.trim())return {state:'held'} as const
  try{
    return await bindPortalReorder(await createClient(),dealId,displayedActor,issuer,displayedCompany).history()
  }catch{return {state:'held'} as const}
}

export async function reviewPortalPurchase(dealId:string,displayedActor:string,command:PortalReorderCommand,displayedCompany:string){
  if(typeof displayedCompany!=='string'||!displayedCompany.trim())return {state:'held'} as const
  return reorder(dealId,displayedActor,command,displayedCompany)
}
