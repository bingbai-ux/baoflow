'use client'

import { useRef, useState } from 'react'
import { previewShipmentMail, sendShipmentMail } from '@/lib/actions/shipment-workflow'
import { alert, button, ghost, note } from './form'

type Preview = NonNullable<Awaited<ReturnType<typeof previewShipmentMail>>['preview']>

// The existing reservation and fingerprint guard own all sends. A preview, opening
// a shipment or accepting goods must never send a message on its own.
export function DeliveryMail({ planId, refresh }: { planId:string; refresh:()=>void }) {
  const [preview,setPreview]=useState<Preview|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [stop,setStop]=useState(false)
  const guard=useRef(false)

  async function act(send:boolean) {
    if (guard.current || stop || (send && !preview)) return
    guard.current=true
    setError('')
    setBusy(true)
    try {
      if (!send) {
        const result=await previewShipmentMail(planId,'delivery')
        if (!result.preview || result.error) {
          setError(result.error || '宛先と納品書を確認できません。未送信です。')
        } else if (result.preview.status) {
          setStop(true)
          setError('この納品書は送付処理の記録があります。再送せず履歴を確認してください。')
        } else setPreview(result.preview)
        return
      }
      if (!preview) return
      const response=await sendShipmentMail(planId,'delivery',preview.fingerprint)
      setStop(true)
      if (response.error || response.status!=='accepted') {
        setError(response.error || '送付受付を確認できません。再送せず履歴を確認してください。')
        return
      }
      refresh()
    } catch {
      if (send) setStop(true)
      setError(send ? '送付結果が不明です。再送せず履歴を確認してください。' : '確認できません。未送信です。')
    } finally {
      guard.current=false
      setBusy(false)
    }
  }

  return <div className="grid min-w-0 justify-items-start gap-2">
    {error && <p role="alert" className={alert}>{error}</p>}
    {stop ? <button type="button" className={ghost} onClick={refresh}>送付履歴を確認</button> : preview ?
      <form key={preview.fingerprint} className="grid min-w-0 gap-2" onSubmit={e=>{e.preventDefault();void act(true)}}>
        <div className={note}>
          <p className="font-bold">宛先　{preview.to}</p>
          <p>件名　{preview.subject}</p><p>添付　{preview.attachment}</p>
          <p className="mt-2 whitespace-pre-wrap">{preview.body}</p>
        </div>
        <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" className="h-5 w-5 accent-[#351E28]" required disabled={busy}/>
          宛先と納品書を確認しました
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={button} disabled={busy}>{busy?'受付を確認中…':'この宛先に納品書を送る'}</button>
          <button type="button" className={ghost} disabled={busy} onClick={()=>setPreview(null)}>閉じる</button>
        </div>
      </form> :
      <button type="button" className={ghost} disabled={busy} onClick={()=>void act(false)}>
        {busy?'内容を確認中…':'納品書の送付先と内容を確認'}
      </button>}
  </div>
}
