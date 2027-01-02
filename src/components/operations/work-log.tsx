'use client'

import { useState, useEffect, useRef, type FormEvent } from 'react'
import Link from 'next/link'
import { WorkDialog } from '@/components/ui/work-dialog'
import { clues, inspectMessage, type ReviewResult } from '@/lib/handoffs/message-review'
import { interpretReceived, operationCase, operationMessages, recordOperation } from '@/lib/actions/operations'
import { japanTime } from '@/lib/handoffs/domain'
import { answerChoices, CATEGORIES, CLASS, MONEY, REPLY, yen, type Work, type HistoryRow, type Ledger,
  type Message, type Operation, type Reconcile, type Reply } from '@/lib/operations/records'
import styles from './operations.module.css'

const modes={work:'作業時間を記録',reply:'応答を照合',reconcile:'原価と工数を確認'}
type Page=Operation['kind']|'history'
type EditState={page:Page; row?:HistoryRow}
export function LedgerPanel({deal,code,source,close}:{deal:string;code:string;source:string|null;close:()=>void}) {
  const [tab,select]=useState<EditState>({page:source?'reply':'history'})
  const [ledger,set]=useState<Ledger>()
  const [messages,setMessages]=useState<Message[]>()
  const [problem,fail]=useState('')
  const [result,notice]=useState('')
  const [retry,load]=useState(0)
  const [saving,save]=useState(false)
  const [paging,more]=useState(false)
  const [dirty,change]=useState(false)
  const alert=useRef<HTMLParagraphElement>(null)
  const title=useRef<HTMLHeadingElement>(null)
  const lock=useRef(false), attempted=useRef<{id:string;payload:string}|null>(null)
  const reply=tab.page==='reply'
  useEffect(()=>{
    if(ledger)return
    let gone=false
    fail('')
    setMessages(undefined)
    Promise.all([operationCase(deal),reply?operationMessages(deal):null]).then(([records,contacts])=>{
      if(gone)return
      if(!records.value){fail(records.error);return}
      if(contacts&&!contacts.value){fail(contacts.error);return}
      set(records.value)
      setMessages(contacts?.value)
    }).catch(()=>{if(!gone)fail('業務記録を読み込めませんでした。通信を確認して再試行してください。')})
    return ()=>{gone=true}
  },[deal,retry,reply,ledger])
  useEffect(()=>{title.current?.focus()},[tab])
  useEffect(()=>{if(problem)alert.current?.focus()},[problem])
  function move(next:EditState|null){
    if(lock.current||paging)return
    if(dirty&&!window.confirm('入力内容を破棄しますか？ 保存結果が不明な場合は履歴を確認してください。'))return
    change(false)
    fail('')
    notice('')
    attempted.current=null
    if(!next)close()
    else{
      if((next.page==='reply')!==reply)set(undefined)
      select(next)
    }
  }
  async function previous(){
    const before=ledger?.history.at(-1)?.revision
    if(!ledger||!before||before===1||paging)return
    more(true);fail('')
    try{
      const next=await operationCase(deal,before)
      if(!next.value)fail(next.error)
      else if(next.value.revision!==ledger.revision||!next.value.history.length)fail('別の更新がありました。履歴を再読込してください。')
      else set({...ledger,history:[...ledger.history,...next.value.history]})
    }catch{fail('前の履歴を取得できませんでした。再試行してください。')}
    finally{more(false)}
  }
  async function submit(entry:Operation){
    if(!ledger||lock.current||ledger.readOnly)return
    const payload=JSON.stringify(entry)
    if(attempted.current&&attempted.current.payload!==payload&&
      !window.confirm('前回と入力が異なります。前回の保存結果を履歴で確認しましたか？'))return
    if((entry.kind!=='work'||entry.replaces)&&!window.confirm('根拠と内容を確認しましたか？ 社内の運用実績に反映します。外部には送信しません。'))return
    lock.current=true
    save(true)
    fail('')
    try{
      if(attempted.current?.payload!==payload)attempted.current={payload,id:crypto.randomUUID()}
      const response=await recordOperation(deal,attempted.current.id,ledger.revision,entry)
      if(!response.value){fail(response.error||'記録を確認できません。');return}
      notice('記録しました（履歴 '+response.value.saved+'）')
      attempted.current=null
      change(false)
      select({page:'history'})
      setMessages(undefined)
      set(response.value.ledger)
    }catch{fail('保存結果が不明です。内容を変えずに再試行すると同じ記録を照合します。')}
    finally{save(false);lock.current=false}
  }
  return <WorkDialog title="社内の作業記録" side busy={saving||paging} close={()=>move(null)}>
    <section className={styles.panel}>
      <small>{code}　日本時間</small>
      <h3 tabIndex={-1} ref={title}>{tab.page==='history'?'この案件の実績':modes[tab.page]}</h3>
      {result&&<p role="status" className={styles.hint}>{result}</p>}
      {problem&&<p role="alert" className={styles.problem} tabIndex={-1} ref={alert}>{problem}
        {(!ledger||tab.page==='history')&&<button type="button" className={styles.button} onClick={()=>{set(undefined);load(v=>v+1)}}>再読込</button>}
      </p>}
      {!ledger&&!problem&&<p role="status">記録を確認しています…</p>}
      {ledger&&(tab.page==='history'||ledger.readOnly)?<>
        <div className={styles.hint}>
          <strong>担当者の累計　{ledger.minutes===null?'未記録':ledger.minutes.toLocaleString('ja-JP')+'分'}</strong>
          <p>{ledger.costs?CLASS[ledger.costs.standard]:'区分未確認'} · {ledger.complete?'全員の記録を確認済み':'集計中'}</p>
        </div>
        {ledger.readOnly?<p>アーカイブ済みです。記録の閲覧のみできます。</p>:
          <div className={styles.buttons}>{(Object.keys(modes) as Operation['kind'][]).map(k=>
            <button type="button" className={k==='work'?'work-primary':styles.button} disabled={paging} key={k} onClick={()=>move({page:k})}>{modes[k]}</button>)}</div>}
        <Link href="/analytics/operations" className="ux-text-action min-h-11 inline-flex items-center">チームの運用実績へ →</Link>
        <h4>記録と修正履歴</h4>
        {!ledger.history.length&&<p>まだ記録はありません。</p>}
        {ledger.history.map(r=><article key={r.id} className={styles.history}>
          <small>履歴 {r.revision} · {r.operator||'氏名未設定'} · {japanTime(r.at)}</small>
          <strong>{r.fields.kind==='work'?r.day+' · '+CATEGORIES[r.fields.category]+' · '+(r.minutes===0?'取下げ':r.minutes+'分')
            :r.fields.kind==='reply'?REPLY[r.fields.state]:CLASS[r.fields.standard]+' · 着地実費 '+yen(r.fields.actual)}</strong>
          <p>{r.evidence}</p>
          {r.prior&&<small>履歴 {r.prior} を更新</small>}{r.replaced&&<small>履歴 {r.replaced} で更新済み</small>}
          {r.own&&r.kind==='work'&&!r.replaced&&!!r.minutes&&!ledger.readOnly&&
            <button className={styles.button} type="button" disabled={paging} onClick={()=>move({page:'work',row:r})}>作業を訂正</button>}
        </article>)}
        {(ledger.history.at(-1)?.revision??0)>1&&<button className={styles.button} type="button" disabled={paging} onClick={previous}>{paging?'読込中…':'前の記録を表示'}</button>}
      </>:ledger&&tab.page!=='history'&&<RecordForm deal={deal} key={tab.page} ledger={ledger} page={tab.page} row={tab.row}
        messages={messages||[]} source={source} change={()=>change(true)} submit={submit} busy={saving}
        back={()=>move({page:'history'})} fail={fail}/>}
    </section>
  </WorkDialog>
}

