'use client'
import {useCallback,useEffect,useRef,useState,useTransition} from 'react'
import {useSearchParams} from 'next/navigation'
import Link from 'next/link'
import {WorkDialog} from '@/components/ui/work-dialog'
import {listStorageBills,issueStorageInvoice,emailStorageInvoice,type StorageBill,type StorageMailResult} from '@/lib/actions/storage-billing'
import {storageInvoiceAmounts,validateStorageInvoice,type StorageInvoiceInput} from '@/lib/utils/storage-invoice'
import {useWorkflowRequest} from '@/lib/hooks/use-workflow-request'
import {useUi} from '@/components/ui/ui-store'
import {SearchField,matchesSearch} from '@/components/ui/search-field'

const fields=[['cartons','請求対象カートン数'],['monthly_rate','保管単価（円/CTN・月）'],['in_count','入庫回数'],['in_rate','入庫単価（円/回）'],['out_count','出庫回数'],['out_rate','出庫単価（円/回）'],['tax_rate','消費税率（%）']] as const
const control='w-full rounded-[10px] border border-[#E2E1DA] bg-white p-2 text-[12px] min-h-[44px]'
const button='rounded-full min-h-[44px] px-4 text-[12px] font-bold border border-[#E2E1DA] disabled:opacity-40'
function blankInvoice(recipient=''){
 return {month:'',issue_date:'',due_date:'',cartons:'',monthly_rate:'',in_count:'0',in_rate:'0',out_count:'0',out_rate:'0',tax_rate:'',recipient,payment_details:'',basis:''}
}

