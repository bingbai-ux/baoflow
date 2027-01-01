'use server'

import { createClient } from '../supabase/server'
import { bindPortalReorder } from './portal-reorder'

// This customer action accepts no adapter or checkout command.
export async function readPortalPurchase(dealId:string,displayedActor:string){
  try{
    return await bindPortalReorder(await createClient(),dealId,displayedActor).history()
  }catch{return {state:'held'} as const}
}