function RecordForm({deal,ledger,page,row,messages,source,submit,change,busy,back,fail}:{
  deal:string;ledger:Ledger;page:Operation['kind'];row?:HistoryRow;messages:Message[];source:string|null
  submit:(record:Operation)=>void;change:()=>void;busy:boolean;back:()=>void;fail:(text:string)=>void
}){
  const incoming=messages.filter(m=>m.party!=='staff')
  const [selected,choose]=useState(source||'')
  const [mode,decide]=useState('')
  const [withdraw,setWithdraw]=useState(false)
  const target=incoming.find(m=>m.id===selected)
  const options=target?answerChoices(messages,target):[]
  function send(e:FormEvent<HTMLFormElement>){
    e.preventDefault()
    const form=new FormData(e.currentTarget)
    const field=(name:string)=>String(form.get(name)??'').trim()
    const evidence=field('evidence')
    if(!evidence)return fail('判断の根拠や対応内容を入力してください。')
    if(page==='work')submit({kind:'work',day:field('day'),minutes:withdraw?'0':field('minutes'),
      category:field('category') as Work['category'],evidence,replaces:row?.id??null})
    if(page==='reconcile')submit({kind:'reconcile',standard:field('standard') as Reconcile['standard'],
      complete:field('complete') as Reconcile['complete'],evidence,estimated:field('estimated')||null,actual:field('actual')||null,
      additional:field('additional')||null,storage:field('storage')||null})
    if(page==='reply'){
      if(!target)return fail('対象の受信記録を選んでください。')
      const outbound=options.find(m=>m.id===field('outgoing'))
      if(mode==='matched'&&!outbound)return fail('回答を記録してから選択してください。')
      submit({kind:'reply',state:mode as Reply['state'],incoming:target.id,incomingVersion:target.stamp,
        outgoing:outbound?.id??null,outgoingVersion:outbound?.stamp??null,evidence})
    }
  }
  const label=(m:Message)=>japanTime(m.happened)+' · '+(m.party==='client'?'顧客':m.party==='factory'?'工場':'運営')+' · '+m.excerpt.slice(0,35)
  return <form onChange={change} onSubmit={send} className={styles.form}>
    <fieldset disabled={busy}>
      {page==='work'&&<>
        <p className={styles.hint}>自分が手を動かした分だけ記録します。返信や輸送を待った時間は含めません。</p>
        {row&&<label className={styles.check}><input type="checkbox" checked={withdraw} onChange={e=>setWithdraw(e.target.checked)}/>履歴 {row.revision} の作業を取り下げる</label>}
        <label>対応日<input type="date" name="day" required min={ledger.firstDay} max={ledger.day} defaultValue={row?.day||ledger.day}/></label>
        <label>区分<select name="category" required defaultValue={row?.fields.kind==='work'?row.fields.category:''}>
          <option disabled value="">作業を選択</option>
          {Object.entries(CATEGORIES).map(([k,v])=><option value={k} key={k}>{v}</option>)}
        </select></label>
        {!withdraw&&<label>実作業（分）<input name="minutes" required type="number" inputMode="numeric" min={1} max={1440} defaultValue={row?.minutes??''}/></label>}
      </>}
      {page==='reconcile'&&<>
        <p className={styles.hint}>合計 {ledger.minutes===null?'未記録':ledger.minutes+'分'}。全員の作業がそろった時点で確認します。追加・修正後は再確認が必要です。</p>
        <label>案件の区分<select name="standard" required defaultValue={ledger.costs?.standard||''}>
          <option disabled value="">区分を選択</option>
          {Object.entries(CLASS).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select></label>
        <label>作業時間の確認<select name="complete" required defaultValue="">
          <option value="" disabled>確認状況を選択</option><option value="no">まだ集計中</option>
          <option value="yes" disabled={ledger.minutes===null}>全員の作業時間を確認済み</option>
        </select></label>
        <p>社内分析用の総額です。見積、請求、送金には反映されません。未確認は空欄、請求なしを確認した場合は0円です。</p>
        {ledger.legacy&&<p role="status">旧方式の実費は旧記録で確認してください。二重計上を防ぐため比較対象から外します。</p>}
        {(Object.keys(MONEY) as (keyof typeof MONEY)[]).filter(k=>!ledger.legacy||!['estimated','actual'].includes(k)).map(k=>
          <label key={k}>{MONEY[k]}（円）<input type="number" inputMode="numeric" min={0} max={999999999999}
            name={k} defaultValue={ledger.costs?.[k]??''} placeholder="未確認"/></label>)}
      </>}
      {page==='reply'&&<>
        <p className={styles.hint}>受信内容に対する実際の最初の応答を選びます。下書きや送信結果が不明のものは選ばず、記録元を確認してください。</p>
        {!incoming.length?<p>照合できる顧客・工場からの受信記録はありません。</p>:<>
          <label>受信記録<select required value={target?.id||''} onChange={e=>{choose(e.target.value);decide('')}}>
            <option value="" disabled>対象の記録を選択</option>
            {incoming.map(m=><option key={m.id} value={m.id}>{REPLY[m.assessment?.state||'open']} · {label(m)}</option>)}
          </select></label>
          {selected&&!target&&<p role="alert">指定の受信記録がありません。最新の会話を確認してください。</p>}
          {target&&<>
            <blockquote className="whitespace-pre-wrap"><bdi>{target.excerpt}</bdi></blockquote>
            <ReceivedReview key={target.id+'-'+target.stamp} deal={deal} message={target}/>
            <label>対応状況<select required value={mode} onChange={e=>decide(e.target.value)}>
              <option value="" disabled>判断を選択</option>
              <option value="matched" disabled={!options.length}>最初の応答を照合</option>
              <option value="unneeded">返信不要</option><option value="pending">確認待ちに戻す</option>
            </select></label>
            {!options.length&&<p>受信後の回答記録がありません。必要に応じてトークに実際の回答を記録してください。</p>}
            {mode==='matched'&&<label>最初の応答<select required name="outgoing" defaultValue="">
              <option value="" disabled>記録を確認して選択</option>
              {options.map(m=><option key={m.id} value={m.id}>{label(m)}</option>)}
            </select></label>}
          </>}
        </>}
      </>}
      {(page!=='reply'||!!target)&&<label>{page==='work'&&!row?'対応内容':'確認の根拠・修正理由'}<textarea required maxLength={500} name="evidence"/></label>}
      <div className={styles.buttons}>
        <button type="button" onClick={back} className={styles.button}>履歴へ戻る</button>
        {(page!=='reply'||!!target)&&<button className="work-primary" type="submit">{busy?'保存中…':'社内記録を保存'}</button>}
      </div>
    </fieldset>
  </form>
}

function ReceivedReview({deal,message}:{deal:string;message:Message}) {
  const {party,excerpt,id,stamp}=message
  const hints=inspectMessage(excerpt)
  const [response,show]=useState<ReviewResult>()
  const [confirmed,consent]=useState(false)
  const [pending,load]=useState(false)
  const locked=useRef(false)
  async function translate() {
    if(locked.current||!confirmed||!message.canTranslate||party==='staff')return
    locked.current=true
    load(true)
    show(undefined)
    try {
      show(await interpretReceived(deal,id,{party,stamp,excerpt},confirmed))
    } catch {
      show({error:'翻訳結果を確認できません。通信と原文を確認してください。'})
    } finally {
      consent(false)
      load(false)
      locked.current=false
    }
  }
  if(party==='staff')return null
  return <details>
    <summary className="min-h-11 cursor-pointer content-center font-semibold">受信の要点と確認文案</summary>
    <p>冒頭の抜粋をもとにした確認候補です。トークで全文と差出人を確認してください。承認や返信には使われません。</p>
    {!hints.length&&<p className={styles.hint}>抜粋から話題を判断できませんでした。</p>}
    {hints.map(item=>{
      const topic=clues[item.topic]
      const translated=response?.result?.items.find(r=>r.topic===item.topic)
      return <section key={item.topic} className={styles.history}>
        <h4>{topic.label} · {item.line}行目</h4>
        <p><bdi>{item.quote}</bdi></p>
        {translated&&<div className={styles.hint}>
          <small>AI翻訳案 · 数量、単位、否定表現を原文と照合してください</small>
          <p><bdi>{translated.ja}</bdi></p>{translated.zh&&<p lang="zh-Hans"><bdi>{translated.zh}</bdi></p>}
        </div>}
        <small>確認文案</small>
        <p>{topic.ja}</p>
        {party==='factory'&&<p lang="zh-Hans">{topic.zh}</p>}
      </section>
    })}
    {hints.length>0&&<div className={styles.history}>
      {message.canTranslate?<>
        <label className={styles.check}>
          <input type="checkbox" checked={confirmed} disabled={pending} onChange={e=>{e.stopPropagation();consent(e.target.checked)}}/>
          各話題の引用行を社外のAIに渡す許可があり、個人情報・機密が含まれないことを確認しました（有料）
        </label>
        <button type="button" className={styles.button} disabled={pending||!confirmed} onClick={translate}>
          {pending?'原文と照合しています…':'翻訳案を取得'}
        </button>
        {response?.error&&<p role="alert" className={styles.problem}>{response.error}</p>}
        {response?.result&&<p role="status">照合できた{response.result.items.length}件の案を各引用の下に表示しました。</p>}
      </>:<small>この記録では外部AIを使いません。</small>}
    </div>}
  </details>
}
