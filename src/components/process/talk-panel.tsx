'use client'

// 案件のトーク欄: 顧客・工場とのやり取りを吹き出しで並べ、返信の下書き（AI）・顧客へのメール送信・受け取った連絡の記録をここで行う。

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { createTalkLink, draftTalkReply, postTalk, type TalkContext, type TalkParty } from '@/lib/actions/deal-talk'
import type { CommChannel, DealCommunication } from '@/lib/types'
import type {PreparedTalk} from '@/lib/handoffs/correspondence'
import { historyText, outgoingText } from '@/lib/process/talk-content'
import { sameReceipt, talkStatus } from '@/lib/process/talk-receipts'
import { reviewTalkFlag } from '@/lib/actions/communications'
import { WorkDialog } from '@/components/ui/work-dialog'
import { useUi } from '@/components/ui/ui-store'
import { createClient } from '@/lib/supabase/client'
import { readPages } from '@/lib/supabase/read-pages'

type Receipt={id:string;message:string;ordinal:number;file_id:string|null;state:'stored'|'pending'|'held';reason:string|null;name:string}
function useMailReceipts(deal:string,talks:DealCommunication[]){
  const source=deal+'/'+talks.filter(t=>t.channel==='email'&&t.author_role!=='staff')
    .map(t=>t.id).join(',')
  const [version,refresh]=useState(0)
  const [result,update]=useState<{key:string;rows:Receipt[];failed:boolean}>()
  const key=source+'/'+version
  const needed=!source.endsWith('/')
  useEffect(()=>{
    if(!needed)return
    let gone=false
    const db=createClient()
    readPages<Receipt>((from,to)=>db.rpc('phase1_mail_progress',{p_deal_id:deal},{count:'exact'}).order('id').range(from,to))
      .then(({rows,error})=>{
        if(!gone)update({key,rows,failed:!!error||rows.some(p=>!['stored','pending','held'].includes(p.state)||(p.state==='stored'&&p.id!==p.file_id))})
      }).catch(()=>{if(!gone)update({key,rows:[],failed:true})})
    return ()=>{gone=true}
  },[deal,key,needed])
  const current=result?.key===key?result:null
  const rows=current&&!current.failed?current.rows:[]
  const busy=needed&&!current
  const pending=rows.filter(p=>p.state==='pending').length
  const held=rows.filter(p=>p.state==='held').length
  const status=busy?<p role="status">受信添付を照合中…</p>:current?.failed||pending||held?
    <div className="ux-callout" role={current?.failed?'alert':'status'}>
      {current?.failed?'受信添付を確認できません。':
        [pending?'未保存 '+pending+'件。再読込しても残る場合は受信記録を確認してください。':'',
         held?'要確認 '+held+'件。添付ごとの理由を確認してください。':''].filter(Boolean).join(' ')}
      <div className="flex flex-wrap gap-x-4">
        {!!(pending||held)&&<button type="button" className="ux-text-action min-h-11" onClick={()=>
          document.querySelector<HTMLElement>('[data-review-file]')?.focus()}>最初の未解決の添付へ</button>}
        <button type="button" className="ux-text-action min-h-11" onClick={()=>refresh(x=>x+1)}>添付の状態を再読込</button>
      </div>
    </div>:null
  return {status,rows}
}