export function StorageInvoices({clients}:{clients:{id:string;company_name:string;email?:string|null}[]}){
 const {toast,mailReady}=useUi(),recovery=useWorkflowRequest('storage-invoice','storage_invoice')
 const [saving,start]=useTransition()
 const [sending,setSending]=useState(false)
 const active=useRef(false)
 const generation=useRef<symbol|null>(null)
 const [feedback,setFeedback]=useState<Record<string,StorageMailResult>>({})
 const [shown,setShown]=useState(50)
 const review=(b:StorageBill)=>!!feedback[b.id]&&feedback[b.id].delivery!=='not-started'&&!b.email_status
 const pending=saving||sending
 const [bills,setBills]=useState<StorageBill[]>([]),[error,setError]=useState<string|null>(null),[loading,setLoading]=useState(true),[search,setSearch]=useState(''),[showForm,setShowForm]=useState(false),[issued,setIssued]=useState<StorageBill|null>(null)
 const [clientId,setClient]=useState(''),[sendBill,setSendBill]=useState<StorageBill|null>(null)
 const [text,setText]=useState(()=>blankInvoice())
 const [method,setMethod]=useState<'end_of_month'|'mid_month_avg'>('end_of_month'),[confirmed,setConfirmed]=useState(false)
 const changeClient=(next:string)=>{
  if(next===clientId||pending)return
  const initial=blankInvoice(clients.find(c=>c.id===clientId)?.email||'')
  const dirty=confirmed||method!=='end_of_month'||Object.entries(initial).some(([key,value])=>text[key as keyof typeof text]!==value)
  if(dirty&&!window.confirm('請求先を変更すると、入力した期間・数量・料金・振込先などが消えます。変更しますか？'))return
  setClient(next)
  setText(blankInvoice(clients.find(c=>c.id===next)?.email||''))
  setMethod('end_of_month')
  setConfirmed(false)
 }
 const refresh=useCallback(async()=>{
  const sequence=Symbol()
  generation.current=sequence
  setLoading(true)
  try {
   const r=await listStorageBills()
   if(sequence!==generation.current)return
   setBills(r.data)
   setError(r.error)
  }catch{
   if(sequence===generation.current){setBills([]);setError('請求履歴を確認できません')}
  }finally{
   if(sequence===generation.current)setLoading(false)
  }
 },[])
 useEffect(()=>{void refresh();return()=>{generation.current=null}},[refresh])
 const input:StorageInvoiceInput={...text,cartons:Number(text.cartons),monthly_rate:Number(text.monthly_rate),in_count:Number(text.in_count),in_rate:Number(text.in_rate),out_count:Number(text.out_count),out_rate:Number(text.out_rate),tax_rate:Number(text.tax_rate),method,confirmed}
 let total='—';try{if(fields.every(([k])=>text[k]!==''&&Number(text[k])>=0))total=storageInvoiceAmounts(input).total.toLocaleString('ja-JP')}catch{/* incomplete input remains uncalculated */}
 const missing=!clientId?'クライアントを選択してください':fields.some(([k])=>text[k]==='')?'請求対象量・単価・税率を入力してください':validateStorageInvoice({...input,confirmed:true})
 const blocked=!recovery.ready?'前回の保存結果を確認しています…':recovery.recovered?'保存済みの請求書を確認してください':missing||(!confirmed?'対象量・料金・期間・宛先・振込先を確認してチェックしてください':null)
 const documentId=useSearchParams().get('invoice')
 const visible=bills.filter(b=>(!documentId||b.invoice_document_id===documentId)&&matchesSearch(documentId?'':search,[b.billing_month,b.snapshot?.document_number,b.snapshot?.client.name,clients.find(c=>c.id===b.client_id)?.company_name]))
 const send=async()=>{
  if(active.current||pending||!mailReady||!sendBill||loading||error)return
  const bill=bills.find(b=>b.id===sendBill.id)
  if(!bill||review(bill)||bill.email_status||!bill.invoice_document_id||bill.invoice_document_id!==sendBill.invoice_document_id){
   setSendBill(null)
   setError('履歴が更新されました。送付先を確認し直してください。')
   return
  }
  active.current=true
  setSending(true)
  const record=(result:StorageMailResult)=>setFeedback(all=>({...all,[bill.id]:result}))
  try{
   const result=await emailStorageInvoice(bill.id)
   record(result)
   await refresh()
  }catch{
   record({delivery:'verify',error:'送信結果を確認できません。再送せず、履歴を再読込してください。'})
   await refresh()
  }finally{
   setSendBill(null)
   setSending(false)
   active.current=false
  }
 }
 const issue=()=>start(async()=>{
  const invalid=validateStorageInvoice(input)
  if(!clientId||fields.some(([k])=>text[k]==='')||invalid){toast(invalid||'クライアント・数量・単価を入力してください','warn');return}
  try{const request=await recovery.requestId({clientId,input}),r=await issueStorageInvoice(request,clientId,input)
   if(r.error||!r.data){toast(r.error||'発行結果を確認できません','warn');await refresh();return}
   recovery.complete();setConfirmed(false);setIssued(r.data);setShowForm(false);toast('保管請求書を発行しました');await refresh()
  }catch{toast('発行結果を確認できません。再読込して履歴を確認してください','warn')}
 })
 return <section className="space-y-3">
  <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-[15px] font-bold text-[#351E28]">保管料請求書</h2><button type="button" className={`${button} ${showForm?'bg-white':'bg-[#E9F056] text-[#666C14]'}`} aria-expanded={showForm} onClick={()=>setShowForm(v=>!v)}>{showForm?'入力を閉じる':'保管請求書を作成'}</button></div>
  <p className="text-[12px] text-[#84787D]">倉庫台帳で確定した月末量または月中平均量・契約料金を入力してください。現在庫から過去の請求量は復元しません。クライアント・月につき1回発行し、保存後の内容は変更しません。</p>
  {(error||recovery.error)&&<p role="alert" className="text-[#B03616] text-[12px]">{error||recovery.error}</p>}
  {recovery.recovered&&<p role="status" className="text-[12px]">前回の請求書は保存済みです。<a className="underline ml-2" target="_blank" rel="noreferrer" href={`/api/storage-invoices/${recovery.recovered.id}/pdf`}>PDFを確認</a><button className={`${button} ml-2`} onClick={()=>{recovery.complete();setShowForm(true)}}>新しい発行を始める</button></p>}
  {issued&&<div role="status" className="rounded-[16px] bg-[#D7EFFF] p-4 text-[12px] space-y-2"><p className="font-bold">{issued.snapshot?.document_number} を保存しました。次はPDFの内容を確認してください。</p><a className={`${button} bg-white inline-flex items-center`} href={`/api/storage-invoices/${issued.id}/pdf`} target="_blank" rel="noreferrer">発行したPDFを確認</a><button type="button" className={`${button} ml-2`} onClick={()=>{setIssued(null);setShowForm(true)}}>新しい請求を入力</button></div>}
  {showForm&&<div className="bg-white border border-[#E2E1DA] rounded-[16px] p-4 space-y-3">
   <h3 className="font-bold text-[13px]">1. 請求先・対象期間</h3>
   <label className="block text-[12px]">クライアント<select aria-label="クライアント" className={control} value={clientId} onChange={e=>changeClient(e.target.value)} disabled={pending}><option value="">選択してください</option>{clients.map(c=><option key={c.id} value={c.id}>{c.company_name}</option>)}</select></label>
   <div className="grid gap-3 sm:grid-cols-3">{(['month','issue_date','due_date'] as const).map((key,n)=><label key={key} className="text-[12px]">{['請求対象月','発行日','支払期限'][n]}<input className={control} type={key==='month'?'month':'date'} value={text[key]} onChange={e=>{setConfirmed(false);setText(t=>({...t,[key]:e.target.value}))}} disabled={pending}/></label>)}</div>
   <label className="block text-[12px]">算定方式<select aria-label="算定方式" className={control} value={method} onChange={e=>{setMethod(e.target.value as typeof method);setConfirmed(false)}} disabled={pending}><option value="end_of_month">月末確定量</option><option value="mid_month_avg">月中平均確定量</option></select></label>
   <h3 className="font-bold text-[13px] pt-2 border-t border-[#EFEFEA]">2. 倉庫で確定した数量・契約料金</h3>
   <div className="grid gap-3 grid-cols-2 sm:grid-cols-3">{fields.map(([key,label])=><label key={key} className="text-[12px]">{label}<input className={control} type="number" min="0" step="0.0001" value={text[key]} onChange={e=>{setConfirmed(false);setText(t=>({...t,[key]:e.target.value}))}} disabled={pending}/></label>)}</div>
   <h3 className="font-bold text-[13px] pt-2 border-t border-[#EFEFEA]">3. 根拠・振込先・送付先</h3>
   {(['basis','payment_details','recipient'] as const).map((key,n)=><label className="block text-[12px]" key={key}>{['算定根拠（倉庫台帳・契約の確認内容）','振込先','送付先メール'][n]}<input className={control} maxLength={key==='recipient'?254:500} type={key==='recipient'?'email':'text'} value={text[key]} onChange={e=>{setConfirmed(false);setText(t=>({...t,[key]:e.target.value}))}} disabled={pending}/></label>)}
   <p className="text-[15px] font-bold">合計（税込） ¥{total}</p><p className="text-[11px] text-[#84787D]">各項目・消費税の円未満を切り捨て。未登録の振込先や料金を自動補完しません。</p>
   <label className="flex gap-2 text-[12px] items-center min-h-[44px]"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} disabled={pending}/>対象量・料金・期間・宛先・振込先を確認しました</label>
   <p id="storage-issue-requirement" role="status" className="text-[12px] text-[#84787D]">{blocked || '内容を保存して請求書を発行できます。発行後は変更できません。'}</p>
   <button type="button" aria-describedby="storage-issue-requirement" className={`${button} bg-[#E9F056]`} onClick={issue} disabled={!!blocked||pending}>確認した内容で請求書を発行</button>
  </div>}
  <h3 className="text-[14px] font-bold pt-3">発行済みの保管請求</h3>
  {!mailReady&&<p className="text-[12px] text-[#84787D]">メール送信の設定が未完了です。PDFを共有するか、管理者に送信設定を依頼してください。</p>}
  {loading?<p role="status" className="text-[12px]">請求履歴を読み込んでいます…</p>:error?<button type="button" className={button} onClick={()=>void refresh()}>履歴を再読込</button>:documentId?<div className="flex flex-wrap items-center gap-3 text-[13px]"><b>照合する保管料請求書</b>
   <Link className="inline-flex items-center min-h-11 underline" href="/inventory?tab=fees" onClick={()=>setSearch('')}>すべての請求書に戻る</Link></div>:bills.length===0?<p className="text-[12px] text-[#84787D]">発行済みの請求書はありません。上の確定内容を入力して発行してください。</p>:<SearchField label="請求先・請求月・帳票番号で検索" value={search} onChange={value=>{setShown(50);setSearch(value)}} count={visible.length}/>}
  {!loading&&!error&&(bills.length>0||documentId)&&visible.length===0&&<p className="text-[12px]">{documentId?'該当する請求書を確認できません。元の記録を確認してください。':'一致する請求書がありません。検索を解除してください。'}</p>}
  <div role="list" aria-label="保管請求履歴" className="space-y-2">{visible.slice(0,shown).map(b=><div role="listitem" aria-label={b.snapshot?.document_number||`${b.billing_month}の旧請求`} key={b.id} className="rounded-[16px] border border-[#E2E1DA] bg-white p-3 flex flex-wrap items-center gap-3 text-[12px]">
   <span>{b.snapshot?.client.name||clients.find(c=>c.id===b.client_id)?.company_name||'旧請求'} / {b.billing_month} / ¥{Number(b.total_amount).toLocaleString('ja-JP')}</span>
   <span>{loading?'送付履歴を確認中…':error?'送付履歴が未確認のため送信停止':!b.invoice_document_id?'発行記録を確認':b.email_status?({accepted:'メールサービス受理済み・到達は未確認',attempting:'送信処理中または結果未確認・再送停止',unknown:'送信結果不明・再送停止',rejected:'送信拒否・再送停止'}[b.email_status]):review(b)?'送信履歴の確認待ち・再送停止':'未送信'}</span>
   {b.snapshot?<><a className={`${button} inline-flex items-center`} target="_blank" rel="noreferrer" href={`/api/storage-invoices/${b.id}/pdf`}>PDFを確認</a>{!loading&&!error&&b.invoice_document_id&&!b.email_status&&!review(b)&&<button type="button" className={button} disabled={pending||!mailReady} onClick={()=>setSendBill(b)}>送付先を確認</button>}</>:<span>旧請求のため元資料を確認</span>}
   {feedback[b.id]&&!pending&&!error&&!loading&&(
    b.email_status==='accepted'?<p role="status" className="w-full">メールサービスで受理されました。到達は履歴で確認してください</p>:
    <p role="alert" className="w-full text-[var(--red)]">{feedback[b.id].error||'送付結果と履歴が一致しません。再送せず記録を確認してください。'}</p>
   )}
   {!loading&&!error&&(review(b)||b.email_status==='attempting'||b.email_status==='unknown')&&
    <button type="button" className={button} disabled={pending} onClick={()=>void refresh()}>送付履歴を再確認</button>}
  </div>)}</div>
  {!loading&&visible.length>shown&&<button type="button" className={button} onClick={()=>setShown(n=>n+50)}>
   続きを表示（{shown} / {visible.length}件）
  </button>}
  {sendBill&&<WorkDialog title="請求書メールの確認" close={()=>setSendBill(null)} busy={pending}>
   <div className="p-4 space-y-3 text-sm [overflow-wrap:anywhere]">
   <p>{sendBill.snapshot.document_number} / 宛先 {sendBill.snapshot.input.recipient}</p><p>¥{sendBill.snapshot.total.toLocaleString('ja-JP')} / 支払期限 {sendBill.snapshot.input.due_date} / PDF添付</p>
   {sending&&<p role="status">PDFを準備し、送信結果を確認しています。画面を閉じずにお待ちください。</p>}
   <div className="flex flex-wrap gap-2">
    <button type="button" className="work-primary min-h-11" disabled={pending||!mailReady||loading||!!error} onClick={()=>void send()}>{sending?'送信を確認中…':'この宛先へPDFを送信'}</button>
    <button type="button" className={button} disabled={pending} onClick={()=>setSendBill(null)}>閉じる</button>
   </div>
   </div>
  </WorkDialog>}
 </section>
}
