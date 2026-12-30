'use client'

import {useState,useTransition} from 'react'
import {useRouter} from 'next/navigation'
import Link from 'next/link'
import {confirmRelease} from '@/lib/actions/artwork'
import {factoryWorkflowCommand} from '@/lib/actions/factory-workflow'
import type {FactoryOrderRow} from '@/lib/actions/factory-orders'
import type {OrderFact} from '@/lib/process/order-work'
import {WorkDialog} from '@/components/ui/work-dialog'
import {useUi} from '@/components/ui/ui-store'
import {CaseStepLink} from './case-step-link'
import {ProofPanel} from './artwork-panel'

type Props={dealId:string;mode:'art'|'start';readOnly:boolean;orders:FactoryOrderRow[];facts:OrderFact[];expected:number;revision?:string;status:string}
export function OrderRelease({dealId,mode,orders,facts,expected,revision,status,readOnly}:Props){
  const router=useRouter()
  const {toast}=useUi()
  const [busy,run]=useTransition()
  const [question,ask]=useState('')
  const [error,setError]=useState('')
  const all=facts.length===expected&&expected>0
  const ready=all&&facts.every(f=>f.terms&&f.funded&&f.customerReady&&f.proof==='approved')
  const canRelease=mode==='art'?ready&&status==='paid'&&!!revision:ready&&status==='data_confirmed'&&facts.every(f=>!!f.started)
  const action=mode==='art'?'製造準備へ引き継ぐ':'製造開始を案件に反映'
  function commit(){
    if(!canRelease||readOnly||busy||!question||!revision)return
    run(async()=>{
      try{
        const problem=mode==='art'?await confirmRelease(dealId,revision,question):
          (await factoryWorkflowCommand(question,facts[0].id,'advance_production',{})).error
        if(problem){setError(problem);return}
        ask('');setError('');toast(mode==='art'?'製造準備へ引き継ぎました':'製造開始を記録しました')
        router.refresh()
      }catch{setError('保存結果を確認できません。履歴を確認して再試行してください。')}
    })
  }
  if(!facts.length)return mode==='art'?null:<CaseStepLink dealId={dealId} step={9} className="ux-text-action">入稿・発注を確認する</CaseStepLink>
  return <section className="space-y-3 text-sm" aria-label="発注ごとの確認">
    {facts.map(f=>{
      const o=orders.find(o=>o.id===f.id)
      if(!o)return <p key={f.id} role="alert">発注が更新されています。再度開いてください。</p>
      const terms=!f.proposed?'工場の条件提示待ち':!f.terms?'運営が条件・口座を確認':f.funded?'支払条件を充足':f.reported?'工場の着金確認待ち':'運営が実際の振込を確認'
      return <div key={f.id} className="rounded-card border border-[#E2E1DA] bg-white p-4 [overflow-wrap:anywhere]">
        <p className="font-semibold">{o.factory?.factory_name} · {o.order_no}</p>
        <p>{o.snapshot.item_name}　{o.quantity.toLocaleString('ja-JP')}{o.snapshot.quantity_unit}</p>
        {mode==='art'?<p className="mt-2">{terms}</p>:
          <p className="mt-2">{f.started?'工場の開始日 '+f.started+' ／ 完成予定 '+(f.forecast??'未確認'):'製造開始の報告はまだありません'}</p>}
        <Link className="ux-text-action inline-flex min-h-11 items-center" prefetch={false} href={`/deals/${dealId}/production?order=${o.id}`}>{mode==='art'?'条件と支払いを開く':'製造報告と検品を開く'} →</Link>
        {mode==='art'&&!readOnly&&<ProofPanel audience="staff" orderId={o.id}/>}
      </div>
    })}
    {!all&&<p role="status">発注済み {facts.length} / 採用 {expected} 件。すべての採用行を確認してください。</p>}
    {!readOnly&&canRelease&&<button type="button" className="ux-primary" onClick={()=>ask(crypto.randomUUID())}>{action}</button>}
    {mode==='art'&&['data_confirmed','in_production'].includes(status)&&<CaseStepLink className="ux-text-action" dealId={dealId} step={10}>製造を開く</CaseStepLink>}
    {mode==='start'&&status==='in_production'&&<CaseStepLink className="ux-text-action" dealId={dealId} step={11}>検品・出荷条件を確認</CaseStepLink>}
    {question&&<WorkDialog title={action} close={()=>{if(!busy)ask('')}} closeLabel="確認を閉じる">
      <div className="ux-prompt">
        <p className="font-bold">{action}</p>
        <p>{mode==='art'?'全発注の支払条件と顧客・工場の校正承認を確認しましたか？　製造の開始日は工場が別に記録します。':'工場が報告した全件の開始日を確認し、次の工程に進みます。'}</p>
        {error&&<p role="alert">{error}</p>}
        <div className="ux-actions"><button type="button" className="ux-secondary" disabled={busy} onClick={()=>ask('')}>戻る</button>
          <button type="button" className="ux-primary" disabled={busy} onClick={commit}>{busy?'保存中…':'確認して進む'}</button></div>
      </div>
    </WorkDialog>}
  </section>
}