const ghost = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-3 text-[12px] font-bold text-[#351E28] hover:bg-[#FBFAF6] disabled:opacity-40'
const dark = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#351E28] px-4 text-[12px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40'
const seg = (on: boolean) => 'min-h-[44px] flex-1 rounded-full border px-2 text-[12px] font-bold ' + (on ? 'border-[#351E28] bg-[#351E28] text-[#C9A2B8]' : 'border-[#E2E1DA] bg-white text-[#351E28]')
const field = 'w-full min-h-[44px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-3 text-[13px] text-[#351E28] outline-none focus:border-[#351E28]'
const CHANNEL: Record<CommChannel, string> = { email: 'メール', wechat: 'WeChat', phone: '電話', memo: '社内メモ', meeting: '打合せ', link: '返信ページ' }
const when = (iso: string) => new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function TalkPanel({ dealId, talks, context, requestedFactory, prepared, closePrepared, readOnly=false }: {
  readOnly?:boolean
  prepared?:PreparedTalk|null;closePrepared?:()=>void;requestedFactory?:string|null; dealId: string; talks: DealCommunication[]; context: TalkContext }) {
  // A direct link can render the form before React can record edits.
  // Keep the history readable, and enable typing only with handlers attached.
  const [ready,setReady]=useState(false)
  useEffect(()=>{setReady(true)},[])
  const receipts=useMailReceipts(dealId,talks)
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [drafting, setDrafting] = useState(false)
  const [manualParty, setParty] = useState<TalkParty>(requestedFactory?'factory':'client')
  const [manualMode, setMode] = useState<'out' | 'in'>('out') // out: こちらから / in: 相手から受け取った連絡を記録
  const [manualChannel, setChannel] = useState<CommChannel>('email')
  const [manualFactoryId, setFactoryId] = useState(requestedFactory || context.factories[0]?.id || '')
  const party=prepared?.party??manualParty
  const mode=prepared?'out':manualMode
  const channel=prepared?'email':manualChannel
  const factoryId=prepared?.factoryId??manualFactoryId
  const [drafts, setDrafts] = useState<Record<string, {body: string; hint: string; requestId?: string}>>({})
  const address = party === 'client' ? 'client:' + context.clientEmail : 'factory:' + factoryId
  const key = prepared?'notice:'+prepared.source:address + ':' + mode + (channel === 'memo' ? ':memo' : '')
  const { body, hint } = drafts[key] ?? { body:prepared?.body??'', hint: '' }
  const formId=drafts[key]?.requestId??prepared?.id
  const edit = (patch: {body?: string; hint?: string}, target = key) => {
    const requestId = crypto.randomUUID()
    setDrafts(prev => ({ ...prev, [target]: { ...(prev[target] ?? { body: '', hint: '' }), ...patch, requestId } }))
  }
  const [review, setReview] = useState<string|null>(null)
  const submitting=useRef(false)
  const [unverified,markUnverified]=useState<Record<string,boolean>>({})
  const unverifiedHere=unverified[key]===true
  const requireReview=(needed:boolean)=>markUnverified(prev=>({...prev,[key]:needed}))
  const [checking,check]=useTransition()
  const [copied, setCopied] = useState(false)
  const [link, setLink] = useState<{ factoryId: string; url: string; copied: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const end = useRef<HTMLLIElement>(null)
  const [onlyMarked,setOnlyMarked]=useState(false)
  const [flag,setFlag]=useState<{record:DealCommunication;action:'clear'|'read'}|null>(null)
  const [flagError,showFlagError]=useState('')
  const updating=useRef(false)
  const marked=talks.filter(t=>t.needs_followup)
  const filtered=onlyMarked&&marked.length>0
  const list = [...(filtered?marked:talks)].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))
  const applyFlag=()=>{
    if(!flag||pending||updating.current||readOnly)return
    updating.current=true
    startTransition(async()=>{
      try{
        const result=await reviewTalkFlag(dealId,flag.record,flag.action)
        if(result.error){showFlagError(result.error);return}
        if(flag.action==='clear'&&marked.length===1)setOnlyMarked(false)
        setFlag(null)
        toast(flag.action==='clear'?'要確認を解除しました':'既読にしました')
      }catch{
        showFlagError('保存結果を確認できません。履歴を読み直してください。')
      }finally{
        updating.current=false
        router.refresh()
      }
    })
  }
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }) }, [list.length])

  const factory = context.factories.find(f => f.id === factoryId) || null
  const canMail = mode === 'out' && channel === 'email'
  const mailTo = party === 'client' ? context.clientEmail : factory?.email || null
  const recipientName=party==='client'?context.clientContact:factory?.name??null
  const receipt=context.deliveries?.find(r=>r.party===party&&(party==='client'||r.factoryId===factoryId))
  const revision=receipt?.revision??0
  const recheck=()=>check(async()=>{
    let latest
    try{latest=await talkStatus(createClient(),dealId)}catch{latest=null}
    if(!latest){
      requireReview(true)
      setError('送付履歴を確認できませんでした。送信を止めています。再確認してください。')
      return
    }
    const current=latest.find(r=>r.party===party&&(party==='client'||r.factoryId===factoryId))
    if(!context.deliveries||!sameReceipt(receipt,current)){
      requireReview(true)
      setError('送付履歴を更新しています。最新の記録を読んで再確認してください。')
      router.refresh()
      return
    }
    // An unchanged pending or unknown claim stays blocked by the receipt.
    // No need to reread all products, quotes and files to check it.
    setError(null)
    requireReview(false)
    toast('送付履歴を照合しました')
  })
  const snapshot=JSON.stringify([key,mailTo,recipientName,context.contactId,revision,formId])
  const stale=!!prepared&&(mailTo!==prepared.address||recipientName!==prepared.recipientName||
    prepared.revision!==revision||party==='client'&&context.contactId!==prepared.contactId)
  const outgoing=outgoingText(party,body)
  const blocked=!!outgoing.error || stale || checking || !context.deliveries || receipt?.state==='unknown' || receipt?.state==='attempting' || unverifiedHere
  const receiptText=receipt?{
    attempting:'受付を確認中です。再送せずに履歴を確認してください。',
    unknown:'送信結果が不明です。再送を止めています。管理者と受付記録を照合してください。',
    rejected:'前回は受付拒否。宛先と内容を確認してください。',
    accepted:'前回は受付済みです。相手への到達は未確認です。',
  }[receipt.state]:null
  // 工場あての下書きは「中国語 → --- 日本語訳 ---」の形。工場へ渡すのは中国語の部分だけ
  const forFactory = outgoing.text
  const copy = async () => { setError(null); try { await navigator.clipboard.writeText(forFactory); setCopied(true); setTimeout(() => setCopied(false), 2000) } catch { setError('コピーできませんでした。本文を選んでコピーしてください。') } }
  const submit = (send: boolean) => {
    if(submitting.current || (send&&(blocked||review!==snapshot)))return
    submitting.current=true
    setReview(null)
    setError(null)
    startTransition(async () => {
      try{
        const r = await postTalk(dealId, { from: mode === 'out' ? 'staff' : party, party, channel, body, send,
          recipient:mailTo??undefined,contactId:context.contactId,recipientName,revision,
          requestId:formId,noticeSource:prepared?.source,factoryId:party==='factory'?factoryId:undefined })
        if(r.error){
          setError(r.error)
          if(send){requireReview(true);prepared?.refresh();router.refresh()}
          return
        }
        edit({body:'',hint:''},key)
        if(prepared){prepared.refresh();closePrepared?.()}
        toast(send?'メールの受付と記録を確認しました':'記録しました')
        router.refresh()
      }catch{
        if(send)requireReview(true)
        setError(send?'通信が切れました。再送せず、送付履歴を確認してください。':'結果を確認できません。追加する前に記録を確認してください。')
      }finally{submitting.current=false}
    })
  }
  // 工場がログインなしで返事・写真を書き込めるページのリンクをつくって、コピーする（WeChat に貼って渡す）
  const makeLink = () => { setError(null); startTransition(async () => {
    const r = await createTalkLink(dealId, factoryId)
    if (r.error || !r.link) { setError(r.error || 'リンクをつくれませんでした'); return }
    let ok = false
    try { await navigator.clipboard.writeText(r.link); ok = true } catch { /* コピーできないときは、下に出すリンクを手で写してもらう */ }
    setLink({ factoryId, url: r.link, copied: ok })
  }) }
  const draft = async () => {
    const target = address + ':out'
    if (drafts[target]?.body.trim() && !window.confirm('作成中の送信文をAIの下書きに置き換えますか？')) return
    setError(null); setDrafting(true)
    try { const r = await draftTalkReply(dealId, party, hint); if (r.error) setError(r.error); else if (r.draft) { edit({ body: r.draft, hint }, target); setMode('out') } }
    catch { setError('AIで下書きをつくれませんでした。時間をおいてもう一度お試しください。') } finally { setDrafting(false) }
  }

  return (
    <section aria-label="トーク" className="min-w-0"
      data-talk-draft={!!prepared||Object.values(drafts).some(d => d.body.trim() || d.hint.trim()) || undefined}>
      <div className="flex items-center gap-2 justify-between flex-wrap">
        <h2 className="text-[15px] font-bold">トーク <span className="text-[12.5px] font-normal text-[#84787D] tabular-nums">{talks.length}件</span></h2>
        {marked.length>0&&<button type="button" className={ghost} aria-pressed={filtered} disabled={!ready}
          onClick={()=>setOnlyMarked(!filtered)}>{filtered?'すべて表示':'要確認 '+marked.length+'件'}</button>}
      </div>
      {receipts.status}
      <ol aria-label="やり取り" className="mt-2 max-h-[420px] space-y-2 overflow-y-auto rounded-[12px] bg-[#EFEFEA] p-2">
        {list.map(t => {
          const mine = t.author_role === 'staff' || t.author_role == null, memo = t.channel === 'memo'
          const sender=t.sentParty ? (t.sentParty==='client' ? 'BAO → 顧客' : 'BAO → 工場')
            : mine ? 'BAO' : t.author_role==='client' ? '顧客' : '工場'
          const content=historyText(t)
          return (
            <li key={t.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[88%] rounded-[16px] px-3 py-2 text-[12.5px] ${memo ? 'border border-[#E2E1DA] bg-[#FBFAF6]' : mine ? 'bg-[#D7EFFF] text-[#33566F]' : 'border border-[#E2E1DA] bg-white'}`}>
                <p className="text-[11px] tabular-nums opacity-80">{sender} ・ {CHANNEL[t.channel] || t.channel}{t.sentParty?'受付済み':''} ・ {when(t.occurred_at)}</p>
                {t.subject && <p className="break-words font-bold">{t.subject}</p>}
                <p className="whitespace-pre-wrap break-words">{content.text}</p>
                {content.internal&&<details className="mt-1">
                  <summary className="cursor-pointer font-medium py-2">社内用の日本語訳（送付対象外）</summary>
                  <p className="whitespace-pre-wrap break-words">{content.internal}</p>
                </details>}
                {t.needs_followup&&<p className="mt-1 font-bold text-[#94421C]">要確認{t.followup_date?' ・ '+t.followup_date:''}</p>}
                {!readOnly && t.needs_followup&&<button type="button" disabled={pending||!ready} className={ghost+' mt-1'}
                  onClick={()=>{showFlagError('');setFlag({record:t,action:'clear'})}}>要確認を解除</button>}
                {!readOnly && !mine && !memo && t.is_read===false&&<button type="button" disabled={pending||!ready}
                  className="min-h-11 px-2 underline" onClick={()=>{showFlagError('');setFlag({record:t,action:'read'})}}>既読にする</button>}
                {receipts.rows.filter(p=>p.message===t.id).sort((a,b)=>a.ordinal-b.ordinal).map(p=>
                  <div key={p.id} data-review-file={p.state!=='stored'||undefined} tabIndex={p.state==='stored'?undefined:-1}
                    className="[overflow-wrap:anywhere]">
                    {p.state==='stored'?<a className="inline-flex items-center min-h-11 underline" href={'/api/case-files/'+p.id} download>
                      <bdi>{p.name}</bdi>　ダウンロード</a>:<>
                      <bdi>{p.name}</bdi> · {p.state==='pending'?'未保存':p.reason==='limit'?'件数上限・原本を確認':
                        p.reason==='size'?'容量を確認し、必要なら25MB以内で再送を依頼':'保留・原本を照合'}</>}
                  </div>)}
              </div>
            </li>
          )
        })}
        {!list.length && <li className="py-6 text-center text-[12.5px] text-[#84787D]">やり取りはまだありません</li>}
        <li ref={end} aria-hidden="true" />
      </ol>

      {error && <p role="alert" className="mt-2 rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616] break-words">{error}</p>}
      {!ready&&<p role="status" className="text-sm text-[var(--muted)]">入力欄を準備しています…</p>}
      <fieldset disabled={!ready || pending || drafting} aria-busy={!ready} className="mt-2 min-w-0 space-y-2">
        {prepared?<div className="ux-callout">
          <p className="font-bold">引き継ぎの確認依頼 ・ {party==='factory'?'工場':'顧客'}</p>
          <p>文案に依頼内容を補ってください。送付を受け付けても、回答や合意は別に確認します。</p>
          {stale&&<p role="alert">担当者や送付履歴が変わりました。送信を止めています。</p>}
          <button type="button" className="ux-text-action min-h-11" onClick={()=>{setError(null);closePrepared?.()}}>通常のトークに戻る</button>
        </div>:<>
        <div role="group" aria-label="相手" className="flex gap-1">
          <button type="button" aria-pressed={party === 'client'} className={seg(party === 'client')} onClick={() => setParty('client')}>顧客</button>
          <button type="button" aria-pressed={party === 'factory'} className={seg(party === 'factory')} onClick={() => { setParty('factory'); if (channel === 'email' && !context.factories.some(f => f.email)) setChannel('wechat') }}>工場</button>
        </div>
        <div role="group" aria-label="記録の向き" className="flex gap-1">
          <button type="button" aria-pressed={mode === 'out'} className={seg(mode === 'out')} onClick={() => setMode('out')}>こちらから</button>
          <button type="button" aria-pressed={mode === 'in'} className={seg(mode === 'in')} onClick={() => setMode('in')}>相手から届いた</button>
        </div>
        <label className="block text-[11px] text-[#84787D]">手段
          <select value={channel} onChange={e => setChannel(e.target.value as CommChannel)} className={field}>{(['email', 'wechat', 'phone', 'meeting', 'memo'] as CommChannel[]).map(c => <option key={c} value={c}>{CHANNEL[c]}</option>)}</select></label>
        </>}
        <label className="block text-[11px] text-[#84787D]">本文
          <textarea disabled={pending} value={body} onChange={e => edit({ body: e.target.value })} rows={5} maxLength={4000} className={field + ' py-2'} /></label>
        {canMail&&outgoing.error&&<p role="alert" className="ux-callout">{outgoing.error}</p>}
        {party==='factory' && requestedFactory && !factory && <p role="alert" className="ux-callout">
          送付時の工場を現在の見積先で確認できません。記録を管理者と照合してください。</p>}
        {!prepared && party === 'factory' && mode === 'out' && (context.factories.length > 1 || !factory&&!!context.factories.length) && <label className="block text-[11px] text-[#84787D]">送り先の工場
          <select value={factoryId} onChange={e => setFactoryId(e.target.value)} className={field}>{!factory&&<option value={factoryId} disabled>工場を選択</option>}{context.factories.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>}
        {canMail && party === 'client' && <p className="break-all text-[11px] text-[#84787D]">宛先: {context.clientEmail ? `${context.clientContact || '担当者'} <${context.clientEmail}>` : '担当者のメールアドレスが未登録'}</p>}
        {canMail && party === 'factory' && <p className="break-all text-[11px] text-[#84787D]">宛先: {!factory ? 'この案件で見積をもらっている工場がありません' : factory.email ? `${factory.name} <${factory.email}>（中国語の部分だけ送ります）` : `${factory.name} のメールアドレスが未登録`}</p>}
        {canMail && (!context.deliveries || receipt || unverifiedHere) &&
          <div className="ux-callout" aria-label="トークの送付履歴" role={blocked&&!checking?'alert':'status'}>
            {!context.deliveries?'送付履歴を取得できません。送信を止めています。':
              receipt?<p>{when(receipt.at)}　{receiptText}</p>:<p>送付前にこの宛先の履歴を再確認してください。</p>}
            {unverifiedHere&&receipt?.state==='accepted'&&<p>この画面の下書きが受付済みの内容と同じか、履歴で確認してください。再確認だけでは送信しません。</p>}
            <button type="button" className="ux-text-action min-h-11" disabled={checking||pending}
              onClick={recheck}>{checking?'照合中…':'送付履歴を再確認'}</button>
          </div>}
        {canMail && <p className="text-[11px] text-[#84787D]">{context.replyReady ? '相手がこのメールに返信すると、ここに自動で入ります' : '返信の自動取り込みは未設定です（届いた返信は「相手から届いた」で記録してください）'}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {!prepared&&<button type="button" disabled={pending || !body.trim()} className={ghost} onClick={() => submit(false)}>記録する</button>}
          {party === 'factory' && mode === 'out' && channel === 'wechat' && <button type="button" disabled={!forFactory} className={ghost} onClick={copy}>{copied ? 'コピーしました' : '中国語の部分をコピー'}</button>}
          {!prepared&&party === 'factory' && mode === 'out' && factory && <button type="button" disabled={pending || !context.linkReady} className={ghost} onClick={makeLink}>返信ページのリンクをコピー</button>}
          {canMail && <button type="button" disabled={pending || blocked || !body.trim() || !mailTo || !context.mailReady} className={dark} onClick={() => setReview(snapshot)}>メールで送る</button>}
        </div>
        {party === 'factory' && mode === 'out' && link?.factoryId === factoryId && <p role="status" className="break-all rounded-[12px] border border-[#E2E1DA] bg-[#FBFAF6] p-2 text-[11px]">{link.copied ? 'コピーしました。' : 'コピーできませんでした。下のリンクを写してください。'}{factory?.name} がこのページに書いた返事と写真は、ここに自動で入ります。<br />{link.url}</p>}
        {party === 'factory' && mode === 'out' && factory && !context.linkReady && <p><span className="inline-block rounded-full bg-[#FFD8C2] px-2.5 py-1 text-[11px] font-bold text-[#B03616]">返信ページの設定がありません</span></p>}
        {canMail && !context.mailReady && <p><span className="inline-block rounded-full bg-[#FFD8C2] px-2.5 py-1 text-[11px] font-bold text-[#B03616]">メール送信の設定がありません</span></p>}
        {!prepared&&<div className="rounded-[12px] border border-[#E2E1DA] p-2">
          {party === 'factory' && context.factories.length > 1 && <p className="text-xs">複数の工場があるため、受信履歴は下書きに使いません。</p>}
          <label className="block text-[11px] text-[#84787D]">AIへの指示（空でも可）
            <input value={hint} onChange={e => edit({ hint: e.target.value })} maxLength={500} className={field} /></label>
          <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            {!context.aiReady && <p className="mr-auto"><span className="inline-block rounded-full bg-[#FFD8C2] px-2.5 py-1 text-[11px] font-bold text-[#B03616]">AIの設定がありません</span></p>}
            <button type="button" disabled={drafting || pending || !context.aiReady || channel === 'memo'} className={ghost} onClick={draft}>{drafting ? '下書き中…' : `${party === 'client' ? '顧客' : '工場'}あての下書きをAIでつくる`}</button>
          </div>
        </div>}
      </fieldset>
      {flag && <WorkDialog title={flag.action==='clear'?'要確認の解除':'既読の確認'} close={()=>{if(!updating.current)setFlag(null)}}>
        <div className="work-review">
          <p>{when(flag.record.occurred_at)}　{flag.record.subject}</p>
          <p className="whitespace-pre-wrap break-words">{flag.record.body}</p>
          <p>社内の全員に反映されます。相手への連絡、回答の記録、作業の完了は行いません。</p>
          {flagError?<><p role="alert">{flagError}</p><button type="button" className="work-primary"
            onClick={()=>{setFlag(null);router.refresh()}}>閉じて履歴を読み直す</button></>:
          <button type="button" className="work-primary" disabled={pending} onClick={applyFlag}>
            {flag.action==='clear'?'内容を確認して要確認を解除':'この連絡を既読にする'}</button>}
        </div>
      </WorkDialog>}
      {review && <WorkDialog title="メールの送信確認" close={() => setReview(null)}>
        <div className="work-review">
          <p>{party === 'client' ? '顧客　' + (context.clientContact || '') : '工場　' + factory?.name}</p>
          <strong className="break-all">{mailTo}</strong>
          {prepared&&<p>引き継ぎの初回連絡として受付結果を記録します。</p>}
          <p className="whitespace-pre-wrap">{outgoing.text}</p>
          {(blocked||snapshot!==review)&&<p role="alert">宛先か履歴が変わりました。閉じて確認し直してください。</p>}
          <button className="work-primary" type="button" disabled={pending || blocked || snapshot!==review || !mailTo || (party === 'factory' && !forFactory)} onClick={() => submit(true)}>この宛先に送信する</button>
        </div>
      </WorkDialog>}
    </section>
  )
}
