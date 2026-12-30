'use server'
import { createClient } from '@/lib/supabase/server'
import { readPages } from '@/lib/supabase/read-pages'
import { requireSalesAccess } from './deal-access'
import { revalidatePath } from 'next/cache'
import { validateStorageInvoice, type StorageInvoiceInput, type StorageInvoiceSnapshot } from '@/lib/utils/storage-invoice'
import { storageInvoicePDF } from '@/lib/pdf/storage-invoice'

export interface StorageBill {
 id: string; client_id: string; billing_month: string; total_amount: number; invoice_document_id: string
 snapshot: StorageInvoiceSnapshot & { document_number: string }; status: string
 email_status?: 'attempting'|'accepted'|'unknown'|'rejected'
}
export async function listStorageBills() {
 const supabase=await createClient();const {data:{user}}=await supabase.auth.getUser()
 if(!user)return {data:[] as StorageBill[],error:'ログインしてください'}
 const {data:profile,error:roleError}=await supabase.from('profiles').select('role,client_id').eq('id',user.id).single()
 const customer=profile?.role==='client'
 if(roleError||!profile||(!customer&&!['sales','admin'].includes(profile.role))||(customer&&!profile.client_id)){
  return {data:[] as StorageBill[],error:'保管請求の閲覧権限を確認できません'}
 }
 const result=await readPages<StorageBill>(async (from,to)=>{
  let query=supabase.from('storage_billing').select('id,client_id,billing_month,total_amount,invoice_document_id,snapshot,status',{count:'exact'})
  if(customer)query=query.eq('client_id',profile.client_id)
  const page=await query.order('billing_month',{ascending:false}).order('id').range(from,to)
  return {data:page.data as StorageBill[]|null,count:page.count,error:page.error}
 })
 const bills=result.rows
 if(result.error || bills.some(b=>!b.id || (customer && b.client_id!==profile.client_id))){
  return {data:[] as StorageBill[],error:'保管請求履歴を取得できません'}
 }
 // Customers can read their own issued PDF, never staff delivery receipts.
 if(customer)return {data:bills,error:null}
 const ids=bills.map(b=>b.invoice_document_id).filter(Boolean)
 const blocked={data:bills,error:'送信履歴を確認できません'}
 if(new Set(ids).size!==ids.length)return blocked
 const statuses=new Map<string,StorageBill['email_status']>()
 // Bound URL length, verify that the server didn't truncate a batch, and
 // don't label anything unsent if even one batch is ambiguous.
 for(let start=0;start<ids.length;start+=64){
  const batch=ids.slice(start,start+64)
  const receipts=await supabase.from('document_email_receipts').select('document_id,status',{count:'exact'}).in('document_id',batch)
  if(receipts.error||!Array.isArray(receipts.data)||receipts.count!==receipts.data.length)return blocked
  for(const r of receipts.data){
   if(!r || !batch.includes(r.document_id) || statuses.has(r.document_id) ||
      !['attempting','accepted','unknown','rejected'].includes(r.status))return blocked
   statuses.set(r.document_id,r.status)
  }
 }
 return {data:bills.map(b=>({...b,email_status:statuses.get(b.invoice_document_id)})),error:null}
}
export async function getStorageBill(id:string) {
 const supabase=await createClient();const {data:{user}}=await supabase.auth.getUser()
 if(!user)return null
 const {data,error}=await supabase.from('storage_billing').select('id,client_id,billing_month,total_amount,invoice_document_id,snapshot,status').eq('id',id).maybeSingle()
 return error?null:data as StorageBill|null
}
export async function issueStorageInvoice(requestId:string,clientId:string,input:StorageInvoiceInput) {
 const supabase=await createClient(),denied=await requireSalesAccess(supabase)
 if(denied)return {data:null,error:denied}
 const invalid=validateStorageInvoice(input);if(invalid)return {data:null,error:invalid}
 const {data,error}=await supabase.rpc('issue_storage_invoice',{p_request_id:requestId,p_client_id:clientId,p_input:input})
 if(error)return {data:null,error:error.message.includes('already exists')?'このクライアント・月の請求書は発行済みです。履歴を確認してください':error.message.includes('different input')?'前回の発行内容が異なります。履歴を確認してください':error.message.includes('Configure invoice issuer')?'会社設定で請求書の発行元を登録してください':'請求書を発行できません。入力・履歴を確認してください'}
 revalidatePath('/inventory');revalidatePath('/docs');revalidatePath('/portal')
 return {data:data as StorageBill,error:null}
}
export type StorageMailResult = {error:string|null; delivery:'not-started'|'verify'|'accepted'}
export async function emailStorageInvoice(billId:string):Promise<StorageMailResult> {
 const supabase=await createClient(),denied=await requireSalesAccess(supabase)
 if(denied)return {error:denied,delivery:'not-started'}
 const bill=await getStorageBill(billId)
 if(!bill?.snapshot||!bill.invoice_document_id)return {delivery:'not-started',error:'発行済み請求書を確認してください'}
 const key=process.env.RESEND_API_KEY,from=process.env.RFQ_MAIL_FROM
 if(!key||!from)return {delivery:'not-started',error:'メール設定が未登録です。PDFを確認し、送付方法を担当者へ確認してください'}
 const s=bill.snapshot
 // Complete all fallible PDF work before permanently reserving the only provider POST.
 let pdf:Uint8Array
 try{pdf=await storageInvoicePDF(s.document_number,s)}catch{return {delivery:'not-started',error:'PDFを作成できません。送信予約は行っていません'}}
 const {data:claim,error:claimError}=await supabase.rpc('claim_storage_invoice_email',{p_document_id:bill.invoice_document_id})
 const uncertain:StorageMailResult={delivery:'verify',error:'送信状態を確認できません。再送を停止しています。履歴を確認してください'}
 if(claimError||!claim)return uncertain
 if(claim.claimed===false)return claim.status==='accepted'?{delivery:'accepted',error:null}:uncertain
 if(claim.claimed!==true || typeof claim.attemptId!=='string' ||
   !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(claim.attemptId))return uncertain
 let state:'accepted'|'unknown'|'rejected'='unknown',providerId:string|undefined
 try{
  const response=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(15000),redirect:'error',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json','Idempotency-Key':`storage-invoice/${bill.invoice_document_id}`},body:JSON.stringify({from,to:[s.input.recipient],subject:`保管料請求書 ${s.document_number}（${s.input.month}）`,text:`保管料請求書を添付いたします。\n対象月: ${s.input.month}\n合計（税込）: ${s.total} 円\n支払期限: ${s.input.due_date}`,attachments:[{filename:`${s.document_number}.pdf`,content:Buffer.from(pdf).toString('base64')}]})})
  if(!response.ok)state=response.status>=400&&response.status<500&&![408,409,429].includes(response.status)?'rejected':'unknown'
  else{const body=await response.json();if(typeof body.id==='string'&&body.id.trim()&&body.id.length<=300){state='accepted';providerId=body.id}}
 }catch{state='unknown'}
 const {error}=await supabase.rpc('finish_storage_invoice_email',{p_document_id:bill.invoice_document_id,p_attempt_id:claim.attemptId,p_status:state,p_provider_id:providerId||null})
 if(error||state!=='accepted')return {delivery:'verify',error:'送信結果が不明または拒否されたため再送を停止しました。メール履歴を確認してください'}
 revalidatePath('/inventory');return {delivery:'accepted',error:null}
}
