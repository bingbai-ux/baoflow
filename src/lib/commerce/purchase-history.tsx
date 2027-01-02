'use client'

import {lazy,Suspense,useRef,useState} from 'react'
import {readPortalPurchase} from './portal-purchase'

type History=Awaited<ReturnType<typeof readPortalPurchase>>
type Props={dealId:string;actor:string;companyId:string;code?:string}
const Confirmation=lazy(()=>import('./portal-confirmation'))
const yen=(amount:number)=>amount.toLocaleString('ja-JP')+'円'

export function PurchaseHistory(props:Props){
  const {dealId,actor,companyId,code}=props
  return <Purchase key={JSON.stringify([dealId,actor,companyId,code])} {...props}/>
}

// Mounted only beside a visible, inspected deal. Closing discards the prior
// view. A deliberately slow response cannot replace a more recent request.
function Purchase({dealId,actor,companyId,code}:Props){
  const token=useRef(0)
  const unresolved=useRef(false)
  const [value,show]=useState<History|null>(null)
  const reviewCode=value?.state==='read'&&!('scope' in value)&&'confirmationConnected' in value&&
    value.confirmationConnected&&code?.trim()?code:null
  async function update(panel:HTMLDetailsElement){
    const current=++token.current
    show(null)
    if(!panel.open)return
    try{
      const data=await readPortalPurchase(dealId,actor,companyId)
      if(current===token.current&&panel.open)show(data)
    }catch{
      if(current===token.current&&panel.open)show({state:'held'})
    }
  }
  // React also bubbles toggle from the full-page dialog and its cost details.
  return <details onToggle={e=>{if(e.target===e.currentTarget)void update(e.currentTarget)}}>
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
          <p className="hub-note">前回の金額です。{!reviewCode&&'現在の価格と受付を確認するまで再注文は保留です。'}</p>
        </>}
    </div>
    {reviewCode &&
      <Suspense fallback={<p role="status">今回の条件を確認中です…</p>}>
        <Confirmation dealId={dealId} actor={actor} companyId={companyId} code={reviewCode} unresolved={unresolved}/>
      </Suspense>}
  </details>
}
