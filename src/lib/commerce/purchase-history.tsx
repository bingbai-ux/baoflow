'use client'

import {useRef,useState} from 'react'
import {readPortalPurchase} from './portal-purchase'

type History=Awaited<ReturnType<typeof readPortalPurchase>>
const yen=(amount:number)=>amount.toLocaleString('ja-JP')+'円'

// Mounted only beside a visible, inspected deal. Closing discards the prior
// view. A deliberately slow response cannot replace a more recent request.
export function PurchaseHistory({dealId,actor}:{dealId:string;actor:string}){
  const token=useRef(0)
  const [value,show]=useState<History|null>(null)
  async function update(open:boolean){
    const current=++token.current
    show(null)
    if(!open)return
    try{
      const data=await readPortalPurchase(dealId,actor)
      if(current===token.current)show(data)
    }catch{
      if(current===token.current)show({state:'held'})
    }
  }
  return <details onToggle={e=>void update(e.currentTarget.open)}>
    <summary className="inline-flex min-h-11 cursor-pointer items-center underline">前回の注文内容を確認</summary>
    <div role="status" className="space-y-1 text-[13px]">
      {!value?<p>納品記録を確認しています…</p>:value.state==='held'?
        <p>納品記録と書類を照合できません。画面を閉じて、注文履歴を再確認してください。</p>:
        'scope' in value?<><ul>{value.lines.map((line,index)=>
          <li key={index}>{line.name}　{line.variant}　{line.quantity.toLocaleString('ja-JP')}{line.unit}</li>)}</ul>
          <p>商品計（税込） {yen(value.totalJpy)}</p>
          <p className="hub-note">複数商品の再注文は、商品ごとに仕様の確認が必要です。</p>
        </>:<>
          <p>{value.quantity.toLocaleString('ja-JP')}{value.unit}　商品計（税込） {yen(value.previousTotalJpy)}</p>
          <p className="hub-note">前回の金額です。現在の価格と受付を確認するまで再注文は保留です。</p>
        </>}
    </div>
  </details>
}
