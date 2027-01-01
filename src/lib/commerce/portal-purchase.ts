'use server'

import { createClient } from '../supabase/server'
import { handoffId } from '../handoffs/load'
import { bindIssuedCustomerReorder } from './customer-reorder'

// The actor on the old page is only a freshness check. Always load the buyer
// and the selected deal's company, documents and inspections under this login.
export async function readPortalPurchase(dealId:string,displayedActor:string){
  const held={state:'held'} as const
  if(![dealId,displayedActor].every(value=>typeof value==='string'&&handoffId.test(value)))return held
  try{
    const db=await createClient()
    const current=async()=>{
      const {data,error}=await db.auth.getUser()
      return !error&&data.user?.id===displayedActor
    }
    if(!await current())return held
    // Read-only installation until the inspection owner supplies the
    // transactional adapter. This endpoint accepts no checkout command.
    const history=await bindIssuedCustomerReorder(()=>db,dealId).history()
    return await current()?history:held
  }catch{return held}
}
