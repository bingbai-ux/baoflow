'use client'

import type { ReactNode } from 'react'
import type { CustomerStock } from '../portal/customer-workspace'
import { reviewStockUsage } from './stock-action'
import { StockUsage } from './stock-usage'

type Item=Pick<CustomerStock,'id'|'item_name'|'unit'|'quantity_on_hand'|'thumbnail_url'>

// Mount on the existing buyer's inventory row. The displayed quantity is
// for a local estimate. Neither the calculation nor an order needs consent.
export function StockItemUsage({actorId,clientId,item,art}:{
  actorId:string;clientId:string;item:Item;art?:ReactNode
}){
  const {id,item_name,unit,quantity_on_hand,thumbnail_url}=item
  const display={role:'client',actorId,clientId} as const
  return <StockUsage actorId={actorId} clientId={clientId} itemId={id}
    unit={unit} onHand={quantity_on_hand} product={item_name}
    art={art??(thumbnail_url?
      // eslint-disable-next-line @next/next/no-img-element -- reuse the customer's existing inventory thumbnail
      <img src={thumbnail_url} alt="" loading="lazy" referrerPolicy="no-referrer"/>:undefined)}
    action={command=>reviewStockUsage(display,id,command)}/>
}
