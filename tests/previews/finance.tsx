import { useState } from 'react'
import { SettlementReview } from '../../src/components/finance/settlement-review'
import { buyer,exerciseNow,order100,paperCup } from '../fixtures/standard-cup'
import { exerciseSettlement, type Phase } from '../../src/lib/finance/exercise'

export default function View() {
  const [phase,setPhase]=useState<Phase>('pending')
  const review=exerciseSettlement(order100,buyer,phase,Date.parse(exerciseNow),42)
  return <SettlementReview order={order100} product={paperCup.name} review={review}
    onRecheck={()=>setPhase(phase==='pending'?'mismatch':'settled')}/>
}
