'use client'

// 工場の返信ページの入力欄。ファイルは、サーバーが決めた置き場所へブラウザから直接置く（大きなファイルをサーバー経由にしない）。

import { useRef, useState } from 'react'
import { persistentRequestId } from '@/lib/utils/request-key'
import { createClient } from '@/lib/supabase/client'
import { postFactoryTalk, prepareTalkUpload, type TalkUpload } from '@/lib/actions/deal-talk'

async function fingerprint(bytes:ArrayBuffer){
  const hash=await crypto.subtle.digest('SHA-256',bytes)
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
}

const MAX_FILES = 5, MAX_BYTES = 26214400

export function FactoryTalkForm({ token }: { token: string }) {
  const [body, setBody] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<string | null>(null)
  const locked=useRef(false)
  const [previous,remember]=useState('')
  const [sent, setSent] = useState(0)

  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = [...files, ...Array.from(e.target.files || [])]; e.target.value = ''
    setError(null)
    if (next.length > MAX_FILES) { setError(`最多 ${MAX_FILES} 个文件（ファイルは${MAX_FILES}件まで）`); return }
    const big = next.find(f => f.size > MAX_BYTES)
    if (big) { setError(`${big.name}: 每个文件 25MB 以内（1件 25MB まで）`); return }
    setFiles(next)
  }
  const send=async()=>{
    if(locked.current)return
    locked.current=true
    setError(null)
    setSent(0)
    setBusy('核对中…')
    try {
      const input:TalkUpload[]=[]
      for(const file of files){
        if(!/^(image\/(jpeg|png|webp|gif|heic)|video\/(mp4|quicktime)|application\/pdf)$/.test(file.type)||
           !file.size||file.size>MAX_BYTES){
          setError('仅支持图片、视频、PDF，每个 25MB 以内（画像・動画・PDF、1件 25MB まで）')
          return
        }
        input.push({name:file.name,size:file.size,type:file.type,digest:await fingerprint(await file.arrayBuffer())})
      }
      // No raw link, filename or message is retained on the device.
      const key='bao:reply:v1:'+await fingerprint(new TextEncoder().encode(token).buffer)
      remember(key)
      let id:string
      try { id=await persistentRequestId(sessionStorage,key,{body:body.trim(),files:input}) }
      catch {
        setError('上次发送结果未确认或无法保存记录。请核对后再试。（前回の送信結果とブラウザの保存設定を確認してください）')
        return
      }
      const plan=await prepareTalkUpload(token,id,body,input)
      if(plan.error||!plan.tickets){setError(plan.error||'无法确认，请重试');return}
      if(!plan.complete){
        if(files.length!==plan.tickets.length)throw Error('invalid plan')
        const supabase=createClient()
        for(const [i,ticket] of plan.tickets.entries()){
          if(!ticket.uploadToken)continue
          setBusy('上传中… '+(i+1)+' / '+files.length)
          const up=await supabase.storage.from('bao-case-files').uploadToSignedUrl(ticket.path,ticket.uploadToken,
            files[i].slice(0,files[i].size,'application/octet-stream'),{contentType:'application/octet-stream',upsert:false})
          if(up.error)throw Error('upload')
        }
        setBusy('发送中…')
        const reply=await postFactoryTalk(token,id,body,input)
        if(reply.error){setError(reply.error);return}
      }
      sessionStorage.removeItem(key)
      remember('')
      setBody('');setFiles([]);setSent(n=>n+1)
    } catch {
      setError('未确认结果，请保持内容不变并重试（送信結果が不明です。内容を変えず再試行してください）')
    } finally {
      setBusy('')
      locked.current=false
    }
  }

  return (
    <div className="space-y-3">
      {sent > 0 && <p role="status" className="rounded-[16px] bg-[#D7EFFF] p-4 text-[14px] font-bold text-[#33566F]">已发送，谢谢。（送信しました）</p>}
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[13px] text-[#B03616] break-words">{error}</p>}
      <label className="block text-[12.5px] text-[#84787D]">内容（本文）
        <textarea disabled={!!busy} value={body} onChange={e => setBody(e.target.value)} rows={6} maxLength={4000} className="mt-1 w-full rounded-[12px] border border-transparent bg-[#EFEFEA] px-3 py-2 text-[14px] text-[#351E28] outline-none focus:border-[#351E28]" /></label>
      <div>
        <label className={'inline-flex min-h-[44px] cursor-pointer items-center rounded-full border border-[#E2E1DA] bg-white px-4 text-[13px] font-bold text-[#351E28] hover:brightness-95' + (busy ? ' opacity-40' : '')}>添加照片・视频・PDF（ファイルを追加）
          <input type="file" multiple accept="image/*,video/mp4,video/quicktime,application/pdf" disabled={!!busy} aria-label="文件（ファイル）" className="sr-only" onChange={pick} /></label>
        {files.length > 0 && <ul aria-label="已选文件" className="mt-2 space-y-1">{files.map((f, i) => (
          <li key={i} className="flex items-center justify-between gap-2 rounded-[12px] border border-[#E2E1DA] bg-white px-3 py-1 text-[12.5px]"><span className="min-w-0 break-all">{f.name}</span>
            <button type="button" disabled={!!busy} onClick={() => setFiles(list => list.filter((_, n) => n !== i))} className="min-h-[44px] shrink-0 rounded-full px-3 text-[12.5px] font-bold text-[#351E28] underline disabled:opacity-40">删除（外す）</button></li>))}</ul>}
        <p className="mt-1 text-[11px] text-[#84787D]">最多 {MAX_FILES} 个，每个 25MB 以内</p>
      </div>
      {error&&previous&&!busy&&<button type="button" className="min-h-11 text-sm underline" onClick={()=>{
        if(!window.confirm('已向 BAO 确认上次发送结果？（BAOに前回の送信結果を確認しましたか？）'))return
        try{sessionStorage.removeItem(previous);remember('');setError(null)}
        catch{setError('请检查浏览器设置（保存設定を確認してください）')}
      }}>已核对上次发送，开始新回复（確認して新しい返信へ）</button>}
      <button type="button" disabled={!!busy || (!body.trim() && !files.length)} onClick={send}
        className="min-h-[48px] w-full rounded-full bg-[#E9F056] px-6 text-[15px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-60 sm:w-auto">{busy || '发送（送信する）'}</button>
    </div>
  )
}
