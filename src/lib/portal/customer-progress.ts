import type { PortalDeal } from '../actions/portal-data'
import { SIMPLE_STATUS_CONFIG, type SimpleStatus } from '../types'

export function needsShipmentReview(d:PortalDeal){
  const job=d.jobs?.[0]
  return !!job&&job.priority!=='information'
}

export function customerRank(d:PortalDeal,proposal:boolean){
  const priority=d.jobs?.[0]?.priority
  if(priority==='quality')return 0
  if(proposal)return 1
  if(priority==='review')return 2
  if(priority==='receipt')return 3
  if(d.document?.stage==='reply')return 4
  return 5
}

// Public milestones only. The staff's manual stage selection and the choice
// of a factory cannot be inferred from "quoting". In that case show the
// published label without guessing a step. A split shipment is not the case.
export function customerMilestone(d:PortalDeal):{step:number|null;label:string}{
  const job=d.jobs?.[0]
  if(job){
    const scope=(d.jobs?.length??0)>1?'対象分の':''
    switch(job.stage){
      case 6:return {step:6,label:scope+'入稿・校正'}
      case 7:return {step:7,label:scope+'製造'}
      case 8:return {step:8,label:scope+'配送'}
      case 9:return {step:9,label:scope+'検収'}
    }
  }
  const stage=d.document?.stage
  const state=d.simple_status as SimpleStatus
  if(!Object.hasOwn(SIMPLE_STATUS_CONFIG,state))return {step:null,label:'状況を確認中'}
  const label=SIMPLE_STATUS_CONFIG[state].label
  if(state==='quoting'||state==='quote_confirmed'){
    if(stage==='reply')return {step:4,label:'見積提示済み'}
    if(stage==='revision')return {step:4,label:'見積の修正依頼済み'}
    if(stage==='hold')return {step:null,label:'価格・条件を確認中'}
    if(stage||state==='quote_confirmed')return {step:5,label:'請求・契約'}
    return {step:null,label}
  }
  const steps={paid:6,data_confirmed:7,in_production:7,shipped:8,delivered:9}
  return {step:steps[state],label}
}
