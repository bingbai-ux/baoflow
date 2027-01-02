'use client'

import {useEffect,useRef,useState} from 'react'
import {useRouter} from 'next/navigation'
import {useUi} from '@/components/ui/ui-store'
import {manualStock} from '@/lib/actions/stock-entry'
import {lostStockResult,stockId,type StockEntry,type StockResult} from '@/lib/warehouse/stock-ledger'
import {japanTime} from '@/lib/handoffs/domain'

const storageProblem='このタブで受付番号を保持できないため、記録を止めました。ブラウザの設定と入出庫履歴を確認してください。'

// Store only an opaque request UUID per operator and form in this tab.
// Reopening the form is a prompt to review, never a trigger for a write.
export function useStockEntry(actor:string,slot:string,onDone:()=>void){
  const router=useRouter()
  const {toast}=useUi()
  const key='bao/stock/'+actor+'/'+slot
  const busy=useRef(false)
  const [ready,setReady]=useState('')
  const [pending,setPending]=useState(false)
  const [blocked,setBlocked]=useState(false)
  const [request,setRequest]=useState<string|null>(null)
  const [result,setResult]=useState<StockResult|null>(null)
  useEffect(()=>{
    try{
      const id=sessionStorage.getItem(key)
      if(id!==null&&!stockId.test(id))throw Error('Invalid stock reference')
      setRequest(id)
      setResult(id?lostStockResult:null)
      setBlocked(false)
    }catch{setBlocked(true)}
    setReady(key)
  },[key])

  const uncertain=result?.state==='unknown'
  const changed=result?.state==='rejected'&&!!result.review
  const disabled=ready!==key||pending||blocked
  async function submit(command:StockEntry|null){
    if(busy.current||disabled||((uncertain||changed)&&command!==null)||(!command&&!request))return
    busy.current=true
    setPending(true)
    try{
      let id:string
      try{
        const current=sessionStorage.getItem(key)
        if(current!==request){
          if(current&&!stockId.test(current))throw Error('Invalid stock reference')
          setRequest(current)
          setResult(current?lostStockResult:{state:'rejected',message:'別の画面で受付状態が変わりました。履歴を確認してください。'})
          return
        }
        id=current||crypto.randomUUID()
        sessionStorage.setItem(key,id)
        setRequest(id)
      }catch{setBlocked(true);return}
      let response:StockResult
      try{response=await manualStock(actor,id,command)}
      catch{response=lostStockResult}
      setResult(response)
      // A failed re-check or an earlier unresolved attempt must keep its
      // original key. A rejected new request never committed.
      if(response.state==='recorded'||(response.state==='rejected'&&!request)){
        try{
          if(sessionStorage.getItem(key)===id)sessionStorage.removeItem(key)
          setRequest(null)
        }catch{setBlocked(true)}
      }
      if(response.state==='recorded'){
        toast((command?'入出庫を記録しました':'前回の入出庫は記録済みです')+' ・ '+japanTime(response.createdAt))
        onDone()
      }
    }finally{busy.current=false;setPending(false)}
  }
  const feedback=blocked?<p role="alert">{storageProblem}</p>:result&&result.state!=='recorded'?
    <div className="text-[13px] leading-relaxed my-2 p-3 rounded-input bg-[var(--row)]">
      <p role="alert">{result.message}</p>
      {changed&&!request&&<button type="button" disabled={disabled}
        onClick={()=>{setResult(null);onDone();router.refresh()}}
        className="min-h-11 font-semibold text-[var(--accent)]">入力を破棄して最新の情報に戻る</button>}
      {request&&<div className="flex gap-3 flex-wrap items-center">
        <span>受付番号　{request.slice(0,8)}</span>
        <button type="button" disabled={disabled} onClick={()=>void submit(null)}
          className="min-h-11 font-semibold text-[var(--accent)]">{pending?'確認中…':'記録結果を照合'}</button>
      </div>}
    </div>:null
  return {pending,locked:disabled||uncertain||changed,feedback,submit}
}
