import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {expect,type Page} from '@playwright/test'
import {measureTask} from './hq-five-counts'

import {deskOrigin} from './hq-five-login'

const list='/portal/documents'
type Scope={
  company:string;actorId:string|undefined;dealId:string;invoiceNumber:string
  signed:{id:string;snapshot:{number:string;deal_name:string}}
  other:{dealId:string;packetId:string;number:string}
}

// Compare the other case with its original quote, not with any row at
// the selected amount. These readers never create a response or a payment.
export async function watchOtherQuote(page:Page,staff:SupabaseClient,client:SupabaseClient,scope:Scope){
  const {company,actorId,dealId,signed,invoiceNumber,other}=scope
  const origin=deskOrigin(page),path=list+'/'+signed.id
  if(page.isClosed()||page.url()!==origin+'/portal/login')throw Error('HQ contract login page not retained')
  if(!actorId)throw Error('HQ contract recipient not recorded')
  if(!invoiceNumber||signed.snapshot.number!==invoiceNumber+'-Q')throw Error('HQ contract quotation number mismatch')
  if(signed.snapshot.deal_name!=='コーヒースタンド 紙カップ')throw Error('HQ contract case name mismatch')
  if(!other.number||other.number===signed.snapshot.number)throw Error('HQ contract quote numbers not distinct')
  if(other.dealId===dealId||other.packetId===signed.id)throw Error('HQ contract cases not distinct')
  async function readOther(){
    const {data,error}=await client.from('client_document_packets')
      .select('id,status,document_type,approval_packet_id,snapshot')
      .eq('client_id',company).eq('deal_id',other.dealId).single()
    if(error||!data||data.id!==other.packetId||data.status!=='active'||data.document_type!=='quotation'||
      data.approval_packet_id!==null||data.snapshot.number!==other.number||
      data.snapshot.deal_name!=='スタンド別館 紙カップ')throw Error('HQ other quotation mismatch')
    return data
  }
  const baseline=await readOther()
  async function reconcile(invoiceId:string,reportId?:string){
    const {data:docs,error}=await client.rpc('phase1_customer_documents',{p_active_only:false})
      .select('id,deal_id,company_id,stage,number,total')
    if(error||!Array.isArray(docs)||docs.length!==3||!same(await readOther(),baseline))throw Error()
    for(const [id,deal,stage,number] of [
      [signed.id,dealId,'approved',signed.snapshot.number],
      [invoiceId,dealId,reportId?'pending':'invoice',invoiceNumber],
      [other.packetId,other.dealId,'reply',other.number],
    ]){
      if(!docs.some(row=>same(row,{id,deal_id:deal,company_id:company,stage,number,total:'2787'})))throw Error()
    }
    const ids=[signed.id,invoiceId,other.packetId]
    const replies=await staff.from('client_document_responses').select('packet_id,created_by,decision').in('packet_id',ids)
    const reports=await staff.from('client_payment_reports').select('id,packet_id,created_by,status,amount_jpy').in('packet_id',ids)
    const receipts=await staff.from('client_payment_receipts').select('id').in('packet_id',ids)
    if(replies.error||reports.error||receipts.error||receipts.data?.length!==0||
      !same(replies.data,[{packet_id:signed.id,created_by:actorId,decision:'approved'}])||
      !same(reports.data,reportId?[{id:reportId,packet_id:invoiceId,created_by:actorId,status:'pending',amount_jpy:1394}]:[]))
      throw Error()
  }
  async function checkList(invoiceId:string,reportId?:string){
    await expect(page).toHaveURL(origin+list)
    const remaining=page.getByRole('link',{name:'見積を確認して回答 →',exact:true})
    await expect(remaining).toHaveAttribute('href',list+'/'+other.packetId)
    const cards=page.getByRole('article')
    const withNumber=(text:string)=>cards.filter({has:page.getByText(text,{exact:true})})
    const quote=withNumber('見積書 · '+signed.snapshot.number)
    await expect(quote.getByText('承認済み',{exact:true})).toBeVisible()
    await expect(quote.getByRole('link')).toHaveAttribute('href',path)
    const bill=withNumber('請求書 · '+invoiceNumber)
    await expect(bill.getByText(reportId?'入金申告を運営が確認中':'請求内容を確認',{exact:true})).toBeVisible()
    await expect(bill.getByRole('link')).toHaveAttribute('href',list+'/'+invoiceId)
    await reconcile(invoiceId,reportId)
  }
  async function toInvoice(invoiceId:string){
    let step='approved detail'
    try{
      await expect(page).toHaveURL(origin+path)
      // With only B left to answer, reopening A must not redirect to B.
      await page.reload()
      await expect(page).toHaveURL(origin+path)
      await expect(page.getByText('回答済み：承認・営業確認待ち',{exact:true})).toBeVisible()
      await expect(page.getByRole('button',{name:'この版を承認する',exact:true})).toHaveCount(0)
      step='return to list'
      const finish=measureTask(page,'client-open-billing')
      const back=page.getByRole('link',{name:'自社の帳票一覧へ戻る',exact:true})
      await expect(back).toHaveAttribute('href',list)
      await back.click()
      step='quote and associated invoice'
      await checkList(invoiceId)
      await finish()
    }catch{throw Error('HQ two-quote return failed / '+step)}
  }
  async function verify(reportId:string,invoiceId:string){
    try{
      if(!reportId||page.url()!==origin+list)throw Error()
      await page.reload()
      await checkList(invoiceId,reportId)
    }catch{throw Error('HQ pending report or other unanswered case changed')}
  }
  return {toInvoice,verify}
}
