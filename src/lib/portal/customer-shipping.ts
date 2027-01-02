import { handoffId } from '../handoffs/load'
import { shippingOrders, shippingRows } from '../shipping/queue'

export interface CustomerShipment {
  href:string
  product:string
  label:string
  hint:string
  stage:6|7|8|9
  priority:'quality'|'review'|'receipt'|'information'
}

// Use only the published client projection. A delivery report is a prompt
// for inspection, never a receipt. Do not infer delivery from an ETA.
export function customerShipments(cases:string[],input:unknown){
  const orders=shippingOrders('client',input)
  const invalid=()=>new Error('校正と配送の対象を確認できません。再読込してください。')
  if(!orders)throw invalid()
  const scope=new Set(cases),grouped=new Map<string,CustomerShipment[]>()
  const proof={
    upload:['入稿・校正を開く','校正版を登録する前に、入稿方法を運営にご確認ください。'],
    returned:['修正内容を確認','校正が差し戻されました。修正箇所を確認してから、新しい版をご用意ください。'],
    review:['校正を確認して回答','お客様の確認待ちです。校正版を開いて印刷内容をご確認ください。'],
    factory:['承認した版を見る','お客様の承認を受け付けました。工場の確認待ちです。'],
    approved:['校正の履歴を見る','双方の校正が完了しました。製造開始のご案内をお待ちください。'],
  }
  for(const o of orders){
    if(!o.case_id||!scope.has(o.case_id)||!handoffId.test(o.case_id)||!handoffId.test(o.id))throw invalid()
    const actions=grouped.get(o.case_id)??[]
    const href='/portal/shipments/'+o.id
    const plans=new Map(o.plans.map(p=>[p.id,p]))
    const rows=shippingRows('client',[o])
    for(const row of rows){
      const quantity=row.quantity.toLocaleString('ja-JP')+row.unit
      const product=[row.name,quantity,row.planId?row.number:null].filter(Boolean).join(' ・ ')
      if(!row.planId){
        const [label,hint]=o.proof?proof[o.proof]:['製造状況を確認','工場が製造中です。発送計画の確定をお待ちください。']
        actions.push({href,product,label,hint,stage:o.proof?6:7,priority:o.proof==='review'?'review':'information'})
        continue
      }
      if(!handoffId.test(row.planId))throw invalid()
      const plan=plans.get(row.planId)
      if(!plan||plan.accepted===null||plan.held===null)throw invalid()
      const link=href+'?plan='+row.planId
      const task={href:link,product}
      if(!plan.delivered){
        if(plan.accepted||plan.held||plan.document)throw invalid()
        actions.push({...task,label:'配送状況を確認',hint:'配送業者からの配達完了の報告をお待ちください。',stage:8,priority:'information'})
      }else if(plan.held>0){
        actions.push({...task,label:'不良品の対応を確認',hint:'不良 '+plan.held.toLocaleString('ja-JP')+row.unit+' は対応中です。解消後に再検収をお願いします。',stage:9,priority:'quality'})
      }else if(plan.accepted<plan.quantity){
        actions.push({...task,label:'受領した数量を記録',hint:'配達完了の報告が届きました。商品を確認し、残り '+(plan.quantity-plan.accepted).toLocaleString('ja-JP')+row.unit+' の良品数と不良数をお知らせください。',stage:9,priority:'receipt'})
      }else{
        actions.push({...task,label:plan.document?'納品書を確認':'受領記録を確認',hint:'この便はすべて検収済みです。',stage:9,priority:'information'})
      }
    }
    grouped.set(o.case_id,actions)
  }
  const rank={quality:0,review:1,receipt:2,information:3}
  // Among FYI items show the earliest unfinished stage before a past receipt.
  for(const list of grouped.values())list.sort((a,b)=>rank[a.priority]-rank[b.priority]||a.stage-b.stage)
  return grouped
}
