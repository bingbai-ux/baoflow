'use server'

import { createClient } from '../supabase/server'
import type { ClientScope } from '../contracts/work'
import { createPortalUsageAction } from './portal-usage'
import type { BuyerUsageCommand } from './usage-owner'

// This server entry never accepts a catalog, grant, stock balance, or server
// clock from the page. No writing issuer is installed on the ordinary site.
export async function reviewStockUsage(displayed:ClientScope,itemId:string,command:BuyerUsageCommand){
  return createPortalUsageAction(createClient,null)(displayed,itemId,command)
}
